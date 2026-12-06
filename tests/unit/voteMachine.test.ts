import { describe, expect, it } from "vitest";
import type { RoomView } from "../../shared/types";
import { backoffMs } from "../../src/lib/connection";
import { canVote, choose, initialVoteState, onReply, onView, resendIfDue } from "../../src/lib/voteMachine";

function view(over: Partial<RoomView> = {}): RoomView {
  return {
    rev: 1,
    phase: "voting",
    totalStages: 7,
    stageNo: 1,
    stageTitle: "受付",
    attemptNo: 1,
    isRetry: false,
    revote: 0,
    roundId: "r1",
    deadline: 20_000,
    serverNow: 5_000,
    outcome: null,
    answer: null,
    nextStageNo: null,
    myVote: null,
    manualMode: false,
    ...over,
  };
}

describe("投票の状態", () => {
  it("prompt ではまだ押せず、voting で押せる", () => {
    const s = onView(initialVoteState, view({ phase: "prompt" }));
    expect(canVote(s, view({ phase: "prompt" }), 0)).toBe(false);
    expect(choose(s, view({ phase: "prompt" }), "anomaly", 0)).toBeNull();
    const v = view();
    expect(canVote(onView(s, v), v, 6_000)).toBe(true);
  });

  it("押したら送信中、受付確認で投票済み。押し直しはできない", () => {
    const v = view();
    let s = onView(initialVoteState, v);
    const r = choose(s, v, "anomaly", 1000)!;
    expect(r.send).toEqual({ t: "vote", roundId: "r1", choice: "anomaly" });
    s = r.state;
    expect(s.pending?.choice).toBe("anomaly");
    expect(choose(s, v, "normal", 1100)).toBeNull();
    s = onReply(s, { t: "voteAck", roundId: "r1", choice: "anomaly" });
    expect(s.confirmed).toBe("anomaly");
    expect(s.pending).toBeNull();
    expect(choose(s, v, "normal", 1200)).toBeNull();
  });

  it("2秒たっても確認が来なければ同じ内容を送り直す", () => {
    const v = view();
    let s = choose(onView(initialVoteState, v), v, "normal", 1000)!.state;
    expect(resendIfDue(s, 2999)).toBeNull();
    const r = resendIfDue(s, 3000)!;
    expect(r.send).toEqual({ t: "vote", roundId: "r1", choice: "normal" });
    s = r.state;
    expect(resendIfDue(s, 4999)).toBeNull();
  });

  it("前のラウンドの受付確認・拒否は、いまの投票に使わない", () => {
    const v = view({ roundId: "r2" });
    const s = choose(onView(initialVoteState, v), v, "anomaly", 0)!.state;
    expect(onReply(s, { t: "voteAck", roundId: "r1", choice: "normal" })).toBe(s);
    expect(onReply(s, { t: "voteRejected", roundId: "r1", reason: "wrongRound" })).toBe(s);
  });

  it("ラウンドが変わったら、送信中も投票済みも捨てる（再投票で全員もう一度）", () => {
    let s = onView(initialVoteState, view({ myVote: "anomaly" }));
    expect(s.confirmed).toBe("anomaly");
    s = onView(s, view({ roundId: "r2", phase: "prompt", revote: 1 }));
    expect(s.confirmed).toBeNull();
    expect(s.roundId).toBe("r2");
  });

  it("再接続・再読み込みで届いた自分の票（myVote）を投票済みとして戻す", () => {
    const s = onView(initialVoteState, view({ myVote: "normal" }));
    expect(s.confirmed).toBe("normal");
    expect(canVote(s, view({ myVote: "normal" }), 6_000)).toBe(false);
  });

  it("送信中のまま投票時間が終わり、記録もなければ「間に合わなかった」", () => {
    const v = view();
    let s = choose(onView(initialVoteState, v), v, "anomaly", 0)!.state;
    s = onView(s, view({ phase: "result" }));
    expect(s.pending).toBeNull();
    expect(s.missed).toBe(true);
    expect(resendIfDue(s, 99_999)).toBeNull();
  });

  it("送信中のまま投票時間が終わっても、記録されていれば投票済み", () => {
    const v = view();
    let s = choose(onView(initialVoteState, v), v, "anomaly", 0)!.state;
    s = onView(s, view({ phase: "result", myVote: "anomaly" }));
    expect(s.confirmed).toBe("anomaly");
    expect(s.missed).toBe(false);
  });

  it("締め切りで拒否されたら送信中をやめる", () => {
    const v = view();
    let s = choose(onView(initialVoteState, v), v, "anomaly", 0)!.state;
    s = onReply(s, { t: "voteRejected", roundId: "r1", reason: "closed" });
    expect(s.pending).toBeNull();
    expect(s.missed).toBe(true);
    // 間に合わなかったあとは押せない
    expect(canVote(s, view(), 6_000)).toBe(false);
  });

  it("締め切りを過ぎたら、画面が voting のまま（回線が切れた）でも押せない", () => {
    const v = view({ deadline: 20_000 });
    const s = onView(initialVoteState, v);
    expect(canVote(s, v, 20_000)).toBe(true);
    expect(canVote(s, v, 20_001)).toBe(false);
    expect(choose(s, v, "anomaly", 20_001)).toBeNull();
  });

  it("スクリーンが手動モード（挙手）のあいだは押せない", () => {
    const v = view({ manualMode: true });
    const s = onView(initialVoteState, v);
    expect(canVote(s, v, 6_000)).toBe(false);
    expect(choose(s, v, "anomaly", 6_000)).toBeNull();
  });

  it("送信中に手動モードになったら、その票は捨てて送り直さない（間に合わなかった扱いにしない）", () => {
    const v = view();
    let s = choose(onView(initialVoteState, v), v, "anomaly", 0)!.state;
    s = onView(s, view({ manualMode: true }));
    expect(s.pending).toBeNull();
    expect(s.missed).toBe(false);
    expect(resendIfDue(s, 10_000)).toBeNull();
    // オンラインに戻れば、締め切り前なら押せる
    expect(canVote(onView(s, view()), view(), 6_000)).toBe(true);
  });

  it("締め切りの判定はサーバー時刻、送った時刻は端末の時刻で持つ", () => {
    const v = view();
    const r = choose(onView(initialVoteState, v), v, "normal", 19_000, 500)!;
    expect(r.state.pending?.sentAt).toBe(500);
    expect(resendIfDue(r.state, 2_499)).toBeNull();
    expect(resendIfDue(r.state, 2_500)).not.toBeNull();
  });

  it("再接続直後は待たずに送り直す（force）", () => {
    const v = view();
    const s = choose(onView(initialVoteState, v), v, "anomaly", 6_000, 1_000)!.state;
    expect(resendIfDue(s, 1_001)).toBeNull();
    const r = resendIfDue(s, 1_001, true)!;
    expect(r.send).toEqual({ t: "vote", roundId: "r1", choice: "anomaly" });
    expect(r.state.pending?.sentAt).toBe(1_001);
  });
});

describe("再接続の待ち時間", () => {
  it("0.5秒、1秒、2秒、4秒、以後5秒。±30％", () => {
    expect(backoffMs(0, () => 0.5)).toBe(500);
    expect(backoffMs(1, () => 0.5)).toBe(1000);
    expect(backoffMs(3, () => 0.5)).toBe(4000);
    expect(backoffMs(10, () => 0.5)).toBe(5000);
    expect(backoffMs(10, () => 0)).toBe(3500);
    expect(backoffMs(10, () => 1)).toBe(6500);
  });
});
