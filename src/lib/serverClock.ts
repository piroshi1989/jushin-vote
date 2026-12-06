// サーバーの時計との差を覚えて、カウントダウンを端末の時計のずれに左右されないようにする（仕様書 14章）。

import { onScopeDispose, ref } from "vue";

export function useServerClock(tickMs = 200) {
  /** サーバー時刻 − 端末時刻 */
  let offset = 0;
  /** いまの接続で受け取った見本の数 */
  let samples = 0;
  const now = ref(Date.now());
  const timer = setInterval(() => (now.value = Date.now() + offset), tickMs);
  onScopeDispose(() => clearInterval(timer));

  return {
    now,
    /**
     * state を受け取った直後に呼ぶ。同じ接続の中では最も大きい差を使う。
     * 通信の遅れや、画面停止中に溜まって後から届いた古いメッセージは差を小さく見せるので、
     * 最大を取ればそれらを捨てられる
     */
    sync(serverNow: number) {
      const sample = serverNow - Date.now();
      offset = samples === 0 ? sample : Math.max(offset, sample);
      samples += 1;
      now.value = Date.now() + offset;
    },
    /** 接続し直したとき（端末の時計が変わっていてもよいように測り直す） */
    resetSamples() {
      samples = 0;
    },
    serverNow: () => Date.now() + offset,
  };
}

/** 締め切りまでの残り秒（切り上げ、0未満にしない） */
export function secondsLeft(deadline: number | null, now: number): number {
  if (deadline === null) return 0;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}
