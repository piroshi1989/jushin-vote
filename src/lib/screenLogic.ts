// /screen の表示に使う計算（仕様書 4章・6章）。Vue や DOM に頼らない純粋な関数だけにして単体テストする。

import type { Attempt, Caption, Choice, RoomView, StagesConfig } from "../../shared/types";

/** 挑戦回数の印（1本目〜3本目） */
export const ATTEMPT_MARKS: readonly string[] = ["①", "②", "③"];

export const CHOICE_LABEL: Record<Choice, string> = { anomaly: "異変あり", normal: "異変なし" };

/** 綱引きバーの「異変あり」側の幅（0〜100、小数可）。0票なら50（境目を中央に） */
export function anomalyPercent(anomaly: number, normal: number): number {
  const total = anomaly + normal;
  if (total <= 0) return 50;
  return (anomaly / total) * 100;
}

/** 表示用の整数％。合計が100になるように丸める（異変ありを四捨五入し、異変なし＝100−それ）。0票なら { anomaly: 0, normal: 0 } */
export function roundedPercents(anomaly: number, normal: number): { anomaly: number; normal: number } {
  const total = anomaly + normal;
  if (total <= 0) return { anomaly: 0, normal: 0 };
  const a = Math.round((anomaly / total) * 100);
  return { anomaly: a, normal: 100 - a };
}

export interface FileMark {
  label: string;
  file: string;
  ok: boolean;
}

export interface StageFileCheck {
  stageNo: number;
  marks: FileMark[];
  ok: boolean;
}

/** stages.json の全動画が、選んだフォルダ（ファイル名の集合）にそろっているか */
export function checkFiles(
  cfg: StagesConfig,
  names: ReadonlySet<string>,
): { stages: StageFileCheck[]; ok: boolean; found: number; total: number } {
  let found = 0;
  let total = 0;
  const stages = cfg.stages.map((stage) => {
    const marks = stage.attempts.map((a, i) => {
      const ok = names.has(a.file);
      total += 1;
      if (ok) found += 1;
      return { label: ATTEMPT_MARKS[i] ?? String(i + 1), file: a.file, ok };
    });
    return { stageNo: stage.no, marks, ok: marks.every((m) => m.ok) };
  });
  return { stages, ok: found === total, found, total };
}

/** 場面番号・挑戦回数（1始まり）から attempt を引く。なければ null */
export function attemptFor(cfg: StagesConfig, stageNo: number, attemptNo: number): Attempt | null {
  const stage = cfg.stages.find((s) => s.no === stageNo);
  if (!stage || attemptNo < 1) return null;
  return stage.attempts[attemptNo - 1] ?? null;
}

/** 再生位置 t 秒で出す字幕（at <= t < at + dur）。captions が undefined なら [] */
export function activeCaptions(captions: readonly Caption[] | undefined, t: number): Caption[] {
  if (!captions) return [];
  return captions.filter((c) => c.at <= t && t < c.at + c.dur);
}

/** 「3番の2本目が再生できません」 */
export function playbackErrorText(stageNo: number, attemptNo: number): string {
  return `${stageNo}番の${attemptNo}本目が再生できません`;
}

/** 次の場面の案内。最後の場面を抜けるときは「全ステージクリア」 */
function nextText(nextStageNo: number | null): string {
  return nextStageNo !== null ? `${nextStageNo}番へ` : "全ステージクリア";
}

/**
 * result / reveal の見出し（SPEC 4章）。view.phase が result/reveal でない、または view.outcome が null なら null。
 * - insufficient: head "投票が足りません", sub `（${anomaly+normal}票）`, tone "neutral"
 * - correct: head "正解！", sub nextStageNo !== null ? `${nextStageNo}番へ` : "全ステージクリア", tone "good"
 * - wrong: head `${stageNo}番に戻された…`, sub "別の動画でもう一度", tone "bad"
 * - exhausted: head "時間切れ！", sub nextStageNo !== null ? `${nextStageNo}番へ` : "全ステージクリア", tone "bad"
 */
export function resultHeadline(view: RoomView): { head: string; sub: string; tone: "good" | "bad" | "neutral" } | null {
  if (view.phase !== "result" && view.phase !== "reveal") return null;
  const o = view.outcome;
  if (!o) return null;
  switch (o.kind) {
    case "insufficient":
      return { head: "投票が足りません", sub: `（${o.anomaly + o.normal}票）`, tone: "neutral" };
    case "correct":
      return { head: "正解！", sub: nextText(view.nextStageNo), tone: "good" };
    case "wrong":
      return { head: `${view.stageNo}番に戻された…`, sub: "別の動画でもう一度", tone: "bad" };
    case "exhausted":
      return { head: "時間切れ！", sub: nextText(view.nextStageNo), tone: "bad" };
  }
}

/**
 * 会場の答えと正解の説明行。outcome が null / insufficient なら null。
 * venue: outcome.manual なら `会場の答え：${label}（挙手）`、そうでなければ `会場の答え：${label}（${その側の roundedPercents}％）`
 * truth: view.answer があれば `正解は「${label}」`、なければ ""
 */
export function judgementLines(view: RoomView): { venue: string; truth: string } | null {
  const o = view.outcome;
  // 判定済みなら venue は必ず入っているが、念のため null も弾く
  if (!o || o.kind === "insufficient" || o.venue === null) return null;
  const label = CHOICE_LABEL[o.venue];
  const venue = o.manual
    ? `会場の答え：${label}（挙手）`
    : `会場の答え：${label}（${roundedPercents(o.anomaly, o.normal)[o.venue]}％）`;
  const truth = view.answer ? `正解は「${CHOICE_LABEL[view.answer.isAnomaly ? "anomaly" : "normal"]}」` : "";
  return { venue, truth };
}
