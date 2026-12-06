// 部屋（Durable Object）。進行の状態と票を持ち、全端末に配る。
// WebSocket Hibernation API を使う。メモリ上の値はすべてストレージから作り直せるようにする。

import { DurableObject } from "cloudflare:workers";
import { acceptsVote, initialState, nextAlarmAt, reduce, roundIdOf } from "../shared/game";
import {
  type ClientMessage,
  MAX_CONNECTIONS,
  MAX_MESSAGE_BYTES,
  PING,
  PONG,
  PRESENCE_THROTTLE_MS,
  RATE_MAX,
  RATE_WINDOW_MS,
  type ServerMessage,
  TALLY_THROTTLE_MS,
  parseClientMessage,
} from "../shared/protocol";
import type { Choice, GameEvent, GameState, Role, StagesConfig, Tally } from "../shared/types";
import { buildView } from "../shared/view";
import { STAGES } from "./config";

interface Attachment {
  role: Role;
  /** vote のみ */
  device: string | null;
}

const STATE_KEY = "state";

export class Room extends DurableObject<Env> {
  private readonly cfg: StagesConfig = STAGES;
  private state!: GameState;
  /** いまのラウンドの票数。起きたときにストレージから数え直す */
  private tally: Tally & { roundId: string } = { roundId: "", anomaly: 0, normal: 0 };
  private tallyTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** いたずら対策の受信数。退避で消えてよい */
  private readonly rate = new WeakMap<WebSocket, { start: number; count: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS votes (
          round_id  TEXT    NOT NULL,
          device_id TEXT    NOT NULL,
          choice    TEXT    NOT NULL,
          voted_at  INTEGER NOT NULL,
          PRIMARY KEY (round_id, device_id)
        )
      `);
      this.state = this.loadState();
      this.recountTally();
    });
    // 生存確認には Durable Object を起こさずに応答する
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  // ---------- 接続 ----------

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket で接続してください", { status: 426 });
    }
    // 役割と端末IDは Worker が検査して付ける（クライアントの値はそのまま使わない）
    const role = request.headers.get("X-Room-Role") as Role | null;
    const device = request.headers.get("X-Room-Device");
    if (role !== "vote" && role !== "screen" && role !== "admin") {
      return new Response("bad role", { status: 400 });
    }

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    const tags: string[] = [role];
    if (role === "vote" && device) tags.push(`d:${device}`);
    this.ctx.acceptWebSocket(server, tags);

    // 上限は観客の接続だけで数える。司会の画面（screen・admin）は満員でも必ず入れる
    if (role === "vote" && this.ctx.getWebSockets("vote").length > MAX_CONNECTIONS) {
      this.send(server, { t: "full" });
      server.close(1013, "full");
      return new Response(null, { status: 101, webSocket: client });
    }

    const attachment: Attachment = { role, device: role === "vote" ? device : null };
    server.serializeAttachment(attachment);

    this.send(server, { t: "state", view: this.viewFor(attachment, this.myVotes()) });
    if (role !== "vote") this.send(server, this.tallyMessage());
    this.schedulePresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES) return;
    if (!this.allowRate(ws)) {
      ws.close(1008, "too many messages");
      return;
    }
    const msg = parseClientMessage(message);
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!msg || !att) return;

    try {
      this.handle(ws, att, msg);
    } catch (err) {
      console.error({ message: "メッセージの処理に失敗", err: String(err) });
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // 閉じる手順を完了させる
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {
      // すでに閉じている
    }
    this.schedulePresence();
  }

  override async webSocketError(): Promise<void> {
    this.schedulePresence();
  }

  // ---------- 期限 ----------

  override async alarm(): Promise<void> {
    try {
      this.apply({ type: "timer" });
    } catch (err) {
      console.error({ message: "Alarm の処理に失敗", err: String(err) });
    }
    // 早く起きた場合や、処理に失敗した場合でも、次の期限の Alarm を張り直す
    this.syncAlarm();
  }

  // ---------- 処理 ----------

  private handle(ws: WebSocket, att: Attachment, msg: ClientMessage): void {
    if (msg.t === "vote") {
      if (att.role !== "vote" || !att.device) return;
      this.vote(ws, att.device, msg.roundId, msg.choice);
      return;
    }
    if (att.role === "vote") return;

    if (msg.t === "videoEnded") {
      if (att.role === "screen") this.apply({ type: "videoEnded", roundId: msg.roundId });
      return;
    }
    // command：古い状態を見て押した操作は捨て、最新の状態を送り直す
    if (msg.rev !== this.state.rev) {
      this.send(ws, { t: "state", view: this.viewFor(att, new Map()) });
      return;
    }
    this.apply({ type: "command", command: msg.command });
  }

  private vote(ws: WebSocket, device: string, roundId: string, choice: Choice): void {
    // いまのラウンド以外の票（再投票やラウンド変更の前に送った物の再送）は、記録の有無に関係なく弾く。
    // 端末が前のラウンドの受付確認を、いまの投票の確認と取り違えないようにする
    if (roundId !== roundIdOf(this.state)) {
      this.send(ws, { t: "voteRejected", roundId, reason: "wrongRound" });
      return;
    }
    // 同じラウンドにすでに投票していれば、記録済みの票を返す（票は増やさない）
    const existing = this.ctx.storage.sql
      .exec<{ choice: Choice }>("SELECT choice FROM votes WHERE round_id = ? AND device_id = ?", roundId, device)
      .toArray()[0];
    if (existing) {
      this.send(ws, { t: "voteAck", roundId, choice: existing.choice });
      return;
    }

    const verdict = acceptsVote(this.state, this.cfg, roundId, Date.now());
    if (verdict !== "ok") {
      this.send(ws, { t: "voteRejected", roundId, reason: verdict });
      return;
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO votes (round_id, device_id, choice, voted_at) VALUES (?, ?, ?, ?)",
      roundId,
      device,
      choice,
      Date.now(),
    );
    if (this.tally.roundId === roundId) this.tally[choice] += 1;
    this.send(ws, { t: "voteAck", roundId, choice });
    this.scheduleTally();
  }

  private apply(event: GameEvent): void {
    this.ensureTallyRound();
    const now = Date.now();
    const next = reduce(this.state, event, this.cfg, now, this.tally);
    if (!next) return;

    const prevRound = roundIdOf(this.state);
    const isReset = event.type === "command" && event.command.op === "reset";

    // 保存してからメモリを更新する
    this.ctx.storage.transactionSync(() => {
      if (isReset) this.ctx.storage.sql.exec("DELETE FROM votes");
      this.ctx.storage.kv.put(STATE_KEY, next);
    });
    this.state = next;
    this.syncAlarm();

    if (isReset || roundIdOf(next) !== prevRound) this.recountTally();
    this.broadcastState();
    this.flushTally();
  }

  private syncAlarm(): void {
    const at = nextAlarmAt(this.state, this.cfg);
    if (at === null) {
      void this.ctx.storage.deleteAlarm();
    } else {
      void this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1));
    }
  }

  // ---------- 送信 ----------

  private broadcastState(): void {
    const myVotes = this.myVotes();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att) this.send(ws, { t: "state", view: this.viewFor(att, myVotes) });
    }
  }

  private viewFor(att: Attachment, myVotes: Map<string, Choice>) {
    const myVote = att.role === "vote" && att.device ? (myVotes.get(att.device) ?? null) : null;
    return buildView(this.state, this.cfg, att.role, Date.now(), myVote);
  }

  /** いまのラウンドの、端末ごとの票 */
  private myVotes(): Map<string, Choice> {
    const rows = this.ctx.storage.sql
      .exec<{ device_id: string; choice: Choice }>(
        "SELECT device_id, choice FROM votes WHERE round_id = ?",
        roundIdOf(this.state),
      )
      .toArray();
    return new Map(rows.map((r) => [r.device_id, r.choice]));
  }

  private tallyMessage(): ServerMessage {
    this.ensureTallyRound();
    return { t: "tally", roundId: this.tally.roundId, anomaly: this.tally.anomaly, normal: this.tally.normal };
  }

  /** 集計は screen と admin にだけ、200ms で間引いて送る */
  private scheduleTally(): void {
    if (this.tallyTimer !== null) return;
    this.tallyTimer = setTimeout(() => {
      this.tallyTimer = null;
      this.flushTally();
    }, TALLY_THROTTLE_MS);
  }

  private flushTally(): void {
    const msg = this.tallyMessage();
    for (const ws of [...this.ctx.getWebSockets("screen"), ...this.ctx.getWebSockets("admin")]) {
      this.send(ws, msg);
    }
  }

  private schedulePresence(): void {
    if (this.presenceTimer !== null) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      const devices = new Set<string>();
      for (const ws of this.ctx.getWebSockets("vote")) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        const tag = this.ctx.getTags(ws).find((t) => t.startsWith("d:"));
        if (tag) devices.add(tag);
      }
      const msg: ServerMessage = { t: "presence", count: devices.size };
      for (const ws of [...this.ctx.getWebSockets("screen"), ...this.ctx.getWebSockets("admin")]) {
        this.send(ws, msg);
      }
    }, PRESENCE_THROTTLE_MS);
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // 切れかけの接続。再接続で状態を送り直すので捨ててよい
    }
  }

  // ---------- 補助 ----------

  private loadState(): GameState {
    const stored = this.ctx.storage.kv.get<GameState>(STATE_KEY);
    if (!stored) return initialState();
    // roundSeq がない古い保存形式（開発中のローカルだけに存在する）。以前のラウンドIDとは形が違うので、
    // どの数から始めても重ならない。投票中に読み込むとその回の票は数え直されないが、本番前なので許容する
    const saved: GameState = {
      ...stored,
      roundSeq: typeof stored.roundSeq === "number" ? stored.roundSeq : stored.rev,
      // manualMode がない古い保存形式は、手動モードでない扱い
      manualMode: stored.manualMode === true,
    };
    // stages.json を差し替えて場面や動画が減った場合は、最初からにする
    const stage = this.cfg.stages[saved.stageIdx];
    if (!stage || !stage.attempts[saved.attemptIdx]) {
      return { ...initialState(), rev: saved.rev + 1, roundSeq: saved.roundSeq + 1, manualMode: saved.manualMode };
    }
    return saved;
  }

  private recountTally(): void {
    const roundId = roundIdOf(this.state);
    const rows = this.ctx.storage.sql
      .exec<{ choice: Choice; n: number }>(
        "SELECT choice, COUNT(*) AS n FROM votes WHERE round_id = ? GROUP BY choice",
        roundId,
      )
      .toArray();
    this.tally = { roundId, anomaly: 0, normal: 0 };
    for (const r of rows) this.tally[r.choice] = r.n;
  }

  private ensureTallyRound(): void {
    if (this.tally.roundId !== roundIdOf(this.state)) this.recountTally();
  }

  private allowRate(ws: WebSocket): boolean {
    const now = Date.now();
    const r = this.rate.get(ws);
    if (!r || now - r.start > RATE_WINDOW_MS) {
      this.rate.set(ws, { start: now, count: 1 });
      return true;
    }
    r.count += 1;
    return r.count <= RATE_MAX;
  }

  // ---------- テスト用 ----------

  /** 単体テストで状態を見るため */
  debugSnapshot(): { state: GameState; tally: Tally; tallyRoundId: string } {
    return {
      state: this.state,
      tally: { anomaly: this.tally.anomaly, normal: this.tally.normal },
      tallyRoundId: this.tally.roundId,
    };
  }
}
