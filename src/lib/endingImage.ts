// 終了画面の背景画像（仕様書 4章 ending）。src/assets/ending.png（.jpg・.webp も可）を置いたときだけ使う。
// 置いていなければ null で、終了画面はタイトル画像を出す。
// public/ に置かないのは、無いときに SPA の index.html が 200 で返って「画像があるように」見えてしまうため。
// ビルド時に有無が決まり、名前にハッシュの付いた /assets/ のファイルになる（Service Worker も保存しやすい）。
const found = import.meta.glob<string>("../assets/ending.{png,jpg,webp}", {
  eager: true,
  query: "?url",
  import: "default",
});

export const endingImageUrl: string | null = Object.values(found)[0] ?? null;
