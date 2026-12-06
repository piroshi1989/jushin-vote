// WebSocket で送る JSON の形（仕様書 14章）。

import type { Choice, Command, RoomView } from "./types";

export type ServerMessage =
  | { t: "state"; view: RoomView }
  | { t: "tally"; roundId: string; anomaly: number; normal: number }
  | { t: "presence"; count: number }
  | { t: "voteAck"; roundId: string; choice: Choice }
  | { t: "voteRejected"; roundId: string; reason: "closed" | "wrongRound" }
  | { t: "full" };

export type ClientMessage =
  | { t: "vote"; roundId: string; choice: Choice }
  | { t: "videoEnded"; roundId: string }
  | { t: "command"; rev: number; command: Command };

/** 生存確認。サーバーは Durable Object を起こさずに自動で返す */
export const PING = "ping";
export const PONG = "pong";

/** サーバーはこれを超える受信を捨てる */
export const MAX_MESSAGE_BYTES = 1024;
/** 同時に受け付ける接続数 */
export const MAX_CONNECTIONS = 300;
/** 1接続から RATE_WINDOW_MS の間に RATE_MAX 通を超えて届いたら切る */
export const RATE_WINDOW_MS = 10_000;
export const RATE_MAX = 20;

export const TALLY_THROTTLE_MS = 200;
export const PRESENCE_THROTTLE_MS = 1000;

const CHOICES: readonly string[] = ["anomaly", "normal"];
const SIMPLE_OPS: readonly string[] = ["startClock", "next", "close", "revote", "skip", "reset"];

/** 受信した文字列を検査して ClientMessage にする。形が違えば null */
export function parseClientMessage(raw: string): ClientMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const m = data as Record<string, unknown>;

  if (m.t === "vote") {
    if (typeof m.roundId !== "string" || typeof m.choice !== "string") return null;
    if (!CHOICES.includes(m.choice)) return null;
    return { t: "vote", roundId: m.roundId, choice: m.choice as Choice };
  }
  if (m.t === "videoEnded") {
    if (typeof m.roundId !== "string") return null;
    return { t: "videoEnded", roundId: m.roundId };
  }
  if (m.t === "command") {
    if (typeof m.rev !== "number" || typeof m.command !== "object" || m.command === null) return null;
    const c = m.command as Record<string, unknown>;
    if (typeof c.op !== "string") return null;
    if (SIMPLE_OPS.includes(c.op)) {
      return { t: "command", rev: m.rev, command: { op: c.op } as Command };
    }
    if (c.op === "manual") {
      if (typeof c.choice !== "string" || !CHOICES.includes(c.choice)) return null;
      return { t: "command", rev: m.rev, command: { op: "manual", choice: c.choice as Choice } };
    }
    if (c.op === "jump") {
      if (typeof c.stageNo !== "number" || typeof c.attemptNo !== "number") return null;
      return { t: "command", rev: m.rev, command: { op: "jump", stageNo: c.stageNo, attemptNo: c.attemptNo } };
    }
    if (c.op === "manualMode") {
      if (typeof c.on !== "boolean") return null;
      return { t: "command", rev: m.rev, command: { op: "manualMode", on: c.on } };
    }
  }
  return null;
}
