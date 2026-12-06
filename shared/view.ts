// 端末に送る状態（RoomView）を作る。
// 観客のスマホに、結果発表より前の正解・答えの文字・動画ファイル名を入れないのはここで守る。

import { currentAttempt, currentStage, roundIdOf } from "./game";
import type { Choice, GameState, Role, RoomView, StagesConfig } from "./types";

export function buildView(
  state: GameState,
  cfg: StagesConfig,
  role: Role,
  now: number,
  myVote: Choice | null = null,
): RoomView {
  const stage = currentStage(state, cfg);
  const attempt = currentAttempt(state, cfg);
  const judged =
    (state.phase === "result" || state.phase === "reveal") &&
    state.outcome !== null &&
    state.outcome.kind !== "insufficient";

  let nextStageNo: number | null = null;
  if (judged && state.outcome) {
    nextStageNo =
      state.outcome.kind === "wrong" ? stage.no : (cfg.stages[state.stageIdx + 1]?.no ?? null);
  }

  const view: RoomView = {
    rev: state.rev,
    phase: state.phase,
    totalStages: cfg.stages.length,
    stageNo: stage.no,
    stageTitle: stage.title,
    attemptNo: state.attemptIdx + 1,
    isRetry: state.attemptIdx > 0,
    revote: state.revote,
    roundId: roundIdOf(state),
    deadline: state.deadline,
    serverNow: now,
    outcome: state.phase === "result" || state.phase === "reveal" ? state.outcome : null,
    answer: judged
      ? { isAnomaly: attempt.isAnomaly, text: state.phase === "reveal" ? attempt.answer : null }
      : null,
    nextStageNo,
    manualMode: state.manualMode,
  };

  if (role === "vote") {
    view.myVote = myVote;
  } else {
    view.file = attempt.file;
    view.startedAt = state.startedAt;
    view.endedAt = state.endedAt;
    view.roundStartedAt = state.roundStartedAt;
    view.rounds = state.rounds;
  }
  return view;
}
