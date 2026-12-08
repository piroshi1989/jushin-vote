// /screen を回線なしでも開けるようにする（仕様書 19章）。public/sw.js を登録する。
// 呼ぶのは /screen だけ。観客のスマホ（/vote）には Service Worker を入れない
// （古い画面が残る心配を、混んだ Wi‑Fi のスマホに持ち込まないため）。
// 一度オンラインで /screen を開けば、それ以降は回線がなくても開ける。

import { endingImageUrl } from "./endingImage";

export function registerOfflineCache(): void {
  // Service Worker は https か localhost でしか使えない（WSL2 の IP を http で開いたときなど）
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  const sw = navigator.serviceWorker;
  // 効く範囲は /screen だけ。同じ端末で開いた /vote・/admin は Service Worker を通さない
  sw.register("/sw.js", { scope: "/screen" })
    .then(() => sw.ready)
    .then((reg) => {
      // 最初の読み込みは Service Worker を通っていないので、読み込んだファイルの一覧を渡して保存させる。
      // ?key= の付いた URL は渡さない（sw.js 側でも弾く）
      const loaded = performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .filter((u) => u.startsWith(location.origin) && !u.includes("/api/") && !u.includes("key="));
      // ロビーで一度開いただけでも、回線なしで rules へ進めるようにする。
      // 未表示の画像は Resource Timing にまだ載らないので、先に保存する。
      const urls = [...new Set([
        new URL("/title.png", location.origin).href,
        new URL("/rules.png", location.origin).href,
        // 終了画面の背景（置いたときだけ）。ending まで一度も映さずに回線が切れても出せるように
        ...(endingImageUrl ? [new URL(endingImageUrl, location.origin).href] : []),
        ...loaded,
      ])];
      reg.active?.postMessage({ type: "cache-urls", urls });
    })
    .catch(() => {
      // 登録できなくても画面はそのまま使える（回線なしで開けないだけ）
    });
}
