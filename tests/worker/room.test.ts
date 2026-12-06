import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "../../shared/protocol";
import type { Command, RoomView } from "../../shared/types";
import type { Room } from "../../worker/room";

const KEY = "test-admin-key";

class Client {
  readonly messages: ServerMessage[] = [];
  private waiters: Array<() => void> = [];
  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      this.messages.push(JSON.parse(e.data as string) as ServerMessage);
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async open(query: string): Promise<Client> {
    const res = await exports.default.fetch(`http://example.com/ws?${query}`, {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    return new Client(ws);
  }

  send(msg: unknown): void {
    this.ws.send(JSON.stringify(msg));
  }

  lastState(): RoomView | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.t === "state") return m.view;
    }
    return undefined;
  }

  async waitFor<T extends ServerMessage>(pred: (m: ServerMessage) => m is T, timeoutMs?: number): Promise<T>;
  async waitFor(pred: (m: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  async waitFor(pred: (m: ServerMessage) => boolean, timeoutMs = 5000): Promise<ServerMessage> {
    const deadline = Date.now() + timeoutMs;
    let seen = 0;
    for (;;) {
      for (; seen < this.messages.length; seen++) {
        const m = this.messages[seen]!;
        if (pred(m)) return m;
      }
      if (Date.now() > deadline) throw new Error(`待ちきれません。受信: ${JSON.stringify(this.messages.slice(-5))}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  async waitPhase(phase: RoomView["phase"], timeoutMs = 5000): Promise<RoomView> {
    const m = await this.waitFor((x) => x.t === "state" && x.view.phase === phase, timeoutMs);
    return (m as Extract<ServerMessage, { t: "state" }>).view;
  }

  /** 新しく届く物だけを待つために、受信済みを捨てる */
  clear(): void {
    this.messages.length = 0;
  }

  close(): void {
    this.ws.close(1000, "bye");
  }
}

async function command(admin: Client, cmd: Command): Promise<void> {
  const rev = admin.lastState()!.rev;
  admin.clear();
  admin.send({ t: "command", rev, command: cmd });
  await admin.waitFor((m) => m.t === "state" && m.view.rev > rev);
}

function room() {
  return env.ROOM.getByName("main");
}

let admin: Client;

beforeEach(async () => {
  admin = await Client.open(`role=admin&key=${KEY}`);
  await admin.waitFor((m) => m.t === "state");
  // リセットは手動モードを戻さないので、前のテストが手動のまま終わっていたら先に戻す
  if (admin.lastState()!.manualMode) await command(admin, { op: "manualMode", on: false });
  await command(admin, { op: "reset" });
  return () => admin.close();
});

describe("鍵", () => {
  it("鍵が違えば /ws も /api/stages も 401", async () => {
    const ws = await exports.default.fetch(`http://example.com/ws?role=screen&key=wrong`, {
      headers: { Upgrade: "websocket" },
    });
    expect(ws.status).toBe(401);
    const api = await exports.default.fetch("http://example.com/api/stages?key=wrong");
    expect(api.status).toBe(401);
    const ok = await exports.default.fetch(`http://example.com/api/stages?key=${KEY}`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { stages: unknown[] }).stages).toHaveLength(7);
  });

  it("端末IDが不正なら 400", async () => {
    const res = await exports.default.fetch("http://example.com/ws?role=vote&device=x", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(400);
  });
});

