// 判定と状態遷移。時刻と票数を引数で受け取る純粋な関数だけを置く。
// Durable Object と、/screen の手動モード（サーバーなし）の両方がこれを使う。

import type {
  Attempt,
  Choice,
  Command,
  GameEvent,
  GameState,
  Outcome,
  OutcomeKind,
  Stage,
  StagesConfig,
  Tally,
} from "./types";

export function initialState(): GameState {
  return {
    rev: 0,
    phase: "lobby",
    stageIdx: 0,
    attemptIdx: 0,
    revote: 0,
    roundSeq: 0,
    deadline: null,
    startedAt: null,
    endedAt: null,
    roundStartedAt: null,
    outcome: null,
    rounds: [],
    manualMode: false,
  };
}

export function currentStage(state: GameState, cfg: StagesConfig): Stage {
  const stage = cfg.stages[state.stageIdx];
  if (!stage) throw new Error(`場面がありません: stageIdx=${state.stageIdx}`);
  return stage;
}

export function currentAttempt(state: GameState, cfg: StagesConfig): Attempt {
  const attempt = currentStage(state, cfg).attempts[state.attemptIdx];
  if (!attempt) throw new Error(`動画がありません: attemptIdx=${state.attemptIdx}`);
  return attempt;
}

/**
 * ラウンドID。投票機会ごとに一意（例：r12）。場面・挑戦回数とは独立させ、
 * 同じ場面・同じ動画へ戻っても以前の票と混ざらないようにする。
 * 画面側はこの文字列の形に頼らず、サーバーから受け取った値をそのまま使う。
 */
export function roundIdOf(state: GameState): string {
  return `r${state.roundSeq}`;
}

/**
 * 会場の答え。異変率（異変あり ÷ 投票総数）が50％以上なら「異変あり」。
 * 0票、または minVotes 未満なら判定しない（null）。
 */
export function venueAnswer(tally: Tally, minVotes: number): Choice | null {
  const total = tally.anomaly + tally.normal;
  if (total === 0 || total < minVotes) return null;
  return tally.anomaly * 2 >= total ? "anomaly" : "normal";
}

function outcomeFor(
  venue: Choice | null,
  tally: Tally,
  manual: boolean,
  state: GameState,
  cfg: StagesConfig,
): Outcome {
  let kind: OutcomeKind;
  if (venue === null) {
    kind = "insufficient";
  } else {
    const truth: Choice = currentAttempt(state, cfg).isAnomaly ? "anomaly" : "normal";
    const isLast = state.attemptIdx >= currentStage(state, cfg).attempts.length - 1;
    kind = venue === truth ? "correct" : isLast ? "exhausted" : "wrong";
  }
  return { kind, venue, anomaly: tally.anomaly, normal: tally.normal, manual };
}

/** サーバーが次に起きるべき時刻。なければ null */
export function nextAlarmAt(state: GameState, cfg: StagesConfig): number | null {
  // 手動モードの間は期限で進めない。戻したときに過ぎていた期限は、次の Alarm ですぐ進む
  if (state.manualMode || state.deadline === null) return null;
  if (state.phase === "intro" || state.phase === "prompt") return state.deadline;
  if (state.phase === "voting") return state.deadline + cfg.timings.graceMs;
  return null;
}

/** この票を受け付けてよいか。締め切りのあと graceMs までは受け付ける */
export function acceptsVote(
  state: GameState,
  cfg: StagesConfig,
  roundId: string,
  now: number,
): "ok" | "closed" | "wrongRound" {
  if (state.manualMode) return "closed";
  if (state.phase !== "voting" || state.deadline === null) return "closed";
  if (roundId !== roundIdOf(state)) return "wrongRound";
  if (now > state.deadline + cfg.timings.graceMs) return "closed";
  return "ok";
}

function enterIntro(
  state: GameState,
  cfg: StagesConfig,
  now: number,
  stageIdx: number,
  attemptIdx: number,
): GameState {
  return {
    ...state,
    phase: "intro",
    stageIdx,
    attemptIdx,
    revote: 0,
    roundSeq: state.roundSeq + 1,
    deadline: now + cfg.timings.introSec * 1000,
    roundStartedAt: now,
    endedAt: null,
    outcome: null,
  };
}

