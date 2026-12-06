// サーバー（Durable Object）と画面の両方で使う型。
// ここに置く物はブラウザにも配られるので、正解そのものは置かない（型だけ）。

export type Phase =
  | "lobby"
  | "rules"
  | "intro"
  | "playing"
  | "prompt"
  | "voting"
  | "result"
  | "reveal"
  | "ending";

/** anomaly = 異変あり、normal = 異変なし */
export type Choice = "anomaly" | "normal";

export type Role = "vote" | "screen" | "admin";

export interface Caption {
  /** 動画の先頭からの秒 */
  at: number;
  /** 表示する秒数 */
  dur: number;
  text: string;
}

export interface Attempt {
  file: string;
  isAnomaly: boolean;
  answer: string;
  captions?: Caption[];
}

export interface Stage {
  no: number;
  title: string;
  attempts: Attempt[];
}

export interface Timings {
  introSec: number;
  promptSec: number;
  votingSec: number;
  /** 締め切り時刻のあと、通信の遅れぶんだけ票を受け付ける猶予 */
  graceMs: number;
  /** これ未満の票数では判定しない */
  minVotes: number;
  /** /admin の終了見込みがこれを超えたら赤くする */
  targetMinutes: number;
  /** 1ラウンド目が終わるまでの、1ラウンドの見積もり秒数 */
  roundSecEstimate: number;
}

export interface StagesConfig {
  timings: Timings;
  showLiveBar: boolean;
  sound: { enabled: boolean; volume: number };
  /** 書いたときだけロビーに Wi‑Fi の案内を出す */
  wifi?: { ssid: string; password: string };
  stages: Stage[];
}

export interface Tally {
  anomaly: number;
  normal: number;
}

/**
 * correct      会場の答えが正解。次の場面へ
 * wrong        外れ。同じ場面を別の動画でやり直す
 * exhausted    最後の動画も外れ。次の場面へ
 * insufficient 票が足りず判定しない。再投票か手動判定を待つ
 */
export type OutcomeKind = "correct" | "wrong" | "exhausted" | "insufficient";

export interface Outcome {
  kind: OutcomeKind;
  /** 会場の答え。判定していないときは null */
  venue: Choice | null;
  anomaly: number;
  normal: number;
  /** 司会が ← ／ → で入力した判定か */
  manual: boolean;
}

export interface RoundRecord {
  roundId: string;
  /** intro に入ってから次へ進むまでの時間 */
  ms: number;
  kind: OutcomeKind | "skipped";
}

/** Durable Object に保存する進行の状態（1行） */
export interface GameState {
  /** 状態が変わるたびに1増える。操作の取り違え防止に使う */
  rev: number;
  phase: Phase;
  /** stages の添字（0始まり） */
  stageIdx: number;
  /** attempts の添字（0始まり） */
  attemptIdx: number;
  /** 再投票した回数（表示用） */
  revote: number;
  /**
   * 投票機会の通番。intro に入るたびと再投票のたびに1増え、リセットでも戻さない。
   * ラウンドIDはこれだけで決める（同じ場面に戻っても前の票と混ざらないように）
   */
  roundSeq: number;
  /** intro・prompt は自動で進む時刻、voting は締め切り時刻。ほかは null */
  deadline: number | null;
  /** 時間の計測を始めた時刻 */
  startedAt: number | null;
  /** ending に入った時刻 */
  endedAt: number | null;
  /** いまのラウンドの intro に入った時刻 */
  roundStartedAt: number | null;
  outcome: Outcome | null;
  rounds: RoundRecord[];
  /**
   * /screen が手動モードで進行している間 true（仕様書 19章）。
   * この間サーバーは進行を止める：期限で進まず、票を受け付けず、手動モードの切り替えとリセット以外の操作を受け付けない
   */
  manualMode: boolean;
}

export type Command =
  | { op: "startClock" }
  | { op: "next" }
  | { op: "close" }
  | { op: "revote" }
  | { op: "skip" }
  | { op: "manual"; choice: Choice }
  | { op: "reset" }
  | { op: "jump"; stageNo: number; attemptNo: number }
  | { op: "manualMode"; on: boolean };

export type GameEvent =
  | { type: "command"; command: Command }
  | { type: "videoEnded"; roundId: string }
  | { type: "timer" };

/** 端末に送る状態。役割によって入る項目が違う */
export interface RoomView {
  rev: number;
  phase: Phase;
  totalStages: number;
  stageNo: number;
  stageTitle: string;
  /** 1始まり */
  attemptNo: number;
  /** やり直しのラウンドか */
  isRetry: boolean;
  /** このラウンドで再投票した回数（0なら再投票していない） */
  revote: number;
  roundId: string;
  deadline: number | null;
  serverNow: number;
  /** result と reveal のときだけ */
  outcome: Outcome | null;
  /**
   * result と reveal で、判定が出ているときだけ。
   * 答えの文字（text）は reveal になってから入れる（舞台の実演より先に見せない）
   */
  answer: { isAnomaly: boolean; text: string | null } | null;
  /** 判定のあとに進む場面番号。最後の場面を抜けるときは null */
  nextStageNo: number | null;
  /** /screen が手動モードで進行中か（全員に送る）。true の間、サーバーの進行は止まっている */
  manualMode: boolean;
  /** vote のみ：このラウンドの自分の票 */
  myVote?: Choice | null;
  /** screen・admin のみ：再生する動画ファイル名 */
  file?: string;
  /** screen・admin のみ */
  startedAt?: number | null;
  endedAt?: number | null;
  roundStartedAt?: number | null;
  rounds?: RoundRecord[];
}
