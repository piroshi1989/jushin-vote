import { describe, expect, it } from "vitest";
import type { OutcomeKind, Phase } from "../../shared/types";
import { type Cue, type CueMemo, cuesForView, tickForRemaining } from "../../src/lib/soundCues";

const on = { enabled: true, muted: false };

function v(roundId: string, phase: Phase, kind: OutcomeKind | null = null) {
  return {
    roundId,
    phase,
    outcome: kind ? { kind, venue: null, anomaly: 0, normal: 0, manual: false } : null,
  };
}

/** 状態を順に見せて、それぞれで鳴った音を返す */
function run(
  steps: ReturnType<typeof v>[],
  opts = on,
  source: CueMemo["source"] = "server",
  start: CueMemo | null = null,
): { cues: Cue[][]; memo: CueMemo | null } {
  let memo = start;
  const cues: Cue[][] = [];
  for (const s of steps) {
    const r = cuesForView(memo, s, source, opts);
    memo = r.memo;
    cues.push(r.cues);
  }
  return { cues, memo };
}

describe("cuesForView", () => {
  it("1ラウンドの流れ：投票開始、締め切り＋正解。再生中は鳴らさない", () => {
    const { cues } = run([
      v("r1", "lobby"),
      v("r1", "rules"),
      v("r2", "intro"),
      v("r2", "playing"),
      v("r2", "prompt"),
      v("r2", "voting"),
      v("r2", "result", "correct"),
      v("r2", "reveal", "correct"),
    ]);
    expect(cues).toEqual([[], [], [], [], [], ["votingStart"], ["close", "correct"], []]);
  });

  it("外れは「戻された」、3本目の外れ（時間切れ）も同じ音", () => {
    expect(run([v("r2", "voting"), v("r2", "result", "wrong")]).cues[1]).toEqual(["close", "wrong"]);
    expect(run([v("r2", "voting"), v("r2", "result", "exhausted")]).cues[1]).toEqual(["close", "wrong"]);
  });

  it("票数不足は締め切りだけ。再投票で投票開始、手動判定で判定の音", () => {
    const { cues } = run([
      v("r2", "voting"),
      v("r2", "result", "insufficient"),
      v("r3", "prompt"),
      v("r3", "voting"),
      v("r3", "result", "insufficient"),
      v("r3", "result", "correct"),
    ]);
    expect(cues).toEqual([[], ["close"], [], ["votingStart"], ["close"], ["correct"]]);
  });

  it("投票中の再投票（ラウンドIDだけ変わる）でも投票開始を鳴らす", () => {
    expect(run([v("r2", "voting"), v("r3", "voting")]).cues[1]).toEqual(["votingStart"]);
  });

  it("判定の書き換え（正解→外れ）では新しい判定の音だけ", () => {
    expect(run([v("r2", "result", "correct"), v("r2", "result", "wrong")]).cues[1]).toEqual(["wrong"]);
  });

  it("全ステージクリアは ending に入ったとき", () => {
    expect(run([v("r9", "reveal", "correct"), v("r9", "ending")]).cues[1]).toEqual(["clear"]);
    // 投票中のスキップから ending でも鳴らす
    expect(run([v("r9", "voting"), v("r9", "ending")]).cues[1]).toEqual(["clear"]);
  });

  it("最初に見えた状態では鳴らさない（result や ending の途中で再読み込み）", () => {
    expect(run([v("r2", "result", "correct")]).cues).toEqual([[]]);
    expect(run([v("r2", "voting")]).cues).toEqual([[]]);
    expect(run([v("r9", "ending")]).cues).toEqual([[]]);
  });

  it("同じ状態が届き直しても鳴らさない", () => {
    const { cues } = run([
      v("r2", "prompt"),
      v("r2", "voting"),
      v("r2", "voting"),
      v("r2", "result", "correct"),
      v("r2", "result", "correct"),
      v("r9", "ending"),
      v("r9", "ending"),
    ]);
    expect(cues).toEqual([[], ["votingStart"], [], ["close", "correct"], [], ["clear"], []]);
  });

  it("つなぎ直しで別のラウンドの result に飛んだら判定の音を鳴らさない", () => {
    expect(run([v("r2", "voting"), v("r4", "result", "correct")]).cues[1]).toEqual([]);
  });

  it("スキップ（voting → 次の intro）では鳴らさない", () => {
    expect(run([v("r2", "voting"), v("r3", "intro"), v("r3", "playing")]).cues.slice(1)).toEqual([[], []]);
  });

  it("手動モードへの切り替え・戻しでは鳴らさない。手動の中では同じように鳴る", () => {
    const online = run([v("r12", "prompt")]).memo;
    // 手動に切り替えるとラウンドIDが振り直される
    let r = cuesForView(online, v("r1", "voting"), "manual", on);
    expect(r.cues).toEqual([]);
    r = cuesForView(r.memo, v("r1", "result", "insufficient"), "manual", on);
    expect(r.cues).toEqual(["close"]);
    r = cuesForView(r.memo, v("r1", "result", "wrong"), "manual", on);
    expect(r.cues).toEqual(["wrong"]);
    // オンラインに戻す
    r = cuesForView(r.memo, v("r12", "voting"), "server", on);
    expect(r.cues).toEqual([]);
  });

  it("消音・オフでは鳴らさないが、状態は覚える（戻しても溜まった音を鳴らさない）", () => {
    for (const opts of [
      { enabled: true, muted: true },
      { enabled: false, muted: false },
    ]) {
      const { cues, memo } = run([v("r2", "prompt"), v("r2", "voting"), v("r2", "result", "correct")], opts);
      expect(cues.flat()).toEqual([]);
      expect(cuesForView(memo, v("r2", "result", "correct"), "server", on).cues).toEqual([]);
    }
  });
});

