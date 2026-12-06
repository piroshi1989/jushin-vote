// サーバーの時計との差を覚えて、カウントダウンを端末の時計のずれに左右されないようにする（仕様書 14章）。

import { onScopeDispose, ref } from "vue";

export function useServerClock(tickMs = 200) {
  /** サーバー時刻 − 端末時刻 */
  let offset = 0;
  const now = ref(Date.now());
  const timer = setInterval(() => (now.value = Date.now() + offset), tickMs);
  onScopeDispose(() => clearInterval(timer));

  return {
    now,
    /** state を受け取った直後に呼ぶ */
    sync(serverNow: number) {
      offset = serverNow - Date.now();
      now.value = Date.now() + offset;
    },
    serverNow: () => Date.now() + offset,
  };
}

/** 締め切りまでの残り秒（切り上げ、0未満にしない） */
export function secondsLeft(deadline: number | null, now: number): number {
  if (deadline === null) return 0;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}
