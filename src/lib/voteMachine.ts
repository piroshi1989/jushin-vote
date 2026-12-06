// /vote の投票の状態（仕様書 5章・15章）。純粋な関数だけにして単体テストする。
//
// 送信中（pending）→ サーバーの受付確認（voteAck）で投票済み（confirmed）。
// 2秒以内に確認が来なければ同じ内容を送り直す。ラウンドが変わったら前のラウンドの物はすべて捨てる。

import type { ServerMessage } from "../../shared/protocol";
import type { Choice, RoomView } from "../../shared/types";

export const RESEND_MS = 2000;

export interface VoteState {
  /** いま見ているラウンド */
  roundId: string | null;
  /** 送ったが受付確認がまだの票 */
  pending: { choice: Choice; sentAt: number } | null;
  /** サーバーが記録した票 */
  confirmed: Choice | null;
  /** 締め切りまでに記録されなかった（送信中のまま締め切られた・時間外だった） */
  missed: boolean;
}

export const initialVoteState: VoteState = { roundId: null, pending: null, confirmed: null, missed: false };

/** サーバーから状態が届いたとき */
export function onView(s: VoteState, view: RoomView): VoteState {
  let next: VoteState = s;
  if (view.roundId !== s.roundId) {
    next = { roundId: view.roundId, pending: null, confirmed: null, missed: false };
  }
  // サーバーが記録している票が正しい（再接続・再読み込みで戻ってきた場合も）
  if (view.myVote) {
    next = { ...next, confirmed: view.myVote, pending: null, missed: false };
  } else if (view.phase !== "voting" && next.pending) {
    // 送信中のまま投票時間が終わった
    next = { ...next, pending: null, missed: true };
  }
  return next;
}

export function canVote(s: VoteState, view: RoomView | null): boolean {
  return view?.phase === "voting" && view.roundId === s.roundId && !s.confirmed && !s.pending;
}

/** ボタンを押したとき。送るメッセージと次の状態を返す。押せない状態なら null */
export function choose(
  s: VoteState,
  view: RoomView | null,
  choice: Choice,
  now: number,
): { state: VoteState; send: { t: "vote"; roundId: string; choice: Choice } } | null {
  if (!view || !canVote(s, view)) return null;
  return {
    state: { ...s, pending: { choice, sentAt: now } },
    send: { t: "vote", roundId: view.roundId, choice },
  };
}

/** 受付確認・拒否が届いたとき。前のラウンドの物は無視する */
export function onReply(s: VoteState, msg: ServerMessage): VoteState {
  if (msg.t === "voteAck") {
    if (msg.roundId !== s.roundId) return s;
    return { ...s, confirmed: msg.choice, pending: null, missed: false };
  }
  if (msg.t === "voteRejected") {
    if (msg.roundId !== s.roundId || !s.pending) return s;
    return { ...s, pending: null, missed: true };
  }
  return s;
}

/** 送り直しが必要なら、送るメッセージと次の状態を返す */
export function resendIfDue(
  s: VoteState,
  now: number,
): { state: VoteState; send: { t: "vote"; roundId: string; choice: Choice } } | null {
  if (!s.pending || !s.roundId || now - s.pending.sentAt < RESEND_MS) return null;
  return {
    state: { ...s, pending: { ...s.pending, sentAt: now } },
    send: { t: "vote", roundId: s.roundId, choice: s.pending.choice },
  };
}