describe("tickForRemaining", () => {
  const base = run([v("r2", "prompt"), v("r2", "voting")]).memo;

  function ticks(seq: number[], phase: Phase = "voting", opts = on, memo = base): number[] {
    const played: number[] = [];
    let m = memo;
    for (const sec of seq) {
      const r = tickForRemaining(m, { roundId: "r2", phase }, sec, opts);
      m = r.memo;
      if (r.play) played.push(sec);
    }
    return played;
  }

  it("残り5〜1秒で1秒ごとに1回だけ", () => {
    expect(ticks([15, 14, 6, 6, 5, 5, 5, 4, 3, 3, 2, 1, 1, 0, 0])).toEqual([5, 4, 3, 2, 1]);
  });

  it("投票中以外では刻まない（再生中も）", () => {
    expect(ticks([5, 4, 3], "playing")).toEqual([]);
    expect(ticks([5, 4, 3], "prompt")).toEqual([]);
    expect(ticks([5, 4, 3], "result")).toEqual([]);
  });

  it("消音・オフでは鳴らさない", () => {
    expect(ticks([5, 4, 3], "voting", { enabled: true, muted: true })).toEqual([]);
    expect(ticks([5, 4, 3], "voting", { enabled: false, muted: false })).toEqual([]);
  });

  it("再投票（新しいラウンド）では同じ秒をもう一度刻む", () => {
    let m = base;
    let r = tickForRemaining(m, { roundId: "r2", phase: "voting" }, 3, on);
    m = r.memo;
    expect(r.play).toBe(true);
    r = tickForRemaining(m, { roundId: "r3", phase: "voting" }, 3, on);
    expect(r.play).toBe(true);
  });

  it("状態を一度も見ていなければ刻まない", () => {
    expect(ticks([5, 4], "voting", on, null)).toEqual([]);
  });

  it("状態が届き直しても、刻んだ秒は覚えている", () => {
    let m = tickForRemaining(base, { roundId: "r2", phase: "voting" }, 4, on).memo;
    m = cuesForView(m, v("r2", "voting"), "server", on).memo;
    expect(tickForRemaining(m, { roundId: "r2", phase: "voting" }, 4, on).play).toBe(false);
  });
});
