import { describe, expect, it } from "vitest";
import {
  acceptsVote,
  estimateEnd,
  initialState,
  nextAlarmAt,
  reduce,
  roundIdOf,
  venueAnswer,
} from "../../shared/game";
import type { Command, GameState, StagesConfig, Tally } from "../../shared/types";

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
        { file: "s1_b.mp4", isAnomaly: true, answer: "B" },
      ],
    },
    {
      no: 2,
      title: "診察",
      attempts: [{ file: "s2_normal.mp4", isAnomaly: false, answer: "N2" }],
    },
  ],
};

const none: Tally = { anomaly: 0, normal: 0 };

function step(s: GameState, command: Command, now = 1000, tally: Tally = none): GameState {
  const next = reduce(s, { type: "command", command }, cfg, now, tally);
  if (!next) throw new Error(`効かない操作: ${command.op} in ${s.phase}`);
  return next;
}

/** intro → playing → prompt → voting まで進める */
function toVoting(s: GameState, now = 1000): GameState {
  let x = reduce(s, { type: "timer" }, cfg, now + 2000, none)!; // intro → playing
  expect(x.phase).toBe("playing");
  x = reduce(x, { type: "videoEnded", roundId: roundIdOf(x) }, cfg, now + 30_000, none)!;
  expect(x.phase).toBe("prompt");
  x = reduce(x, { type: "timer" }, cfg, now + 32_000, none)!;
  expect(x.phase).toBe("voting");
  return x;
}

function closeWith(s: GameState, tally: Tally): GameState {
  return reduce(s, { type: "timer" }, cfg, s.deadline! + cfg.timings.graceMs, tally)!;
}

describe("venueAnswer（判定ルール）", () => {
  it("異変率ちょうど50％は「異変あり」", () => {
    expect(venueAnswer({ anomaly: 5, normal: 5 }, 5)).toBe("anomaly");
  });
  it("50％未満は「異変なし」", () => {
    expect(venueAnswer({ anomaly: 4, normal: 5 }, 5)).toBe("normal");
  });
  it("50％を超えれば「異変あり」", () => {
    expect(venueAnswer({ anomaly: 6, normal: 4 }, 5)).toBe("anomaly");
  });
  it("0票は判定しない（minVotes が0でも）", () => {
    expect(venueAnswer({ anomaly: 0, normal: 0 }, 5)).toBeNull();
    expect(venueAnswer({ anomaly: 0, normal: 0 }, 0)).toBeNull();
  });
  it("5票未満は判定しない、5票ちょうどは判定する", () => {
    expect(venueAnswer({ anomaly: 4, normal: 0 }, 5)).toBeNull();
    expect(venueAnswer({ anomaly: 0, normal: 5 }, 5)).toBe("normal");
  });
});