describe("進行と投票", () => {
  it("intro・prompt は Alarm で進み、投票・重複・締め切り・判定が動く", async () => {
    const screen = await Client.open(`role=screen&key=${KEY}`);
    const voters = await Promise.all(
      Array.from({ length: 6 }, (_, i) => Client.open(`role=vote&device=device-${String(i).padStart(4, "0")}`)),
    );

    await command(admin, { op: "next" }); // → rules
    await command(admin, { op: "next" }); // → intro
    const intro = admin.lastState()!;
    expect(intro.phase).toBe("intro");
    // ラウンドIDはサーバーから受け取った物を使う
    const roundId = intro.roundId;

    // 投票時間外の票は弾かれる
    voters[0]!.send({ t: "vote", roundId, choice: "anomaly" });
    const rejected = await voters[0]!.waitFor((m) => m.t === "voteRejected");
    expect(rejected).toMatchObject({ reason: "closed" });

    // intro は2秒後に Alarm で playing へ
    await screen.waitPhase("playing", 4000);
    screen.send({ t: "videoEnded", roundId });
    await screen.waitPhase("prompt");
    // prompt は2秒後に Alarm で voting へ
    const voting = await voters[0]!.waitPhase("voting", 4000);
    expect(voting.deadline).toBeGreaterThan(voting.serverNow);
    // 観客には動画ファイル名と答えを送らない
    expect(voting.file).toBeUndefined();
    expect(voting.answer).toBeNull();

    const choices = ["anomaly", "anomaly", "anomaly", "normal", "normal", "anomaly"] as const;
    voters.forEach((v, i) => v.send({ t: "vote", roundId, choice: choices[i] }));
    await Promise.all(voters.map((v) => v.waitFor((m) => m.t === "voteAck")));

    // 押し直し（違う選択）は記録済みの票で返され、数は増えない
    voters[0]!.clear();
    voters[0]!.send({ t: "vote", roundId, choice: "normal" });
    const again = await voters[0]!.waitFor((m) => m.t === "voteAck");
    expect(again).toMatchObject({ choice: "anomaly" });

    const tally = await admin.waitFor(
      (m) => m.t === "tally" && m.anomaly + m.normal === 6,
    );
    expect(tally).toMatchObject({ anomaly: 4, normal: 2 });

    await command(admin, { op: "close" });
    const result = admin.lastState()!;
    expect(result.phase).toBe("result");
    expect(result.outcome).toMatchObject({ kind: "correct", anomaly: 4, normal: 2 });

    // 観客にも結果と自分の票が届く
    const vr = await voters[3]!.waitPhase("result");
    expect(vr.myVote).toBe("normal");
    expect(vr.answer?.isAnomaly).toBe(true);

    for (const v of voters) v.close();
    screen.close();
  }, 20_000);

  it("再接続した端末には自分の票が戻る", async () => {
    await command(admin, { op: "jump", stageNo: 2, attemptNo: 1 });
    await admin.waitPhase("playing", 4000);
    await command(admin, { op: "next" }); // 動画を打ち切って prompt
    const voting = await admin.waitPhase("voting", 4000);

    const v1 = await Client.open("role=vote&device=reconnect-001");
    await v1.waitFor((m) => m.t === "state");
    v1.send({ t: "vote", roundId: voting.roundId, choice: "normal" });
    await v1.waitFor((m) => m.t === "voteAck");
    v1.close();

    const v2 = await Client.open("role=vote&device=reconnect-001");
    const view = await v2.waitPhase("voting");
    expect(view.myVote).toBe("normal");
    v2.close();
  }, 15_000);

  it("同じ場面・同じ動画へ戻ると0票から始まり、同じ端末が別の選択で投票できる（レビュー A1）", async () => {
    const voteOnce = async (choice: "anomaly" | "normal") => {
      await command(admin, { op: "jump", stageNo: 1, attemptNo: 1 });
      await admin.waitPhase("playing", 4000);
      await command(admin, { op: "next" });
      const voting = await admin.waitPhase("voting", 4000);
      const v = await Client.open("role=vote&device=same-device-01");
      await v.waitFor((m) => m.t === "state");
      v.send({ t: "vote", roundId: voting.roundId, choice });
      const ack = await v.waitFor((m) => m.t === "voteAck");
      v.close();
      return { roundId: voting.roundId, ack };
    };

    const first = await voteOnce("anomaly");
    const second = await voteOnce("normal");
    expect(second.roundId).not.toBe(first.roundId);
    // 前回の票（anomaly）ではなく、今回の選択が記録される
    expect(second.ack).toMatchObject({ choice: "normal" });
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().tally).toEqual({ anomaly: 0, normal: 1 });
    });

    // 前のラウンドIDで送られた票は、いまのラウンドに数えない
    const late = await Client.open("role=vote&device=late-device-1");
    await late.waitFor((m) => m.t === "state");
    late.send({ t: "vote", roundId: first.roundId, choice: "anomaly" });
    expect(await late.waitFor((m) => m.t === "voteRejected")).toMatchObject({ reason: "wrongRound" });
    late.close();
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().tally).toEqual({ anomaly: 0, normal: 1 });
    });
  }, 20_000);

  it("再投票で新しいラウンドになり、全員がもう一度投票できる。前のラウンドの再送は弾く", async () => {
    await command(admin, { op: "jump", stageNo: 5, attemptNo: 1 });
    await admin.waitPhase("playing", 4000);
    await command(admin, { op: "next" });
    const first = await admin.waitPhase("voting", 4000);

    const v = await Client.open("role=vote&device=revote-dev-01");
    await v.waitFor((m) => m.t === "state");
    v.send({ t: "vote", roundId: first.roundId, choice: "anomaly" });
    await v.waitFor((m) => m.t === "voteAck");

    await command(admin, { op: "revote" });
    const prompt = admin.lastState()!;
    expect(prompt.phase).toBe("prompt");
    expect(prompt.revote).toBe(1);
    expect(prompt.roundId).not.toBe(first.roundId);
    const second = await admin.waitPhase("voting", 4000);

    // 同じ端末が前のラウンドの票を再送しても、受付確認ではなく wrongRound が返る
    v.clear();
    v.send({ t: "vote", roundId: first.roundId, choice: "anomaly" });
    expect(await v.waitFor((m) => m.t === "voteRejected")).toMatchObject({ reason: "wrongRound" });

    // 新しいラウンドでは別の選択で投票できる
    v.send({ t: "vote", roundId: second.roundId, choice: "normal" });
    expect(await v.waitFor((m) => m.t === "voteAck")).toMatchObject({ roundId: second.roundId, choice: "normal" });
    await runInDurableObject(room(), (instance: Room) => {
      const snap = instance.debugSnapshot();
      expect(snap.tallyRoundId).toBe(second.roundId);
      expect(snap.tally).toEqual({ anomaly: 0, normal: 1 });
    });
    v.close();
  }, 20_000);

  it("判定が出た result では再投票を受け付けない（レビュー A2）", async () => {
    await command(admin, { op: "jump", stageNo: 2, attemptNo: 1 });
    await admin.waitPhase("playing", 4000);
    await command(admin, { op: "next" });
    await admin.waitPhase("voting", 4000);
    await command(admin, { op: "manual", choice: "normal" });
    const result = admin.lastState()!;
    expect(result.outcome?.kind).toBe("correct");

    admin.clear();
    admin.send({ t: "command", rev: result.rev, command: { op: "revote" } });
    await new Promise((r) => setTimeout(r, 300));
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().state.phase).toBe("result");
      expect(instance.debugSnapshot().state.rev).toBe(result.rev);
    });
  }, 15_000);

  it("同じ rev の操作を2つ送っても1つしか進まない", async () => {
    const screen = await Client.open(`role=screen&key=${KEY}`);
    const s0 = await screen.waitFor((m) => m.t === "state");
    const rev = (s0 as Extract<ServerMessage, { t: "state" }>).view.rev;
    expect(admin.lastState()!.rev).toBe(rev);

    admin.clear();
    admin.send({ t: "command", rev, command: { op: "next" } });
    screen.send({ t: "command", rev, command: { op: "next" } });
    await admin.waitFor((m) => m.t === "state" && m.view.rev === rev + 1);
    // 2つ目が効いていれば intro まで進んでしまう
    await new Promise((r) => setTimeout(r, 300));
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().state.phase).toBe("rules");
      expect(instance.debugSnapshot().state.rev).toBe(rev + 1);
    });
    screen.close();
  });

  it("再起動しても状態・票・締め切りが残る", async () => {
    await command(admin, { op: "jump", stageNo: 3, attemptNo: 1 });
    await command(admin, { op: "skip" }); // stage 4
    await command(admin, { op: "jump", stageNo: 3, attemptNo: 2 });
    await admin.waitPhase("playing", 4000);
    await command(admin, { op: "next" });
    const voting = await admin.waitPhase("voting", 4000);

    const v = await Client.open("role=vote&device=persist-0001");
    await v.waitFor((m) => m.t === "state");
    v.send({ t: "vote", roundId: voting.roundId, choice: "anomaly" });
    await v.waitFor((m) => m.t === "voteAck");

    await evictDurableObject(room());

    await runInDurableObject(room(), (instance: Room) => {
      const snap = instance.debugSnapshot();
      expect(snap.state.phase).toBe("voting");
      expect(snap.state.deadline).toBe(voting.deadline);
      expect(snap.tally).toEqual({ anomaly: 1, normal: 0 });
      // ラウンドIDも再起動の前後で変わらない（重複排除が続く）
      expect(snap.tallyRoundId).toBe(voting.roundId);
    });
    const alarm = await runInDurableObject(room(), (_i: Room, state) => state.storage.getAlarm());
    expect(alarm).toBe(voting.deadline! + 500);
    v.close();
  }, 15_000);

  it("リセットで票が消え lobby に戻る", async () => {
    await command(admin, { op: "jump", stageNo: 1, attemptNo: 1 });
    await command(admin, { op: "reset" });
    await runInDurableObject(room(), (instance: Room, state) => {
      expect(instance.debugSnapshot().state.phase).toBe("lobby");
      const n = state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM votes").one().n;
      expect(n).toBe(0);
    });
  });
});

