// /screen の効果音を「いつ・どれを」鳴らすかを決める（仕様書 17章）。Vue や Web Audio に頼らない純粋な関数だけにして単体テストする。
// 音そのものの合成は sound.ts。
//
// 鳴らすのは、この画面で見ていた状態から「その場で」変わったときだけ。
// - 開いた直後・再読み込み直後に最初に見えた状態では鳴らさない（result の途中で再読み込みしても「正解」を鳴らさない）
// - 同じ状態が届き直しても鳴らさない（ラウンドID＋状態＋判定の種類で見分ける）
// - 手動モードへの切り替え・オンラインへの戻しでは鳴らさない（ラウンドIDが振り直されるので、別の流れとして最初から見る）
// - 動画の再生中（playing）は鳴らさない

import type { OutcomeKind, Phase, RoomView } from "../../shared/types";

/**
 * votingStart 投票開始（voting に入ったとき）
 * tick        残り5秒からの1秒ごと
 * close       締め切り（voting → result）
 * correct     正解
 * wrong       戻された。3本目も外した「時間切れ」も同じ音（外れたことは同じなので）
 * clear       全ステージクリア（ending に入ったとき）
 */
export type Cue = "votingStart" | "tick" | "close" | "correct" | "wrong" | "clear";

/** 前に見た状態。source は「server」か「manual」（切り替えたら最初から見る） */
export interface CueMemo {
  source: "server" | "manual";
  roundId: string;
  phase: Phase;
  outcome: OutcomeKind | null;
  /** 最後に刻んだ残り秒（ラウンドごと） */
  tick: { roundId: string; sec: number } | null;
}

export interface CueOptions {
  /** stages.json の sound.enabled */
  enabled: boolean;
  /** M キーで消しているか */
  muted: boolean;
}

/** 判定の種類ごとの音。判定していない（票数不足）ときは鳴らさない */
function outcomeCue(kind: OutcomeKind | null): Cue | null {
  if (kind === "correct") return "correct";
  if (kind === "wrong" || kind === "exhausted") return "wrong";
  return null;
}

/**
 * 状態が届いたときに鳴らす音（順に鳴らす）と、次に渡す memo を返す。
 * 消音・オフのときも memo は進める（戻したときに、溜まっていた音をまとめて鳴らさないように）。
 */
export function cuesForView(
  prev: CueMemo | null,
  view: Pick<RoomView, "roundId" | "phase" | "outcome">,
  source: CueMemo["source"],
  opts: CueOptions,
): { memo: CueMemo; cues: Cue[] } {
  const kind = view.outcome?.kind ?? null;
  const memo: CueMemo = {
    source,
    roundId: view.roundId,
    phase: view.phase,
    outcome: kind,
    tick: prev && prev.source === source ? prev.tick : null,
  };
  // 最初に見えた状態・手動との切り替えでは鳴らさない
  if (!prev || prev.source !== source) return { memo, cues: [] };
  const sameRound = prev.roundId === view.roundId;
  // 同じ物が届き直した
  if (sameRound && prev.phase === view.phase && prev.outcome === kind) return { memo, cues: [] };

  const cues: Cue[] = [];
  if (view.phase === "voting") {
    // prompt から、または再投票（ラウンドIDが変わる）で投票が始まった
    if (!sameRound || prev.phase !== "voting") cues.push("votingStart");
  } else if (view.phase === "result") {
    // 判定の音は、そのラウンドを見ていたときだけ（つなぎ直しで別のラウンドの result に飛んだら鳴らさない）
    if (sameRound) {
      if (prev.phase === "voting") cues.push("close");
      const c = outcomeCue(kind);
      // 票数不足から手動判定・判定の書き換えでも、判定が変わったら鳴らす
      if (c && (prev.phase !== "result" || prev.outcome !== kind)) cues.push(c);
    }
  } else if (view.phase === "ending") {
    if (prev.phase !== "ending") cues.push("clear");
  }
  return { memo, cues: opts.enabled && !opts.muted ? cues : [] };
}

/** 刻みを鳴らす残り秒（5〜1） */
export const TICK_FROM_SEC = 5;

/**
 * 投票中の残り秒が変わったときに刻みを鳴らすか。鳴らすなら memo.tick を進める。
 * 刻みはその場のカウントダウンなので、再読み込みで投票の途中から見ても鳴らす（同じ秒は1回だけ）。
 */
export function tickForRemaining(
  memo: CueMemo | null,
  view: Pick<RoomView, "roundId" | "phase">,
  remaining: number,
  opts: CueOptions,
): { memo: CueMemo | null; play: boolean } {
  if (!memo || view.phase !== "voting" || remaining < 1 || remaining > TICK_FROM_SEC) return { memo, play: false };
  if (memo.tick && memo.tick.roundId === view.roundId && memo.tick.sec === remaining) return { memo, play: false };
  const next = { ...memo, tick: { roundId: view.roundId, sec: remaining } };
  return { memo: next, play: opts.enabled && !opts.muted };
}