describe("状態遷移", () => {
  it("lobby → rules → intro。rules に進むと計測が始まる", () => {
    let s = initialState();
    s = step(s, { op: "next" }, 500);
    expect(s.phase).toBe("rules");
    expect(s.startedAt).toBe(500);
    s = step(s, { op: "next" }, 1000);
    expect(s.phase).toBe("intro");
    expect(s.deadline).toBe(3000);
    expect(roundIdOf(s)).toBe("r1");
  });

  it("計測開始を先に押していれば、その時刻を使う", () => {
    let s = step(initialState(), { op: "startClock" }, 100);
    expect(s.phase).toBe("lobby");
    s = step(s, { op: "next" }, 500);
    expect(s.startedAt).toBe(100);
  });

  it("intro は期限前のタイマーでは進まない", () => {
    const s = step(step(initialState(), { op: "next" }), { op: "next" }, 1000);
    expect(reduce(s, { type: "timer" }, cfg, 2999, none)).toBeNull();
  });

  it("違うラウンドの videoEnded は無視し、2通目も無視する", () => {
    let s = step(step(initialState(), { op: "next" }), { op: "next" }, 1000);
    s = reduce(s, { type: "timer" }, cfg, 3000, none)!;
    expect(reduce(s, { type: "videoEnded", roundId: "r999" }, cfg, 4000, none)).toBeNull();
    const after = reduce(s, { type: "videoEnded", roundId: roundIdOf(s) }, cfg, 4000, none)!;
    expect(after.phase).toBe("prompt");
    expect(reduce(after, { type: "videoEnded", roundId: roundIdOf(s) }, cfg, 4001, none)).toBeNull();
  });

  it("正解なら reveal のあと次の場面の intro へ", () => {
    let s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    s = closeWith(s, { anomaly: 8, normal: 2 });
    expect(s.phase).toBe("result");
    expect(s.outcome?.kind).toBe("correct");
    s = step(s, { op: "next" });
    expect(s.phase).toBe("reveal");
    s = step(s, { op: "next" }, 90_000);
    expect(s.phase).toBe("intro");
    expect(s.stageIdx).toBe(1);
    expect(s.attemptIdx).toBe(0);
    expect(s.rounds).toHaveLength(1);
    expect(s.rounds[0]?.kind).toBe("correct");
  });

  it("外れたら同じ場面の次の動画でやり直す", () => {
    let s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    s = closeWith(s, { anomaly: 1, normal: 9 });
    expect(s.outcome?.kind).toBe("wrong");
    s = step(step(s, { op: "next" }), { op: "next" });
    expect(s.phase).toBe("intro");
    expect(s.stageIdx).toBe(0);
    expect(s.attemptIdx).toBe(1);
    expect(roundIdOf(s)).toBe("r2");
  });

  it("3回連続で外したら自動で次の場面へ", () => {
    let s = step(step(initialState(), { op: "next" }), { op: "next" }, 1000);
    // 1本目（異変あり）を「異変なし」で外す
    s = closeWith(toVoting(s), { anomaly: 0, normal: 9 });
    expect(s.outcome?.kind).toBe("wrong");
    s = step(step(s, { op: "next" }), { op: "next" });
    // 2本目（異変なし）を「異変あり」で外す
    s = closeWith(toVoting(s), { anomaly: 9, normal: 0 });
    expect(s.outcome?.kind).toBe("wrong");
    s = step(step(s, { op: "next" }), { op: "next" });
    expect(s.attemptIdx).toBe(2);
    // 3本目（異変あり）を「異変なし」で外す
    s = closeWith(toVoting(s), { anomaly: 0, normal: 9 });
    expect(s.outcome?.kind).toBe("exhausted");
    s = step(step(s, { op: "next" }), { op: "next" });
    expect(s.phase).toBe("intro");
    expect(s.stageIdx).toBe(1);
    expect(s.attemptIdx).toBe(0);
  });

  it("動画が1本だけの場面は、1回外したらやり直しなしで先へ進む", () => {
    let s = step(initialState(), { op: "jump", stageNo: 2, attemptNo: 1 }, 1000);
    // 異変なしを「異変あり」で外す
    s = closeWith(toVoting(s), { anomaly: 9, normal: 0 });
    expect(s.outcome?.kind).toBe("exhausted");
    s = step(step(s, { op: "next" }), { op: "next" });
    expect(s.phase).toBe("ending");
  });

  it("最後の場面を抜けたら ending", () => {
    let s = step(initialState(), { op: "jump", stageNo: 2, attemptNo: 1 }, 1000);
    s = closeWith(toVoting(s), { anomaly: 0, normal: 9 });
    expect(s.outcome?.kind).toBe("correct");
    s = step(step(s, { op: "next" }), { op: "next" }, 50_000);
    expect(s.phase).toBe("ending");
    expect(s.endedAt).toBe(50_000);
  });

  it("5票未満は判定しない。次へでは進めず、再投票で prompt に戻る", () => {
    let s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    s = closeWith(s, { anomaly: 3, normal: 0 });
    expect(s.outcome?.kind).toBe("insufficient");
    expect(reduce(s, { type: "command", command: { op: "next" } }, cfg, 1, none)).toBeNull();
    const before = roundIdOf(s);
    s = step(s, { op: "revote" });
    expect(s.phase).toBe("prompt");
    expect(s.revote).toBe(1);
    expect(roundIdOf(s)).not.toBe(before);
  });

  it("0票でも判定せず、手動判定なら進められる", () => {
    let s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    s = closeWith(s, none);
    expect(s.outcome?.kind).toBe("insufficient");
    s = step(s, { op: "manual", choice: "anomaly" });
    expect(s.outcome).toMatchObject({ kind: "correct", manual: true, venue: "anomaly" });
  });

  it("締め切り操作は voting のときだけ効く", () => {
    let s = step(step(initialState(), { op: "next" }), { op: "next" }, 1000);
    expect(reduce(s, { type: "command", command: { op: "close" } }, cfg, 1, none)).toBeNull();
    s = toVoting(s);
    s = step(s, { op: "close" }, 40_000, { anomaly: 5, normal: 0 });
    expect(s.phase).toBe("result");
    expect(s.outcome?.kind).toBe("correct");
  });

  it("スキップは lobby・rules・ending では効かず、それ以外では次の場面へ", () => {
    const lobby = initialState();
    expect(reduce(lobby, { type: "command", command: { op: "skip" } }, cfg, 1, none)).toBeNull();
    const rules = step(lobby, { op: "next" });
    expect(reduce(rules, { type: "command", command: { op: "skip" } }, cfg, 1, none)).toBeNull();
    let s = step(rules, { op: "next" }, 1000);
    s = step(s, { op: "skip" }, 5000);
    expect(s.stageIdx).toBe(1);
    expect(s.rounds[0]).toMatchObject({ kind: "skipped", ms: 4000 });
    s = step(s, { op: "skip" }, 6000);
    expect(s.phase).toBe("ending");
  });

  it("どの操作でも rev が1つ増える。リセットでも rev は戻らない", () => {
    let s = step(initialState(), { op: "next" });
    expect(s.rev).toBe(1);
    s = step(s, { op: "next" });
    expect(s.rev).toBe(2);
    s = step(s, { op: "reset" });
    expect(s.phase).toBe("lobby");
    expect(s.rev).toBe(3);
  });

  it("jump は存在しない場面・動画を拒む", () => {
    const s = initialState();
    expect(reduce(s, { type: "command", command: { op: "jump", stageNo: 9, attemptNo: 1 } }, cfg, 1, none)).toBeNull();
    expect(reduce(s, { type: "command", command: { op: "jump", stageNo: 2, attemptNo: 2 } }, cfg, 1, none)).toBeNull();
  });
});