describe("手動モード", () => {
  it("screen が手動にするとサーバーは止まり、全員に知らせる。戻すと過ぎた期限から進む", async () => {
    const screen = await Client.open(`role=screen&key=${KEY}`);
    await screen.waitFor((m) => m.t === "state");
    const voter = await Client.open("role=vote&device=manual-dev-01");
    await voter.waitFor((m) => m.t === "state");
    expect(voter.lastState()!.manualMode).toBe(false);

    await command(admin, { op: "jump", stageNo: 2, attemptNo: 1 });
    await admin.waitPhase("playing", 4000);
    await command(admin, { op: "next" });
    const prompt = admin.lastState()!;
    expect(prompt.phase).toBe("prompt");

    // screen から手動モードにする（rev の検査は他の操作と同じ）
    await screen.waitFor((m) => m.t === "state" && m.view.rev === prompt.rev);
    await command(screen, { op: "manualMode", on: true });
    expect(screen.lastState()!.manualMode).toBe(true);
    const vv = await voter.waitFor((m) => m.t === "state" && m.view.manualMode);
    expect((vv as Extract<ServerMessage, { t: "state" }>).view.phase).toBe("prompt");
    expect(await runInDurableObject(room(), (_i: Room, state) => state.storage.getAlarm())).toBeNull();

    // prompt の期限（2秒）を過ぎても voting に進まない
    await new Promise((r) => setTimeout(r, 3000));
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().state.phase).toBe("prompt");
      expect(instance.debugSnapshot().state.manualMode).toBe(true);
    });

    // 手動の間は、リセット以外の操作は効かない
    const frozen = admin.lastState()!;
    admin.send({ t: "command", rev: frozen.rev, command: { op: "skip" } });
    await new Promise((r) => setTimeout(r, 300));
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().state.rev).toBe(frozen.rev);
    });

    // 戻すと、過ぎていた期限ですぐ voting へ
    await command(admin, { op: "manualMode", on: false });
    const voting = await voter.waitPhase("voting", 4000);
    expect(voting.manualMode).toBe(false);
    await admin.waitPhase("voting", 4000);

    // voting 中に手動にすると、票を受け付けず Alarm も張らない
    await command(screen, { op: "manualMode", on: true });
    expect(await runInDurableObject(room(), (_i: Room, state) => state.storage.getAlarm())).toBeNull();
    voter.clear();
    voter.send({ t: "vote", roundId: voting.roundId, choice: "normal" });
    expect(await voter.waitFor((m) => m.t === "voteRejected")).toMatchObject({ reason: "closed" });

    // 戻すと締め切りの Alarm が張り直され、票も受け付ける
    await command(screen, { op: "manualMode", on: false });
    expect(await runInDurableObject(room(), (_i: Room, state) => state.storage.getAlarm())).toBe(voting.deadline! + 500);
    voter.send({ t: "vote", roundId: voting.roundId, choice: "normal" });
    expect(await voter.waitFor((m) => m.t === "voteAck")).toMatchObject({ choice: "normal" });

    voter.close();
    screen.close();
  }, 20_000);

  it("リセットしても手動モードは残る", async () => {
    await command(admin, { op: "jump", stageNo: 1, attemptNo: 1 });
    await command(admin, { op: "manualMode", on: true });
    await command(admin, { op: "reset" });
    const view = admin.lastState()!;
    expect(view.phase).toBe("lobby");
    expect(view.manualMode).toBe(true);
    await command(admin, { op: "manualMode", on: false });
  });

  it("manualMode のない古い保存形式を読むと false になる", async () => {
    await runInDurableObject(room(), (instance: Room, state) => {
      const { manualMode: _m, ...old } = instance.debugSnapshot().state;
      state.storage.kv.put("state", old);
    });
    await evictDurableObject(room());
    await runInDurableObject(room(), (instance: Room) => {
      expect(instance.debugSnapshot().state.manualMode).toBe(false);
    });
  });
});
