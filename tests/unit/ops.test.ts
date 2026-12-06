import { describe, expect, it } from "vitest";
import { initialState, reduce } from "../../shared/game";
import { allowedOps, type OpName } from "../../shared/ops";
import type { Command, GameState, Outcome, OutcomeKind, StagesConfig, Tally } from "../../shared/types";
import { buildView } from "../../shared/view";

const cfg: StagesConfig = {
  timings: {
    introSec: 2,
    promptSec: 2,
    votingSec: 15,
    graceMs: 500,
    minVotes: 5,
    targetMinutes: 14,
    roundSecEstimate: 75,
  },
  showLiveBar: true,
  sound: { enabled: true, volume: 0.6 },
  stages: [
    {
      no: 1,
      title: "受付",
      attempts: [
        { file: "s1_a.mp4", isAnomaly: true, answer: "A" },
        { file: "s1_normal.mp4", isAnomaly: false, answer: "N" },
      ],
    },
    {
      no: 2,
      title: "診察",
      attempts: [{ file: "s2_normal.mp4", isAnomaly: false, answer: "N2" }],
    },
  ],
};

const NOW = 100_000;
const tally: Tally = { anomaly: 3, normal: 4 };

const commands: Record<OpName, Command> = {
  startClock: { op: "startClock" },
  next: { op: "next" },
  close: { op: "close" },
  revote: { op: "revote" },
  skip: { op: "skip" },
  manual: { op: "manual", choice: "anomaly" },
  reset: { op: "reset" },
  jump: { op: "jump", stageNo: 1, attemptNo: 1 },
  manualMode: { op: "manualMode", on: true },
};

/** 手動モードの切り替えは、いまと逆の値を送ったときに効く */
function commandFor(op: OpName, state: GameState): Command {
  return op === "manualMode" ? { op: "manualMode", on: !state.manualMode } : commands[op];
}

function outcome(kind: OutcomeKind): Outcome {
  return { kind, venue: kind === "insufficient" ? null : "anomaly", anomaly: 3, normal: 4, manual: false };
}

/** 場面の途中（1番の1本目）の状態 */
function inRound(patch: Partial<GameState>): GameState {
  return {
    ...initialState(),
    rev: 7,
    roundSeq: 3,
    startedAt: 1000,
    roundStartedAt: 50_000,
    ...patch,
  };
}

const fixtures: [string, GameState][] = [
  ["lobby（計測前）", initialState()],
  ["lobby（計測中）", { ...initialState(), startedAt: 1000 }],
  ["rules", { ...initialState(), phase: "rules", startedAt: 1000 }],
  ["intro", inRound({ phase: "intro", deadline: NOW + 2000 })],
  ["playing", inRound({ phase: "playing" })],
  ["prompt", inRound({ phase: "prompt", deadline: NOW + 2000 })],
  ["voting", inRound({ phase: "voting", deadline: NOW + 15_000 })],
  ["result（outcome なし）", inRound({ phase: "result" })],
  ...(["correct", "wrong", "exhausted", "insufficient"] as const).map(
    (k): [string, GameState] => [`result（${k}）`, inRound({ phase: "result", outcome: outcome(k) })],
  ),
  ...(["correct", "wrong", "exhausted"] as const).map(
    (k): [string, GameState] => [`reveal（${k}）`, inRound({ phase: "reveal", outcome: outcome(k) })],
  ),
  ["ending", inRound({ phase: "ending", stageIdx: 1, roundStartedAt: null, endedAt: 90_000 })],
];

/** 同じ状態で手動モードにした物 */
const manualFixtures: [string, GameState][] = fixtures.map(([name, state]) => [
  `${name}・手動モード`,
  { ...state, manualMode: true },
]);

describe("allowedOps と reduce が食い違わない", () => {
  for (const [name, state] of [...fixtures, ...manualFixtures]) {
    it(name, () => {
      const allowed = allowedOps(buildView(state, cfg, "admin", NOW));
      for (const op of Object.keys(commands) as OpName[]) {
        const changed = reduce(state, { type: "command", command: commandFor(op, state) }, cfg, NOW, tally) !== null;
        expect({ op, allowed: allowed.has(op) }).toEqual({ op, allowed: changed });
      }
    });
  }
});

describe("allowedOps", () => {
  it("reset と jump と manualMode はどの状態でも効く", () => {
    for (const [, state] of fixtures) {
      const allowed = allowedOps(buildView(state, cfg, "admin", NOW));
      expect(allowed.has("reset")).toBe(true);
      expect(allowed.has("jump")).toBe(true);
      expect(allowed.has("manualMode")).toBe(true);
    }
  });

  it("手動モードの間は manualMode と reset だけ", () => {
    for (const [, state] of manualFixtures) {
      const allowed = allowedOps(buildView(state, cfg, "admin", NOW));
      expect([...allowed].sort()).toEqual(["manualMode", "reset"]);
    }
    // vote 向けの状態にも manualMode が入るので、同じ判定になる
    expect([...allowedOps(buildView(manualFixtures[6]![1], cfg, "vote", NOW))].sort()).toEqual(["manualMode", "reset"]);
    // manualMode が入っていなければ false と同じ
    expect(allowedOps({ phase: "voting", outcome: null }).has("close")).toBe(true);
  });

  it("startedAt が入っていない（vote 向けの状態）ロビーでは計測開始できる扱い", () => {
    expect(allowedOps({ phase: "lobby", outcome: null }).has("startClock")).toBe(true);
    expect(allowedOps({ phase: "lobby", outcome: null, startedAt: 5 }).has("startClock")).toBe(false);
  });

  it("票数不足の result では次へ進めず、再投票と手動判定だけ", () => {
    const allowed = allowedOps({ phase: "result", outcome: outcome("insufficient") });
    expect([...allowed].sort()).toEqual(["jump", "manual", "manualMode", "reset", "revote", "skip"]);
  });
});
