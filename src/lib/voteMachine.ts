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
  // スクリーンが手動モード（挙手）になったら、送信中の票は送り直さずに捨てる。
  // 送り直すと「投票時間外」で弾かれ、オンラインに戻っても押せなくなるため
  if (view.manualMode && !view.myVote && next.pending) {
    return { ...next, pending: null };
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

/**
 * いま押せるか。now はサーバー時刻に補正した時刻。
 * 締め切りを過ぎた（回線が切れて画面が voting のまま止まっている場合も含む）・時間外で弾かれたあとは押せない。
 */
export function canVote(s: VoteState, view: RoomView | null, now: number): boolean {
  if (view?.phase !== "voting" || view.roundId !== s.roundId) return false;
  // スクリーンが手動モード（挙手）のあいだは、スマホの票を使わない（19章）
  if (view.manualMode) return false;
  if (s.confirmed || s.pending || s.missed) return false;
  return view.deadline === null || now <= view.deadline;
}

/**
 * ボタンを押したとき。送るメッセージと次の状態を返す。押せない状態なら null。
 * now はサーバー時刻に補正した時刻（締め切りの判定に使う）。sentAt には端末の時刻を入れる
 */
export function choose(
  s: VoteState,
  view: RoomView | null,
  choice: Choice,
  now: number,
  localNow: number = now,
): { state: VoteState; send: { t: "vote"; roundId: string; choice: Choice } } | null {
  if (!view || !canVote(s, view, now)) return null;
  return {
    state: { ...s, pending: { choice, sentAt: localNow } },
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

/** 送り直しが必要なら、送るメッセージと次の状態を返す。force は再接続直後など、待たずに送るとき */
export function resendIfDue(
  s: VoteState,
  now: number,
  force = false,
): { state: VoteState; send: { t: "vote"; roundId: string; choice: Choice } } | null {
  if (!s.pending || !s.roundId) return null;
  if (!force && now - s.pending.sentAt < RESEND_MS) return null;
  return {
    state: { ...s, pending: { ...s.pending, sentAt: now } },
    send: { t: "vote", roundId: s.roundId, choice: s.pending.choice },
  };
}
