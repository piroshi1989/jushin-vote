import { describe, expect, it } from "vitest";
import type { Outcome, RoomView, StagesConfig } from "../../shared/types";
import {
  ATTEMPT_MARKS,
  CHOICE_LABEL,
  activeCaptions,
  anomalyPercent,
  attemptFor,
  checkFiles,
  judgementLines,
  playbackErrorText,
  resultHeadline,
  roundedPercents,
} from "../../src/lib/screenLogic";

function view(over: Partial<RoomView> = {}): RoomView {
  return {
    rev: 1,
    phase: "result",
    totalStages: 7,
    stageNo: 3,
    stageTitle: "受付",
    attemptNo: 1,
    isRetry: false,
    revote: 0,
    roundId: "r1",
    deadline: null,
    serverNow: 5_000,
    outcome: null,
    answer: null,
    nextStageNo: 4,
    manualMode: false,
    ...over,
  };
}

function outcome(over: Partial<Outcome> = {}): Outcome {
  return { kind: "correct", venue: "anomaly", anomaly: 60, normal: 40, manual: false, ...over };
}

const cfg: StagesConfig = {
  timings: {
    introSec: 3,
    promptSec: 3,
    votingSec: 10,
    graceMs: 500,
    minVotes: 3,
    targetMinutes: 20,
    roundSecEstimate: 60,
  },
  showLiveBar: true,
  sound: { enabled: false, volume: 0.5 },
  stages: [
    {
      no: 1,
      title: "受付",
      attempts: [
        { file: "a1.mp4", isAnomaly: false, answer: "（仮）" },
        { file: "a2.mp4", isAnomaly: true, answer: "（仮）" },
      ],
    },
    {
      no: 2,
      title: "診察",
      attempts: [
        { file: "b1.mp4", isAnomaly: true, answer: "（仮）" },
        { file: "b2.mp4", isAnomaly: false, answer: "（仮）" },
        { file: "b3.mp4", isAnomaly: true, answer: "（仮）" },
      ],
    },
  ],
};

describe("割合", () => {
  it("0票なら境目は中央、表示は0％／0％", () => {
    expect(anomalyPercent(0, 0)).toBe(50);
    expect(roundedPercents(0, 0)).toEqual({ anomaly: 0, normal: 0 });
  });

  it("ちょうど半々", () => {
    expect(anomalyPercent(5, 5)).toBe(50);
    expect(roundedPercents(5, 5)).toEqual({ anomaly: 50, normal: 50 });
  });

  it("片側だけ", () => {
    expect(anomalyPercent(4, 0)).toBe(100);
    expect(anomalyPercent(0, 4)).toBe(0);
    expect(roundedPercents(0, 4)).toEqual({ anomaly: 0, normal: 100 });
  });

  it("丸めても合計は100（1対2 → 33／67、2対1 → 67／33）", () => {
    expect(anomalyPercent(1, 2)).toBeCloseTo(33.333, 2);
    expect(roundedPercents(1, 2)).toEqual({ anomaly: 33, normal: 67 });
    expect(roundedPercents(2, 1)).toEqual({ anomaly: 67, normal: 33 });
    for (let a = 0; a <= 7; a++) {
      for (let n = 0; n <= 7; n++) {
        if (a + n === 0) continue;
        const r = roundedPercents(a, n);
        expect(r.anomaly + r.normal).toBe(100);
      }
    }
  });
});

describe("動画ファイルの確認", () => {
  it("全部そろっている", () => {
    const names = new Set(["a1.mp4", "a2.mp4", "b1.mp4", "b2.mp4", "b3.mp4", "関係ない.txt"]);
    const r = checkFiles(cfg, names);
    expect(r.ok).toBe(true);
    expect(r.found).toBe(5);
    expect(r.total).toBe(5);
    expect(r.stages.map((s) => s.ok)).toEqual([true, true]);
    expect(r.stages[1]!.marks.map((m) => m.label)).toEqual(["①", "②", "③"]);
  });

  it("足りないファイルに印が付く", () => {
    const r = checkFiles(cfg, new Set(["a1.mp4", "a2.mp4", "b1.mp4", "b3.mp4"]));
    expect(r.ok).toBe(false);
    expect(r.found).toBe(4);
    expect(r.total).toBe(5);
    expect(r.stages[0]).toEqual({
      stageNo: 1,
      ok: true,
      marks: [
        { label: "①", file: "a1.mp4", ok: true },
        { label: "②", file: "a2.mp4", ok: true },
      ],
    });
    expect(r.stages[1]!.ok).toBe(false);
    expect(r.stages[1]!.marks.find((m) => !m.ok)).toEqual({ label: "②", file: "b2.mp4", ok: false });
  });

  it("空のフォルダ", () => {
    const r = checkFiles(cfg, new Set());
    expect(r.ok).toBe(false);
    expect(r.found).toBe(0);
  });
});