describe("ラウンドID（レビュー A1）", () => {
  it("同じ場面・同じ動画へ jump で戻っても、新しいラウンドIDになる", () => {
    let s = step(initialState(), { op: "jump", stageNo: 1, attemptNo: 1 });
    const first = roundIdOf(s);
    s = step(s, { op: "jump", stageNo: 1, attemptNo: 1 });
    expect(roundIdOf(s)).not.toBe(first);
  });

  it("リセットしてもラウンドIDは巻き戻らない（古い票が新しいゲームに混ざらない）", () => {
    let s = step(step(initialState(), { op: "next" }), { op: "next" });
    const before = roundIdOf(s);
    s = step(s, { op: "reset" });
    s = step(step(s, { op: "next" }), { op: "next" });
    expect(roundIdOf(s)).not.toBe(before);
  });

  it("intro から voting までは同じラウンドID（通信の再送は同じ票として扱う）", () => {
    const s = step(step(initialState(), { op: "next" }), { op: "next" }, 1000);
    expect(roundIdOf(toVoting(s))).toBe(roundIdOf(s));
  });
  it("判定が出たあとのスキップは、その判定として記録する（やり直し回数に入る）", () => {
    let s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    s = closeWith(s, { anomaly: 0, normal: 9 });
    expect(s.outcome?.kind).toBe("wrong");
    s = step(step(s, { op: "next" }), { op: "skip" }, 60_000);
    expect(s.rounds.at(-1)?.kind).toBe("wrong");
    expect(estimateEnd(s, { timings: cfg.timings, stageCount: 7 }, 60_000)?.retries).toBe(1);
  });

  it("リセットするとラウンドIDが1つ進む（リセット前の票の記憶が lobby に残らない）", () => {
    const s = step(step(initialState(), { op: "next" }), { op: "next" });
    expect(roundIdOf(step(s, { op: "reset" }))).not.toBe(roundIdOf(s));
  });
});