function recordRound(state: GameState, now: number, kind: OutcomeKind | "skipped"): GameState {
  if (state.roundStartedAt === null) return state;
  return {
    ...state,
    rounds: [...state.rounds, { roundId: roundIdOf(state), ms: now - state.roundStartedAt, kind }],
    roundStartedAt: null,
  };
}

function toNextStage(state: GameState, cfg: StagesConfig, now: number): GameState {
  if (state.stageIdx + 1 < cfg.stages.length) {
    return enterIntro(state, cfg, now, state.stageIdx + 1, 0);
  }
  return { ...state, phase: "ending", deadline: null, endedAt: now };
}

function toPrompt(state: GameState, cfg: StagesConfig, now: number): GameState {
  return { ...state, phase: "prompt", deadline: now + cfg.timings.promptSec * 1000, outcome: null };
}

function toResult(state: GameState, outcome: Outcome): GameState {
  return { ...state, phase: "result", deadline: null, outcome };
}

function applyCommand(
  state: GameState,
  command: Command,
  cfg: StagesConfig,
  now: number,
  tally: Tally,
): GameState | null {
  const { phase } = state;

  // 手動モードの切り替えは、どの状態でも効く。ほかは何も変えない（期限もそのまま）
  if (command.op === "manualMode") {
    if (state.manualMode === command.on) return null;
    return { ...state, manualMode: command.on };
  }
  // 手動モードの間は /screen が進行している。サーバーの進行は止め、リセットだけ受け付ける
  if (state.manualMode && command.op !== "reset") return null;

  switch (command.op) {
    case "startClock":
      if (phase !== "lobby" || state.startedAt !== null) return null;
      return { ...state, startedAt: now };

    case "next":
      if (phase === "lobby") {
        return { ...state, phase: "rules", startedAt: state.startedAt ?? now };
      }
      if (phase === "rules") return enterIntro(state, cfg, now, 0, 0);
      if (phase === "playing") return toPrompt(state, cfg, now);
      if (phase === "result") {
        // 票数不足のときは、再投票か手動判定でしか進めない
        if (!state.outcome || state.outcome.kind === "insufficient") return null;
        return { ...state, phase: "reveal" };
      }
      if (phase === "reveal") {
        const kind = state.outcome?.kind ?? "skipped";
        const recorded = recordRound(state, now, kind);
        if (kind === "wrong") {
          return enterIntro(recorded, cfg, now, state.stageIdx, state.attemptIdx + 1);
        }
        return toNextStage(recorded, cfg, now);
      }
      return null;

    case "close":
      if (phase !== "voting") return null;
      return toResult(state, outcomeFor(venueAnswer(tally, cfg.timings.minVotes), tally, false, state, cfg));

    case "revote":
      // 判定が出た result では答えが分かってしまうので、票数不足のときだけ再投票できる
      if (phase === "voting" || (phase === "result" && state.outcome?.kind === "insufficient")) {
        return { ...toPrompt(state, cfg, now), revote: state.revote + 1, roundSeq: state.roundSeq + 1 };
      }
      return null;

    case "skip":
      if (phase === "lobby" || phase === "rules" || phase === "ending") return null;
      {
        // 判定が出たあとのスキップは、その判定として記録する（やり直し回数と平均時間に含める）
        const judged =
          (phase === "result" || phase === "reveal") && state.outcome && state.outcome.kind !== "insufficient";
        const kind = judged && state.outcome ? state.outcome.kind : "skipped";
        return toNextStage(recordRound(state, now, kind), cfg, now);
      }

    case "manual":
      if (phase !== "voting" && phase !== "result") return null;
      return toResult(state, outcomeFor(command.choice, tally, true, state, cfg));

    case "reset":
      // rev と roundSeq は戻さず、roundSeq は1つ進める。古い画面からの操作や古い票が、
      // リセット後の lobby やリセット後のゲームに効かないようにする。
      // 手動モードは戻さない（/screen はまだ手動で進行している）
      return { ...initialState(), rev: state.rev, roundSeq: state.roundSeq + 1, manualMode: state.manualMode };

    case "jump": {
      const stageIdx = cfg.stages.findIndex((s) => s.no === command.stageNo);
      const stage = cfg.stages[stageIdx];
      const attemptIdx = command.attemptNo - 1;
      if (!stage || !Number.isInteger(attemptIdx) || !stage.attempts[attemptIdx]) return null;
      const jumped = enterIntro(state, cfg, now, stageIdx, attemptIdx);
      return { ...jumped, startedAt: state.startedAt ?? now };
    }
  }
}

