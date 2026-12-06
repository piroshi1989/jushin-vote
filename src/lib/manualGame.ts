// 手動モード（仕様書 19章）。サーバーなしで /screen だけで進行する。
//
// 状態遷移はサーバーと同じ shared/game.ts の reduce をそのまま使う。
// 手動の間は挙手で判定するので、票数は常に0票として渡し、判定は manual 操作（← ／ →）で入れる。
// 回線が切れても最後まで進められるように、状態は変わるたびに localStorage に保存する。

import { initialState, nextAlarmAt, reduce } from "../../shared/game";
import type { Command, GameEvent, GameState, Phase, RoomView, StagesConfig, Tally } from "../../shared/types";
import { validateStages } from "../../shared/validate";
import { buildView } from "../../shared/view";

/** localStorage のキー */
export const MANUAL_STATE_KEY = "jushin.manualState";
export const STAGES_CACHE_KEY = "jushin.stagesCache";

const zeroTally: Tally = { anomaly: 0, normal: 0 };

const PHASES: readonly Phase[] = [
  "lobby",
  "rules",
  "intro",
  "playing",
  "prompt",
  "voting",
  "result",
  "reveal",
  "ending",
];

/**
 * 手動に切り替えた時点のサーバーの状態（screen 向けの RoomView）から、続きを進めるための GameState を作る。
 * roundSeq は0から始める（手動の間のラウンドIDはどこにも送らないので、サーバーの通番と合わせなくてよい）。
 * view がない、または場面・動画が cfg に見つからないときは最初（lobby）から。
 */
export function stateFromView(
  view: RoomView | null,
  cfg: StagesConfig,
  serverNow = Date.now(),
  localNow = Date.now(),
): GameState {
  if (!view) return initialState();
  const stageIdx = cfg.stages.findIndex((s) => s.no === view.stageNo);
  const attemptIdx = view.attemptNo - 1;
  if (stageIdx < 0 || !cfg.stages[stageIdx]?.attempts[attemptIdx]) return initialState();
  // 手動エンジンはPC時計で進む。切り替える「現在」の時計差だけ移し、
  // 最後の state を受け取ってから経過した時間や、ラウンドの実測時間は巻き戻さない。
  const offset = localNow - serverNow;
  const localTime = (at: number | null | undefined) => at == null ? null : at + offset;
  return {
    rev: view.rev,
    phase: view.phase,
    stageIdx,
    attemptIdx,
    revote: view.revote,
    roundSeq: 0,
    deadline: localTime(view.deadline),
    startedAt: localTime(view.startedAt),
    endedAt: localTime(view.endedAt),
    roundStartedAt: localTime(view.roundStartedAt),
    outcome: view.outcome ?? null,
    rounds: view.rounds ?? [],
    // 手元のエンジンが自分で進行するので、手元の状態では常に false
    manualMode: false,
  };
}

export interface ManualGameOptions {
  onChange: (state: GameState) => void;
  /** 既定 Date.now */
  now?: () => number;
  /** 既定 globalThis.localStorage（使えなければ保存しない） */
  storage?: Storage | null;
}

export class ManualGame {
  private current: GameState;
  private readonly now: () => number;
  private readonly storage: Storage | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  /** 作った時点で保存し、期限のタイマーを張る */
  constructor(
    private readonly cfg: StagesConfig,
    state: GameState,
    private readonly opts: ManualGameOptions,
  ) {
    // 手元では manualMode を立てない（立っていると reduce が進行を止めてしまう）
    this.current = state.manualMode ? { ...state, manualMode: false } : state;
    this.now = opts.now ?? Date.now;
    this.storage = resolveStorage(opts.storage);
    saveManualState(this.current, this.storage);
    this.schedule();
  }

  get state(): GameState {
    return this.current;
  }

  /** screen 向けの表示用 */
  view(): RoomView {
    return buildView(this.current, this.cfg, "screen", this.now());
  }

  /** 操作を進める。変わったら true */
  command(command: Command): boolean {
    return this.dispatch({ type: "command", command });
  }

