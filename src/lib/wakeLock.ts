// 画面の消灯を止める（仕様書 15章、Screen Wake Lock）。対応していない端末では何もしない。
import { onBeforeUnmount, onMounted } from "vue";

/** onMounted で取り、visibilitychange で取り直し、onBeforeUnmount で解放する。返す関数はボタン操作のときなどに呼んで取り直す */
export function useWakeLock(): () => Promise<void> {
  let wakeLock: WakeLockSentinel | null = null;
  /** 取りに行っている最中（同時に呼ばれて2つ取らないように） */
  let requesting = false;

  async function keepAwake() {
    if (document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
    if (requesting || (wakeLock && !wakeLock.released)) return;
    requesting = true;
    try {
      const lock = await navigator.wakeLock.request("screen");
      wakeLock = lock;
      // 省電力などで解除されたら、次に画面が前面に来たとき・ボタンを押したときに取り直す
      lock.addEventListener("release", () => {
        if (wakeLock === lock) wakeLock = null;
      });
    } catch {
      // 省電力モードや、ユーザー操作の前などで拒否されることがある
    } finally {
      requesting = false;
    }
  }

  onMounted(() => {
    void keepAwake();
    document.addEventListener("visibilitychange", keepAwake);
  });
  onBeforeUnmount(() => {
    document.removeEventListener("visibilitychange", keepAwake);
    void wakeLock?.release();
  });

  return keepAwake;
}