/**
 * 状態を1つ進める。何も変わらないとき（効かない状態での操作など）は null。
 * tally には、いまのラウンドの票数を渡す。
 */
export function reduce(
  state: GameState,
  event: GameEvent,
  cfg: StagesConfig,
  now: number,
  tally: Tally,
): GameState | null {
  let next: GameState | null = null;

  if (event.type === "command") {
    next = applyCommand(state, event.command, cfg, now, tally);
  } else if (state.manualMode) {
    // 手動モードの間は、動画の終了でも期限でも進めない
    next = null;
  } else if (event.type === "videoEnded") {
    // 現在のラウンドと合う最初の1通だけを使う
    if (state.phase === "playing" && event.roundId === roundIdOf(state)) {
      next = toPrompt(state, cfg, now);
    }
  } else {
    const due = nextAlarmAt(state, cfg);
    if (due !== null && now >= due) {
      if (state.phase === "intro") {
        next = { ...state, phase: "playing", deadline: null };
      } else if (state.phase === "prompt") {
        next = { ...state, phase: "voting", deadline: now + cfg.timings.votingSec * 1000 };
      } else if (state.phase === "voting") {
        next = toResult(state, outcomeFor(venueAnswer(tally, cfg.timings.minVotes), tally, false, state, cfg));
      }
    }
  }

  return next ? { ...next, rev: state.rev + 1 } : null;
}

export interface TimeEstimate {
  elapsedMs: number;
  /** 終了見込み。前提は「これ以降はやり直しなし」 */
  projectedMs: number;
  overTarget: boolean;
  /** いまの場面を含めない、残りの場面数 */
  remainingStages: number;
  /** ここまでのやり直しの回数（外れて同じ場面をもう一度やった回数） */
  retries: number;
}

/** /admin に出す経過時間と終了見込み。計測を始めていなければ null */
export function estimateEnd(
  state: Pick<GameState, "phase" | "stageIdx" | "startedAt" | "endedAt" | "roundStartedAt" | "rounds" | "outcome">,
  cfg: Pick<StagesConfig, "timings"> & { stageCount: number },
  now: number,
): TimeEstimate | null {
  if (state.startedAt === null) return null;
  const played = state.rounds.filter((r) => r.kind !== "skipped");
  const avg =
    played.length > 0
      ? played.reduce((sum, r) => sum + r.ms, 0) / played.length
      : cfg.timings.roundSecEstimate * 1000;
  const retries = state.rounds.filter((r) => r.kind === "wrong").length;

  const elapsedMs = Math.max(0, (state.endedAt ?? now) - state.startedAt);
  let remainingMs: number;
  let remainingStages: number;
  if (state.phase === "ending") {
    remainingMs = 0;
    remainingStages = 0;
  } else if (state.phase === "lobby" || state.phase === "rules") {
    remainingStages = cfg.stageCount;
    remainingMs = cfg.stageCount * avg;
  } else {
    remainingStages = cfg.stageCount - state.stageIdx - 1;
    const inRound = state.roundStartedAt === null ? 0 : now - state.roundStartedAt;
    remainingMs = remainingStages * avg + Math.max(0, avg - inRound);
    // 外れが確定していれば、同じ場面のやり直し1ラウンドぶんは必ずかかる
    const judged = state.phase === "result" || state.phase === "reveal";
    if (judged && state.outcome?.kind === "wrong") remainingMs += avg;
  }
  const projectedMs = elapsedMs + remainingMs;
  return {
    elapsedMs,
    projectedMs,
    overTarget: projectedMs > cfg.timings.targetMinutes * 60_000,
    remainingStages,
    retries,
  };
}