describe("再投票の制限（レビュー A2）", () => {
  const judged = (tally: Tally) =>
    closeWith(toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000)), tally);

  it("投票中は再投票できる", () => {
    const s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    expect(step(s, { op: "revote" }).phase).toBe("prompt");
  });

  it("票数不足の result では再投票できる", () => {
    expect(step(judged({ anomaly: 1, normal: 0 }), { op: "revote" }).phase).toBe("prompt");
  });

  it("判定が出た result（正解・外れ・3本目の外れ）と reveal では再投票できない", () => {
    const correct = judged({ anomaly: 9, normal: 0 });
    const wrong = judged({ anomaly: 0, normal: 9 });
    expect(correct.outcome?.kind).toBe("correct");
    expect(wrong.outcome?.kind).toBe("wrong");
    let exhausted = step(initialState(), { op: "jump", stageNo: 1, attemptNo: 3 }, 1000);
    exhausted = closeWith(toVoting(exhausted), { anomaly: 0, normal: 9 });
    expect(exhausted.outcome?.kind).toBe("exhausted");
    for (const s of [correct, wrong, exhausted, step(correct, { op: "next" })]) {
      expect(reduce(s, { type: "command", command: { op: "revote" } }, cfg, 1, none)).toBeNull();
    }
  });
});

describe("投票の受付", () => {
  it("voting 以外の状態では受け付けない", () => {
    const s = step(step(initialState(), { op: "next" }), { op: "next" }, 1000);
    expect(acceptsVote(s, cfg, roundIdOf(s), 1000)).toBe("closed");
  });
  it("締め切り後も猶予の間は受け付け、猶予を過ぎたら弾く", () => {
    const s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    expect(acceptsVote(s, cfg, roundIdOf(s), s.deadline!)).toBe("ok");
    expect(acceptsVote(s, cfg, roundIdOf(s), s.deadline! + 500)).toBe("ok");
    expect(acceptsVote(s, cfg, roundIdOf(s), s.deadline! + 501)).toBe("closed");
  });
  it("ラウンドIDが違えば弾く", () => {
    const s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    expect(acceptsVote(s, cfg, "r999", s.deadline!)).toBe("wrongRound");
  });
  it("voting の Alarm は締め切り＋猶予の時刻", () => {
    const s = toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));
    expect(nextAlarmAt(s, cfg)).toBe(s.deadline! + 500);
  });
});

describe("手動モード（/screen が手動で進行している間、サーバーは止まる）", () => {
  const voting = () => toVoting(step(step(initialState(), { op: "next" }), { op: "next" }, 1000));

  it("最初は false。切り替えはどの状態でも効き、ほかは何も変えない（期限も残す）", () => {
    expect(initialState().manualMode).toBe(false);
    const s = voting();
    const on = step(s, { op: "manualMode", on: true }, 5000);
    expect(on).toEqual({ ...s, manualMode: true, rev: s.rev + 1 });
    // 同じ値への切り替えは変化なし
    expect(reduce(on, { type: "command", command: { op: "manualMode", on: true } }, cfg, 5000, none)).toBeNull();
    expect(reduce(s, { type: "command", command: { op: "manualMode", on: false } }, cfg, 5000, none)).toBeNull();
    const off = step(on, { op: "manualMode", on: false }, 6000);
    expect(off).toEqual({ ...s, rev: s.rev + 2 });
    // lobby でも切り替えられる
    expect(step(initialState(), { op: "manualMode", on: true }).manualMode).toBe(true);
  });

  it("手動の間は、リセット以外の操作・動画の終了・期限で進まない", () => {
    const s = step(voting(), { op: "manualMode", on: true });
    const ops: Command[] = [
      { op: "startClock" },
      { op: "next" },
      { op: "close" },
      { op: "revote" },
      { op: "skip" },
      { op: "manual", choice: "anomaly" },
      { op: "jump", stageNo: 2, attemptNo: 1 },
    ];
    for (const command of ops) {
      expect(reduce(s, { type: "command", command }, cfg, 1000, { anomaly: 9, normal: 1 })).toBeNull();
    }
    expect(nextAlarmAt(s, cfg)).toBeNull();
    expect(reduce(s, { type: "timer" }, cfg, s.deadline! + 60_000, { anomaly: 9, normal: 1 })).toBeNull();

    // playing で動画の終了が届いても進まない
    let p = reduce(step(step(initialState(), { op: "next" }), { op: "next" }, 1000), { type: "timer" }, cfg, 3000, none)!;
    expect(p.phase).toBe("playing");
    p = step(p, { op: "manualMode", on: true });
    expect(reduce(p, { type: "videoEnded", roundId: roundIdOf(p) }, cfg, 4000, none)).toBeNull();
  });

  it("手動の間は票を受け付けない", () => {
    const s = voting();
    expect(acceptsVote(s, cfg, roundIdOf(s), s.deadline!)).toBe("ok");
    const on = step(s, { op: "manualMode", on: true });
    expect(acceptsVote(on, cfg, roundIdOf(on), on.deadline!)).toBe("closed");
  });

  it("リセットは効くが、手動モードは保ったまま", () => {
    const s = step(voting(), { op: "manualMode", on: true });
    const r = step(s, { op: "reset" });
    expect(r.phase).toBe("lobby");
    expect(r.manualMode).toBe(true);
    expect(r.roundSeq).toBe(s.roundSeq + 1);
    expect(r.rev).toBe(s.rev + 1);
  });

  it("戻したとき、過ぎていた期限は次の timer ですぐ進む", () => {
    const s = voting();
    const on = step(s, { op: "manualMode", on: true }, 2000);
    const late = s.deadline! + 60_000;
    const off = step(on, { op: "manualMode", on: false }, late);
    expect(nextAlarmAt(off, cfg)).toBe(s.deadline! + 500);
    const result = reduce(off, { type: "timer" }, cfg, late, none)!;
    expect(result.phase).toBe("result");
  });
});

