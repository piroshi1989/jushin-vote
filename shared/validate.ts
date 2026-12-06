// stages.json の形式検査（仕様書 7章）。問題があれば日本語のエラー文を返す。

import type { StagesConfig } from "./types";

const TIMING_KEYS = [
  "introSec",
  "promptSec",
  "votingSec",
  "graceMs",
  "minVotes",
  "targetMinutes",
  "roundSecEstimate",
] as const;

export function validateStages(input: unknown): string[] {
  const errors: string[] = [];
  if (typeof input !== "object" || input === null) return ["stages.json がオブジェクトではありません"];
  const cfg = input as Partial<StagesConfig>;

  if (typeof cfg.timings !== "object" || cfg.timings === null) {
    errors.push("timings がありません");
  } else {
    for (const key of TIMING_KEYS) {
      const v = (cfg.timings as unknown as Record<string, unknown>)[key];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        errors.push(`timings.${key} は0以上の数値にしてください`);
      }
    }
  }
  if (typeof cfg.showLiveBar !== "boolean") errors.push("showLiveBar は true か false にしてください");
  if (
    typeof cfg.sound !== "object" ||
    cfg.sound === null ||
    typeof cfg.sound.enabled !== "boolean" ||
    typeof cfg.sound.volume !== "number"
  ) {
    errors.push("sound は { enabled, volume } の形にしてください");
  }
  if (cfg.wifi !== undefined) {
    if (typeof cfg.wifi?.ssid !== "string" || typeof cfg.wifi?.password !== "string") {
      errors.push("wifi は { ssid, password } の形にしてください");
    }
  }

  if (!Array.isArray(cfg.stages) || cfg.stages.length === 0) {
    errors.push("stages が空です");
    return errors;
  }

  const seenNo = new Set<number>();
  const seenFile = new Set<string>();
  for (const [i, stage] of cfg.stages.entries()) {
    const label = `stages[${i}]`;
    if (typeof stage?.no !== "number" || !Number.isInteger(stage.no)) {
      errors.push(`${label}.no は整数にしてください`);
    } else if (seenNo.has(stage.no)) {
      errors.push(`場面番号 ${stage.no} が重複しています`);
    } else {
      seenNo.add(stage.no);
    }
    if (typeof stage?.title !== "string" || stage.title === "") errors.push(`${label}.title がありません`);

    if (!Array.isArray(stage?.attempts) || stage.attempts.length < 1 || stage.attempts.length > 3) {
      errors.push(`${label}.attempts は1〜3本にしてください`);
      continue;
    }
    for (const [j, attempt] of stage.attempts.entries()) {
      const alabel = `${label}.attempts[${j}]`;
      if (typeof attempt?.file !== "string" || attempt.file === "") {
        errors.push(`${alabel}.file がありません`);
      } else if (seenFile.has(attempt.file)) {
        errors.push(`動画ファイル ${attempt.file} が重複しています`);
      } else {
        seenFile.add(attempt.file);
      }
      if (typeof attempt?.isAnomaly !== "boolean") errors.push(`${alabel}.isAnomaly は true か false にしてください`);
      if (typeof attempt?.answer !== "string" || attempt.answer === "") errors.push(`${alabel}.answer がありません`);
      if (attempt?.captions !== undefined) {
        const ok =
          Array.isArray(attempt.captions) &&
          attempt.captions.every(
            (c) => typeof c?.at === "number" && typeof c?.dur === "number" && typeof c?.text === "string",
          );
        if (!ok) errors.push(`${alabel}.captions は { at, dur, text } の配列にしてください`);
      }
    }
  }
  return errors;
}
