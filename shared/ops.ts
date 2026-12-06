// いまの状態で効く司会の操作（仕様書 14章の表）。
// /admin のボタンの有効・無効と、/screen のキー操作に使う。
// shared/game.ts の reduce と食い違わないことを tests/unit/ops.test.ts で確かめている。
// 進行のルールを変えたら、ここも合わせて直す。

import type { Command, RoomView } from "./types";

export type OpName = Command["op"];

/**
 * いまの状態で効く操作。
 * startedAt は screen／admin 向けの状態にだけ入る。入っていなければ（undefined）null と同じに扱う。
 * manualMode が入っていなければ false と同じに扱う。
 */
export function allowedOps(
  view: Pick<RoomView, "phase" | "outcome"> & { startedAt?: number | null; manualMode?: boolean },
): Set<OpName> {
  const { phase, outcome } = view;
  // 手動モードの間は、サーバーの進行は止まっている。戻す操作とリセットだけ効く
  if (view.manualMode) return new Set<OpName>(["manualMode", "reset"]);

  const ops = new Set<OpName>(["reset", "jump", "manualMode"]);

  // 計測開始はロビーで、まだ始めていないときだけ
  if (phase === "lobby" && (view.startedAt ?? null) === null) ops.add("startClock");

  // 次へ：result は判定が出ているときだけ（票数不足は再投票か手動判定でしか進めない）
  if (phase === "lobby" || phase === "rules" || phase === "playing" || phase === "reveal") ops.add("next");
  if (phase === "result" && outcome !== null && outcome.kind !== "insufficient") ops.add("next");

  if (phase === "voting") ops.add("close");

  // 再投票：判定が出た result では答えが分かってしまうので、票数不足のときだけ
  if (phase === "voting" || (phase === "result" && outcome?.kind === "insufficient")) ops.add("revote");

  if (phase !== "lobby" && phase !== "rules" && phase !== "ending") ops.add("skip");

  if (phase === "voting" || phase === "result") ops.add("manual");

  return ops;
}
