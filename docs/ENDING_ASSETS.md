# 終了画面の画像

2026-12-07に、組み込みの `image_gen` ツールで `public/title.png` を編集して作成した。主催者が指定した基準は、タイトルの「巨大な1484＋8の中の人物写真」。元の架空の人物写真と1484の構成を引き継ぎ、終了画面用の余白を確保する。

| 用途 | ファイル | サイズ | 容量 |
| --- | --- | --- | --- |
| スクリーン | `src/assets/ending.png` | 1920×1080 | 1,057,210バイト |
| スマホ | `src/assets/ending-mobile.png` | 720×405 | 201,058バイト |

1484と人物写真の組み合わせを中央に置き、元の「受診」と小さな案内文を取り除く。上端中央・右上・下側中央は表示板・QR・終了メッセージのために空ける。画像に含める文字は元の1484のみとし、「受診完了！」「お大事に。」はアプリ側で表示する。人物は元タイトルの架空の人物で、実在の職員や既存ゲームの素材は使わない。

スマホでも1484と人物が途中で切れないようにし、周囲に新しい枠を追加しない。黒と白の終了メッセージは既存の札の見た目を使う。

選択した生成結果をffmpegで1920×1080のPNGに書き出し、同じ画像から720×405の軽量版を作成した。元の生成結果は残し、アプリが参照する最終ファイルは上記の場所に保存している。

## 参照画像と生成プロンプト

編集対象として `public/title.png` を渡した。

```text
Edit the provided existing custom title artwork to create a matching ENDING background, keeping its identity precisely. This is the same '1484' hospital event, not a new visual style. Preserve the exact giant bold black 1484 digit shapes, including the same photographic woman and hospital waiting room clipped inside the 8, with the same photographic style, face, outfit, pose and crop. Preserve the vivid yellow background. Remove only the Japanese word 受診 and the small Japanese tagline at the bottom, replacing that lower area with the existing yellow. Then uniformly SCALE DOWN and reposition the entire original 1484-plus-photo group as one unit so it is horizontally centered, approximately 56% of total canvas width, and occupies the vertical middle region around y=23%-58%. Do not redesign or stretch the digits. Leave the top central 20%, the upper-right corner, and the entire lower 40% empty yellow for the app's progress board, QR and ending message. Keep the woman inside the 8 exactly; do not add a separate photograph, photo banner, rounded frame, extra person, hospital illustration, objects, balloons, confetti or decorations. No added captions or writing. The ONLY typography baked into this background should be the original custom 1484 logo; the app will add all Japanese ending text. Output a horizontal16:9 PNG, final target1920x1080. The goal is a faithful adaptation of the supplied existing title image, recognizable as exactly the same event branding.
```
