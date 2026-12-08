// 終了画面の画像（仕様書 4章 ending）。src/assets/ending.png（.jpg・.webp も可）を置いたときだけ使う。
// 画像には終了の文字が入っているので、アプリは文字を重ねない。置いていなければ null で、終了画面はタイトル画像と文字を出す。
// public/ に置かないのは、無いときに SPA の index.html が 200 で返って「画像があるように」見えてしまうため。
// ビルド時に有無が決まり、名前にハッシュの付いた /assets/ のファイルになる（Service Worker も保存しやすい）。
const found = import.meta.glob<string>("../assets/ending.{png,jpg,webp}", {
  eager: true,
  query: "?url",
  import: "default",
});

export const endingImageUrl: string | null = Object.values(found)[0] ?? null;

// 観客100台が終了時に大きな画像を取りに行かないよう、スマホでは720px幅の軽量版（WebP、約34KB）を使う。
const mobile = import.meta.glob<string>("../assets/ending-mobile.{webp,png,jpg}", {
  eager: true,
  query: "?url",
  import: "default",
});

export const endingMobileImageUrl: string | null = Object.values(mobile)[0] ?? endingImageUrl;