describe("終了見込み", () => {
  const meta = { timings: cfg.timings, stageCount: 7 };
  it("計測前は null", () => {
    expect(estimateEnd(initialState(), meta, 0)).toBeNull();
  });
  it("1ラウンド目が終わるまでは roundSecEstimate を使う", () => {
    const s = { ...initialState(), phase: "rules" as const, startedAt: 0 };
    const e = estimateEnd(s, meta, 120_000)!;
    expect(e.elapsedMs).toBe(120_000);
    expect(e.projectedMs).toBe(120_000 + 7 * 75_000);
    expect(e.overTarget).toBe(false);
  });
  it("実測の平均で見込み、14分を超えたら赤", () => {
    const s: GameState = {
      ...initialState(),
      phase: "intro",
      stageIdx: 1,
      startedAt: 0,
      roundStartedAt: 300_000,
      rounds: [{ roundId: "r1", ms: 150_000, kind: "correct" }],
    };
    const e = estimateEnd(s, meta, 300_000)!;
    // 経過5分 + 残り5場面×150秒 + いまの場面150秒 = 5分 + 15分
    expect(e.projectedMs).toBe(300_000 + 6 * 150_000);
    expect(e.overTarget).toBe(true);
  });

  // レビュー A3
  const lastStage = (kind: "wrong" | "exhausted", phase: "result" | "reveal"): GameState => ({
    ...initialState(),
    phase,
    stageIdx: 6,
    startedAt: 0,
    roundStartedAt: 600_000,
    outcome: { kind, venue: "normal", anomaly: 0, normal: 9, manual: false },
    rounds: [{ roundId: "r1", ms: 60_000, kind: "wrong" }],
  });

  it("最後の場面で外れが確定したら、やり直し1ラウンドぶんを残りに含める", () => {
    // いまのラウンドは平均（60秒）を超えて90秒。外れなので次の挑戦の60秒は必ず残る
    const e = estimateEnd(lastStage("wrong", "reveal"), meta, 690_000)!;
    expect(e.projectedMs).toBe(690_000 + 60_000);
    expect(e.remainingStages).toBe(0);
    expect(e.retries).toBe(1);
  });

  it("3本目の外れ（exhausted）では、存在しない次の挑戦を足さない", () => {
    const e = estimateEnd(lastStage("exhausted", "result"), meta, 690_000)!;
    expect(e.projectedMs).toBe(690_000);
  });

  it("ending では残り0で、経過時間は終了時刻で止まる", () => {
    const s: GameState = { ...initialState(), phase: "ending", startedAt: 0, endedAt: 700_000 };
    const e = estimateEnd(s, meta, 900_000)!;
    expect(e.elapsedMs).toBe(700_000);
    expect(e.projectedMs).toBe(700_000);
    expect(e.remainingStages).toBe(0);
  });
});
