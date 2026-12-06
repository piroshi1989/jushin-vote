import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, reduce, roundIdOf } from "../../shared/game";
import type { GameState, StagesConfig } from "../../shared/types";
import { buildView } from "../../shared/view";
import {
  clearManualState,
  loadManualState,
  loadStagesCache,
  ManualGame,
  MANUAL_STATE_KEY,
  saveStagesCache,
  STAGES_CACHE_KEY,
  stateFromView,
} from "../../src/lib/manualGame";

const cfg: StagesConfig = {
  timings: {
    introSec: 2,
    promptSec: 3,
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

/** メモリ上の Storage */
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

/** 何をしても例外を投げる Storage（保存が禁止された環境） */
const throwing: Storage = {
  get length(): number {
    throw new Error("denied");
  },
  clear() {
    throw new Error("denied");
  },
  getItem() {
    throw new Error("denied");
  },
  key() {
    throw new Error("denied");
  },
  removeItem() {
    throw new Error("denied");
  },
  setItem() {
    throw new Error("denied");
  },
};

const T0 = 1_000_000;
let storage: MemoryStorage;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  storage = new MemoryStorage();
});

afterEach(() => {
  vi.useRealTimers();
});

/** rules まで進めたゲーム */
function startGame(onChange = vi.fn()) {
  const game = new ManualGame(cfg, { ...initialState(), phase: "rules", startedAt: T0 }, { onChange, storage });
  return { game, onChange };
}

/** intro → playing → 動画終了 → prompt → voting まで進める */
function toVoting(game: ManualGame) {
  vi.advanceTimersByTime(2000);
  expect(game.state.phase).toBe("playing");
  expect(game.videoEnded(game.view().roundId)).toBe(true);
  vi.advanceTimersByTime(3000);
  expect(game.state.phase).toBe("voting");
}

describe("stateFromView", () => {
  it("view がなければ最初の状態", () => {
    expect(stateFromView(null, cfg)).toEqual(initialState());
  });

  it("サーバーの状態（screen 向け）から同じ表示になる状態を作る", () => {
    const base: GameState = {
      ...initialState(),
      rev: 42,
      roundSeq: 17,
      startedAt: T0 - 60_000,
      roundStartedAt: T0 - 5000,
      rounds: [{ roundId: "r16", ms: 70_000, kind: "wrong" }],
    };
    const cases: GameState[] = [
      { ...base, phase: "intro", deadline: T0 + 2000 },
      { ...base, phase: "voting", attemptIdx: 1, revote: 1, deadline: T0 + 10_000 },
      {
        ...base,
        phase: "result",
        attemptIdx: 1,
        outcome: { kind: "correct", venue: "normal", anomaly: 1, normal: 9, manual: false },
      },
      {
        ...base,
        phase: "reveal",
        stageIdx: 1,
        outcome: { kind: "exhausted", venue: "anomaly", anomaly: 9, normal: 1, manual: true },
      },
      { ...base, phase: "ending", stageIdx: 1, roundStartedAt: null, endedAt: T0 },
    ];
    for (const server of cases) {
      const restored = stateFromView(buildView(server, cfg, "screen", T0), cfg);
      // ラウンドIDの通番だけは手動側で0から数え直す
      expect(restored).toEqual({ ...server, roundSeq: 0 });
      const { roundId: _a, ...viewA } = buildView(restored, cfg, "screen", T0);
      const { roundId: _b, ...viewB } = buildView(server, cfg, "screen", T0);
      expect(viewA).toEqual(viewB);
    }
  });

  it("vote 向けの状態（時刻の項目なし）でも null / [] で埋める", () => {
    const server: GameState = { ...initialState(), phase: "playing", startedAt: T0, roundStartedAt: T0 };
    const restored = stateFromView(buildView(server, cfg, "vote", T0), cfg);
    expect(restored.startedAt).toBeNull();
    expect(restored.roundStartedAt).toBeNull();
    expect(restored.rounds).toEqual([]);
  });

  it("場面が cfg に見つからなければ最初の状態", () => {
    const view = buildView({ ...initialState(), phase: "playing" }, cfg, "screen", T0);
    expect(stateFromView({ ...view, stageNo: 99 }, cfg)).toEqual(initialState());
    expect(stateFromView({ ...view, attemptNo: 5 }, cfg)).toEqual(initialState());
  });

  it("サーバーが手動モードでも、手元の状態は manualMode: false（手元のエンジンが進行する）", () => {
    const server: GameState = { ...initialState(), phase: "voting", deadline: T0 + 10_000, manualMode: true };
    const restored = stateFromView(buildView(server, cfg, "screen", T0), cfg);
    expect(restored.manualMode).toBe(false);
    expect(restored.phase).toBe("voting");
  });

  it.each([-120_000, 120_000])("PC時計がサーバーから %i ms ずれていても、残り時間を引き継ぐ", (skew) => {
    const server: GameState = {
      ...initialState(),
      phase: "voting",
      deadline: T0 + 10_000,
      startedAt: T0 - 60_000,
      roundStartedAt: T0 - 5000,
      rounds: [{ roundId: "r1", ms: 70_000, kind: "wrong" }],
    };
    // state が届いてから3秒後に手動へ切り替える。受信時刻を「現在」として使わない。
    const received = buildView(server, cfg, "screen", T0);
    vi.setSystemTime(T0 + 3000 + skew);
    const restored = stateFromView(received, cfg, T0 + 3000, Date.now());
    const game = new ManualGame(cfg, restored, { onChange: vi.fn(), storage });
    expect(game.state.deadline! - Date.now()).toBe(7000);
    expect(Date.now() - game.state.startedAt!).toBe(63_000);
    expect(Date.now() - game.state.roundStartedAt!).toBe(8000);
    expect(game.state.endedAt).toBeNull();
    expect(game.state.rounds[0]?.ms).toBe(70_000);
    vi.advanceTimersByTime(7499);
    expect(game.state.phase).toBe("voting");
    vi.advanceTimersByTime(1);
    expect(game.state.phase).toBe("result");
    game.stop();
  });

  it("終了時刻もPC時計に移し、計測時間と null を維持する", () => {
    const server: GameState = { ...initialState(), phase: "ending", startedAt: T0 - 60_000, endedAt: T0 };
    const restored = stateFromView(buildView(server, cfg, "screen", T0), cfg, T0, T0 + 120_000);
    expect(restored.startedAt).toBe(T0 + 60_000);
    expect(restored.endedAt).toBe(T0 + 120_000);
    expect(restored.deadline).toBeNull();
    expect(restored.roundStartedAt).toBeNull();
  });
});