  /** 動画が最後まで再生された */
  videoEnded(roundId: string): boolean {
    return this.dispatch({ type: "videoEnded", roundId });
  }

  /** タイマーを止める（保存した状態は消さない）。止めたあとはタイマーを張り直さない */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  private dispatch(event: GameEvent): boolean {
    const next = reduce(this.current, event, this.cfg, this.now(), zeroTally);
    if (!next) return false;
    this.apply(next);
    return true;
  }

  private apply(next: GameState): void {
    this.current = next;
    saveManualState(next, this.storage);
    this.schedule();
    this.opts.onChange(next);
  }

  /** 次の期限（intro・prompt の自動進行、voting の締め切り＋猶予）にタイマーを1つだけ張る */
  private schedule(): void {
    this.clearTimer();
    if (this.stopped) return;
    const due = nextAlarmAt(this.current, this.cfg);
    if (due === null) return;
    this.timer = setTimeout(() => this.onTimer(), Math.max(0, due - this.now()));
  }

  private onTimer(): void {
    this.timer = null;
    const next = reduce(this.current, { type: "timer" }, this.cfg, this.now(), zeroTally);
    if (next) {
      this.apply(next);
      return;
    }
    // 時計のずれで少し早く起きたときは張り直す（期限を過ぎていて変わらないなら、もう張らない）
    const due = nextAlarmAt(this.current, this.cfg);
    if (due !== null && due > this.now()) this.schedule();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** 保存した手動の状態。なければ・壊れていれば null */
export function loadManualState(storage?: Storage | null): GameState | null {
  const raw = readItem(resolveStorage(storage), MANUAL_STATE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    // manualMode がない（この項目ができる前に保存した）状態も読む。手元の状態では常に false
    return isGameState(parsed) ? { ...parsed, manualMode: false } : null;
  } catch {
    return null;
  }
}

export function clearManualState(storage?: Storage | null): void {
  const s = resolveStorage(storage);
  try {
    s?.removeItem(MANUAL_STATE_KEY);
  } catch {
    // 消せなくても進行は続ける
  }
}

/** ロビーで取得した stages.json を保存しておく（回線が切れても手動で最後まで進めるため） */
export function saveStagesCache(cfg: StagesConfig, storage?: Storage | null): void {
  writeItem(resolveStorage(storage), STAGES_CACHE_KEY, JSON.stringify(cfg));
}

/** 保存した stages.json。なければ・形式が誤っていれば null */
export function loadStagesCache(storage?: Storage | null): StagesConfig | null {
  const raw = readItem(resolveStorage(storage), STAGES_CACHE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return validateStages(parsed).length === 0 ? (parsed as StagesConfig) : null;
  } catch {
    return null;
  }
}

function saveManualState(state: GameState, storage: Storage | null): void {
  writeItem(storage, MANUAL_STATE_KEY, JSON.stringify(state));
}

/** undefined なら localStorage。使えない環境（プライベートモードの制限など）では null */
function resolveStorage(storage: Storage | null | undefined): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readItem(storage: Storage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function writeItem(storage: Storage | null, key: string, value: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // 容量超過などで保存できなくても、画面の進行は止めない
  }
}

function isNumOrNull(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v));
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** 保存した状態の形をざっと確かめる（場面の範囲は cfg がないので見ない） */
function isGameState(v: unknown): v is GameState {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  return (
    isInt(s.rev) &&
    typeof s.phase === "string" &&
    (PHASES as readonly string[]).includes(s.phase) &&
    isInt(s.stageIdx) &&
    isInt(s.attemptIdx) &&
    isInt(s.revote) &&
    isInt(s.roundSeq) &&
    isNumOrNull(s.deadline) &&
    isNumOrNull(s.startedAt) &&
    isNumOrNull(s.endedAt) &&
    isNumOrNull(s.roundStartedAt) &&
    (s.outcome === null || (typeof s.outcome === "object" && typeof (s.outcome as { kind?: unknown }).kind === "string")) &&
    Array.isArray(s.rounds)
  );
}