describe("attemptFor", () => {
  it("場面番号と挑戦回数から引く", () => {
    expect(attemptFor(cfg, 2, 3)?.file).toBe("b3.mp4");
    expect(attemptFor(cfg, 1, 1)?.file).toBe("a1.mp4");
  });
  it("範囲外は null", () => {
    expect(attemptFor(cfg, 1, 3)).toBeNull();
    expect(attemptFor(cfg, 1, 0)).toBeNull();
    expect(attemptFor(cfg, 3, 1)).toBeNull();
    expect(attemptFor(cfg, 0, 1)).toBeNull();
  });
});

describe("字幕", () => {
  const caps = [
    { at: 1, dur: 2, text: "A" },
    { at: 2.5, dur: 1, text: "B" },
  ];
  it("始まりは含み、終わりは含まない", () => {
    expect(activeCaptions(caps, 0.99)).toEqual([]);
    expect(activeCaptions(caps, 1).map((c) => c.text)).toEqual(["A"]);
    expect(activeCaptions(caps, 2.7).map((c) => c.text)).toEqual(["A", "B"]);
    expect(activeCaptions(caps, 3).map((c) => c.text)).toEqual(["B"]);
    expect(activeCaptions(caps, 3.5)).toEqual([]);
  });
  it("字幕がなければ空", () => {
    expect(activeCaptions(undefined, 1)).toEqual([]);
  });
});

describe("文言", () => {
  it("再生できないとき", () => {
    expect(playbackErrorText(3, 2)).toBe("3番の2本目が再生できません");
  });
  it("定数", () => {
    expect(ATTEMPT_MARKS).toEqual(["①", "②", "③"]);
    expect(CHOICE_LABEL).toEqual({ anomaly: "異変あり", normal: "異変なし" });
  });
});

describe("結果の見出し", () => {
  it("result / reveal 以外、または outcome がなければ null", () => {
    expect(resultHeadline(view({ phase: "voting", outcome: outcome() }))).toBeNull();
    expect(resultHeadline(view({ outcome: null }))).toBeNull();
  });

  it("票数不足", () => {
    const v = view({ outcome: outcome({ kind: "insufficient", venue: null, anomaly: 1, normal: 1 }) });
    expect(resultHeadline(v)).toEqual({ head: "投票が足りません", sub: "（2票）", tone: "neutral" });
  });

  it("正解", () => {
    expect(resultHeadline(view({ outcome: outcome() }))).toEqual({ head: "正解！", sub: "4番へ", tone: "good" });
  });

  it("最後の場面で正解", () => {
    const v = view({ phase: "reveal", outcome: outcome(), nextStageNo: null });
    expect(resultHeadline(v)).toEqual({ head: "正解！", sub: "全ステージクリア", tone: "good" });
  });

  it("外れ", () => {
    const v = view({ outcome: outcome({ kind: "wrong" }), nextStageNo: 3 });
    expect(resultHeadline(v)).toEqual({ head: "3番に戻された…", sub: "別の動画でもう一度", tone: "bad" });
  });

  it("3本目も外れ", () => {
    expect(resultHeadline(view({ outcome: outcome({ kind: "exhausted" }) }))).toEqual({
      head: "時間切れ！",
      sub: "4番へ",
      tone: "bad",
    });
    expect(resultHeadline(view({ outcome: outcome({ kind: "exhausted" }), nextStageNo: null }))?.sub).toBe(
      "全ステージクリア",
    );
  });
});

describe("会場の答えと正解", () => {
  it("outcome がない・票数不足なら null", () => {
    expect(judgementLines(view())).toBeNull();
    expect(judgementLines(view({ outcome: outcome({ kind: "insufficient", venue: null }) }))).toBeNull();
  });

  it("投票で決まったときは、その側の割合を出す", () => {
    const v = view({ outcome: outcome({ venue: "normal", anomaly: 1, normal: 2 }) });
    expect(judgementLines(v)).toEqual({ venue: "会場の答え：異変なし（67％）", truth: "" });
  });

  it("result では正解の有無だけ", () => {
    const v = view({ outcome: outcome(), answer: { isAnomaly: true, text: null } });
    expect(judgementLines(v)).toEqual({ venue: "会場の答え：異変あり（60％）", truth: "正解は「異変あり」" });
  });

  it("手動判定は挙手と出す", () => {
    const v = view({
      phase: "reveal",
      outcome: outcome({ kind: "wrong", venue: "anomaly", anomaly: 0, normal: 0, manual: true }),
      answer: { isAnomaly: false, text: "（仮）" },
    });
    expect(judgementLines(v)).toEqual({ venue: "会場の答え：異変あり（挙手）", truth: "正解は「異変なし」" });
  });
});
