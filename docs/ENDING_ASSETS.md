# 終了画面の画像

2026-12-07に、組み込みの `image_gen` ツールで生成した。実在の人物や既存ゲームの素材は使わず、アプリが文字・表示板・QRを重ねるための背景として使用する。

| 用途 | ファイル | サイズ | 容量 |
| --- | --- | --- | --- |
| スクリーン | `src/assets/ending.png` | 1920×1080 | 1,293,924バイト |
| スマホ | `src/assets/ending-mobile.png` | 720×405 | 243,399バイト |

黄色（#FFF200前後）と黒い太枠に、写真調の架空の受付・待合室を合わせた背景。上端中央、右上、下側中央は表示を重ねる余白とし、画像には文字・人物・ロゴを含めない。「受診完了！」「お大事に。」はアプリ側で描画する。

見た目の参考は `media/shots/stage6/review-00-lobby.png`、`ending-noimg.png`、`intro-big.png`。既存の写真の切り抜き・黄色・太い黒い札にそろえ、イラスト調、リボン、紙吹雪、追加の完了チェックマークは使わない。

選択した生成結果をffmpegでリサイズし、PNGとして書き出した。スマホ版は同じ画像の軽量版で、縦横のレイアウトとトリミングはCSSで行う。生成元は残し、プロジェクトが参照する最終画像は上記の場所に保存している。

## 生成プロンプト

上記3枚の画面キャプチャを見た目の参考として渡した。

```text
Use case: photorealistic-natural. Create a NEW textless ending-screen BACKGROUND for the same Japanese hospital event app shown in the three reference screenshots. These screenshots are STYLE REFERENCES, not content to reproduce. Match the existing visual language: intense bright yellow #FFF200, bold near-black graphic shapes, restrained geometry, PHOTOGRAPHIC CUTOUTS like the photo inset in the title, adult and punchy rather than cute. DO NOT reproduce any words, digits, logo, UI progress board, QR code or person from the references. Deliver a 16:9 landscape PNG background, target 1920x1080. The canvas should be mostly clean vivid yellow. In the middle band only, y=25%-57%, place one cohesive PHOTOREALISTIC photographic cutout of a modern Japanese outpatient hospital reception / waiting room: real-looking white and grey reception counter, neutral upholstered waiting chairs, glass partitions, subtle green plants, realistic materials and daylight. Use a clear near-black graphic silhouette or thick rounded frame to integrate the photographic cutout into the yellow, as bold as the existing app. No people. The photograph should feel like a real interior photograph, not an illustration, not a 3D cartoon, not hand-drawn. Keep the composition visually confident and simple, not a collection of cute small objects. Composition must preserve these absolutely EMPTY yellow areas for overlays: top center x=22%-76%, y=0%-23%; top right x=80%-100%, y=0%-25%; and the entire lower central rectangle x=15%-85%, y=60%-100%. All photographic subjects and black framing must end above y=58%. Keep the background flat, saturated, almost identical to the reference yellow; no pastel colors, no painterly texture, no gradients, no confetti, no ribbons, no balloons, no decorative cartoon outlines. There must be absolutely NO TEXT or writing anywhere, including on hospital signs or monitors. No real faces, no existing game logos/characters, no watermark. The app will add its existing heavy Japanese typography and black/white message plaques on top; do not draw these plaques into the image.
```

## 余白調整のプロンプト

生成した写真調の画像を編集対象として渡し、下側の余白を広げた。

```text
Preserve this exact photorealistic hospital photograph, intense yellow background and heavy black rounded frame style. Make only one layout change: make the photographic panorama a MUCH NARROWER HORIZONTAL STRIP vertically, with the entire frame contained between y=27% and y=53% of the canvas, x=5%-95%. Crop the photograph within this shorter panoramic frame naturally rather than stretching furniture. The frame including its bottom black stroke must END BEFORE y=55%. The WHOLE lower 40% from y=60% down to the bottom must be totally empty vivid yellow, because large message plaques go there. Also keep the upper center and upper right completely empty yellow. Same 16:9 landscape composition, target1920x1080 PNG. Do not introduce any illustration, drawn objects, people, writing, digits, logos, QR codes or decorative confetti. Maintain photographic realism and the same yellow / near-black visual language of the reference.
```
