import { describe, expect, it } from "vitest";
import stagesJson from "../../stages.json";
import { initialState, reduce } from "../../shared/game";
import { parseClientMessage } from "../../shared/protocol";
import type { GameState, Phase, StagesConfig } from "../../shared/types";
import { validateStages } from "../../shared/validate";
import { buildView } from "../../shared/view";

const cfg = stagesJson as StagesConfig;

describe("stages.json", () => {
  it("形式検査を通る", () => {
    expect(validateStages(cfg)).toEqual([]);
  });
  it("場面番号の重複、動画0本・4本、ファイルの重複を見つける", () => {
    const a = cfg.stages[0]!.attempts[0]!;
    const bad = {
      ...cfg,
      stages: [
        { no: 1, title: "x", attempts: [a] },
        { no: 1, title: "y", attempts: [] },
        { no: 2, title: "z", attempts: [a, a, a, a] },
        { no: 3, title: "w", attempts: [a] },
      ],
    };
    const errors = validateStages(bad);
    expect(errors).toContain("場面番号 1 が重複しています");
    expect(errors).toContain("stages[1].attempts は1〜3本にしてください");
    expect(errors).toContain("stages[2].attempts は1〜3本にしてください");
    expect(errors).toContain(`動画ファイル ${a.file} が重複しています`);
  });
});

describe("観客に送る状態（答えを漏らさない）", () => {
  const phasesBeforeResult: Phase[] = ["lobby", "rules", "intro", "playing", "prompt", "voting"];
  for (const phase of phasesBeforeResult) {
    it(`${phase} では正解・答え・ファイル名を含まない`, () => {
      const s: GameState = { ...initialState(), phase };
      const json = JSON.stringify(buildView(s, cfg, "vote", 0));
      const attempt = cfg.stages[0]!.attempts[0]!;
      expect(json).not.toContain(attempt.answer);
      expect(json).not.toContain(attempt.file);
      expect(json).not.toContain("isAnomaly");
    });
  }

  it("result では正解（異変の有無）と自分の票を送るが、答えの文字とファイル名は送らない", () => {
    let s: GameState = { ...initialState(), phase: "voting", deadline: 0 };
    s = reduce(s, { type: "timer" }, cfg, 10_000, { anomaly: 9, normal: 1 })!;
    expect(s.phase).toBe("result");
    const view = buildView(s, cfg, "vote", 0, "anomaly");
    expect(view.answer).toEqual({ isAnomaly: true, text: null });
    expect(view.myVote).toBe("anomaly");
    const json = JSON.stringify(view);
    expect(json).not.toContain(cfg.stages[0]!.attempts[0]!.answer);
    expect(json).not.toContain(".mp4");
  });

  it("reveal で初めて答えの文字を送る", () => {
    let s: GameState = { ...initialState(), phase: "voting", deadline: 0 };
    s = reduce(s, { type: "timer" }, cfg, 10_000, { anomaly: 9, normal: 1 })!;
    s = reduce(s, { type: "command", command: { op: "next" } }, cfg, 11_000, { anomaly: 9, normal: 1 })!;
    expect(s.phase).toBe("reveal");
    expect(buildView(s, cfg, "vote", 0).answer?.text).toBe(cfg.stages[0]!.attempts[0]!.answer);
  });

  it("票数不足の result では答えを出さない", () => {
    let s: GameState = { ...initialState(), phase: "voting", deadline: 0 };
    s = reduce(s, { type: "timer" }, cfg, 10_000, { anomaly: 1, normal: 0 })!;
    expect(s.outcome?.kind).toBe("insufficient");
    expect(buildView(s, cfg, "vote", 0).answer).toBeNull();
  });

  it("screen にはファイル名を渡す", () => {
    expect(buildView(initialState(), cfg, "screen", 0).file).toBe(cfg.stages[0]!.attempts[0]!.file);
  });
});

describe("受信の検査", () => {
  it("正しい形だけを通す", () => {
    expect(parseClientMessage('{"t":"vote","roundId":"s1-a1-v0","choice":"anomaly"}')).toEqual({
      t: "vote",
      roundId: "s1-a1-v0",
      choice: "anomaly",
    });
    expect(parseClientMessage('{"t":"vote","roundId":"s1-a1-v0","choice":"maybe"}')).toBeNull();
    expect(parseClientMessage("not json")).toBeNull();
    expect(parseClientMessage('{"t":"command","rev":3,"command":{"op":"drop"}}')).toBeNull();
    expect(parseClientMessage('{"t":"command","rev":3,"command":{"op":"manual","choice":"normal"}}')).toEqual({
      t: "command",
      rev: 3,
      command: { op: "manual", choice: "normal" },
    });
    expect(parseClientMessage('{"t":"command","rev":3,"command":{"op":"manualMode","on":true}}')).toEqual({
      t: "command",
      rev: 3,
      command: { op: "manualMode", on: true },
    });
    expect(parseClientMessage('{"t":"command","rev":3,"command":{"op":"manualMode","on":false}}')).toEqual({
      t: "command",
      rev: 3,
      command: { op: "manualMode", on: false },
    });
    expect(parseClientMessage('{"t":"command","rev":3,"command":{"op":"manualMode","on":"yes"}}')).toBeNull();
    expect(parseClientMessage('{"t":"command","rev":3,"command":{"op":"manualMode"}}')).toBeNull();
  });
});

describe("手動モードの表示", () => {
  it("vote・screen・admin のすべてに manualMode を送る", () => {
    for (const role of ["vote", "screen", "admin"] as const) {
      expect(buildView(initialState(), cfg, role, 0).manualMode).toBe(false);
      expect(buildView({ ...initialState(), manualMode: true }, cfg, role, 0).manualMode).toBe(true);
    }
  });
});