describe("manualMode の扱い", () => {
  it("manualMode が立った状態を渡されても、手元では落として進行する", () => {
    const game = new ManualGame(cfg, { ...initialState(), phase: "rules", manualMode: true }, {
      onChange: vi.fn(),
      storage: null,
    });
    expect(game.state.manualMode).toBe(false);
    expect(game.command({ op: "next" })).toBe(true);
    expect(game.state.phase).toBe("intro");
  });
});

describe("ManualGame の進行", () => {
  it("intro は introSec 後に自動で playing になる", () => {
    const { game, onChange } = startGame();
    expect(game.command({ op: "next" })).toBe(true);
    expect(game.state.phase).toBe("intro");
    vi.advanceTimersByTime(1999);
    expect(game.state.phase).toBe("intro");
    vi.advanceTimersByTime(1);
    expect(game.state.phase).toBe("playing");
    expect(onChange).toHaveBeenLastCalledWith(game.state);
  });

  it("動画の終わり → prompt → promptSec 後に voting", () => {
    const { game } = startGame();
    game.command({ op: "next" });
    vi.advanceTimersByTime(2000);
    expect(game.videoEnded("r999")).toBe(false); // 違うラウンド
    expect(game.videoEnded(game.view().roundId)).toBe(true);
    expect(game.state.phase).toBe("prompt");
    vi.advanceTimersByTime(3000);
    expect(game.state.phase).toBe("voting");
    expect(game.state.deadline).toBe(Date.now() + 15_000);
  });

  it("締め切り＋猶予で result になり、0票なので票数不足", () => {
    const { game } = startGame();
    game.command({ op: "next" });
    toVoting(game);
    vi.advanceTimersByTime(15_000 + 499);
    expect(game.state.phase).toBe("voting");
    vi.advanceTimersByTime(1);
    expect(game.state.phase).toBe("result");
    expect(game.state.outcome).toMatchObject({ kind: "insufficient", venue: null, anomaly: 0, normal: 0 });
    expect(game.command({ op: "next" })).toBe(false);
  });

  it("result から手動判定：1本目（異変あり）なら正解、2本目（異変なし）なら外れ尽くし", () => {
    const { game } = startGame();
    game.command({ op: "next" });
    toVoting(game);
    vi.advanceTimersByTime(15_500);
    expect(game.command({ op: "manual", choice: "anomaly" })).toBe(true);
    expect(game.state.outcome).toMatchObject({ kind: "correct", venue: "anomaly", manual: true });

    // 2本目（異変なし）に飛んで「異変あり」と判定すると、最後の動画なので exhausted
    game.command({ op: "jump", stageNo: 1, attemptNo: 2 });
    toVoting(game);
    vi.advanceTimersByTime(15_500);
    game.command({ op: "manual", choice: "anomaly" });
    expect(game.state.outcome).toMatchObject({ kind: "exhausted", manual: true });
  });

  it("1本目で外れると wrong、次へで同じ場面の2本目", () => {
    const { game } = startGame();
    game.command({ op: "next" });
    toVoting(game);
    game.command({ op: "close" });
    game.command({ op: "manual", choice: "normal" });
    expect(game.state.outcome?.kind).toBe("wrong");
    game.command({ op: "next" }); // reveal
    game.command({ op: "next" }); // intro（やり直し）
    expect(game.state).toMatchObject({ phase: "intro", stageIdx: 0, attemptIdx: 1 });
  });

  it("効かない操作は false で、onChange も呼ばない", () => {
    const { game, onChange } = startGame();
    expect(game.command({ op: "close" })).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("サーバーと同じ reduce の結果になる", () => {
    const { game } = startGame();
    const before = game.state;
    game.command({ op: "next" });
    expect(game.state).toEqual(
      reduce(before, { type: "command", command: { op: "next" } }, cfg, T0, { anomaly: 0, normal: 0 }),
    );
    expect(game.view().roundId).toBe(roundIdOf(game.state));
  });

  it("期限を過ぎた状態から作ると、すぐに進む", () => {
    const onChange = vi.fn();
    const game = new ManualGame(
      cfg,
      { ...initialState(), phase: "intro", startedAt: T0, roundStartedAt: T0, deadline: T0 - 1000 },
      { onChange, storage },
    );
    vi.advanceTimersByTime(0);
    expect(game.state.phase).toBe("playing");
  });

  it("stop() でタイマーが止まる", () => {
    const { game, onChange } = startGame();
    game.command({ op: "next" });
    onChange.mockClear();
    game.stop();
    vi.advanceTimersByTime(60_000);
    expect(game.state.phase).toBe("intro");
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("タイマーは常に1つだけ", () => {
    const { game } = startGame();
    game.command({ op: "next" });
    expect(vi.getTimerCount()).toBe(1);
    game.command({ op: "skip" }); // 2番の intro
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000); // playing（期限なし）
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("保存", () => {
  it("作った時点と変わるたびに保存し、loadManualState で読める", () => {
    const { game } = startGame();
    expect(loadManualState(storage)).toEqual(game.state);
    game.command({ op: "next" });
    expect(loadManualState(storage)).toEqual(game.state);
    vi.advanceTimersByTime(2000);
    expect(loadManualState(storage)?.phase).toBe("playing");
  });

  it("保存から再開したゲームも同じように進む", () => {
    const { game } = startGame();
    game.command({ op: "next" });
    game.stop();
    const restored = new ManualGame(cfg, loadManualState(storage)!, { onChange: vi.fn(), storage });
    vi.advanceTimersByTime(2000);
    expect(restored.state.phase).toBe("playing");
  });

  it("manualMode ができる前に保存した状態も読め、manualMode: false で返す", () => {
    const { manualMode: _m, ...old } = { ...initialState(), phase: "rules" as const };
    storage.setItem(MANUAL_STATE_KEY, JSON.stringify(old));
    expect(loadManualState(storage)).toEqual({ ...old, manualMode: false });
    storage.setItem(MANUAL_STATE_KEY, JSON.stringify({ ...old, manualMode: true }));
    expect(loadManualState(storage)?.manualMode).toBe(false);
  });

  it("clearManualState で消える", () => {
    startGame();
    clearManualState(storage);
    expect(loadManualState(storage)).toBeNull();
  });

  it("なければ・壊れていれば null", () => {
    expect(loadManualState(storage)).toBeNull();
    storage.setItem(MANUAL_STATE_KEY, "{not json");
    expect(loadManualState(storage)).toBeNull();
    storage.setItem(MANUAL_STATE_KEY, JSON.stringify({ phase: "voting" }));
    expect(loadManualState(storage)).toBeNull();
    storage.setItem(MANUAL_STATE_KEY, JSON.stringify({ ...initialState(), phase: "dancing" }));
    expect(loadManualState(storage)).toBeNull();
    storage.setItem(MANUAL_STATE_KEY, "null");
    expect(loadManualState(storage)).toBeNull();
  });

  it("例外を投げる Storage でも止まらない", () => {
    const onChange = vi.fn();
    const game = new ManualGame(cfg, { ...initialState(), phase: "rules" }, { onChange, storage: throwing });
    expect(game.command({ op: "next" })).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(game.state.phase).toBe("playing");
    expect(loadManualState(throwing)).toBeNull();
    expect(() => clearManualState(throwing)).not.toThrow();
    expect(() => saveStagesCache(cfg, throwing)).not.toThrow();
    expect(loadStagesCache(throwing)).toBeNull();
  });

  it("storage が null なら保存しないが進行する", () => {
    const game = new ManualGame(cfg, { ...initialState(), phase: "rules" }, { onChange: vi.fn(), storage: null });
    expect(game.command({ op: "next" })).toBe(true);
    expect(loadManualState(null)).toBeNull();
  });

  it("stages.json の保存と読み込み。形式が誤っていれば null", () => {
    expect(loadStagesCache(storage)).toBeNull();
    saveStagesCache(cfg, storage);
    expect(loadStagesCache(storage)).toEqual(cfg);
    storage.setItem(STAGES_CACHE_KEY, JSON.stringify({ ...cfg, stages: "x" }));
    expect(loadStagesCache(storage)).toBeNull();
    storage.setItem(STAGES_CACHE_KEY, "{broken");
    expect(loadStagesCache(storage)).toBeNull();
  });
});
