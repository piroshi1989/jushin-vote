# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

忘年会（2026-12-20、観客約100人）の余興「1484受診」用の投票アプリ。スクリーンに外来の動画を映し、観客がスマホで「異変あり／異変なし」を投票する。

**仕様の正は `docs/SPEC.md`**（章番号で参照される）。動作を変えたら SPEC も直し、23章の変更履歴に1行足す。`docs/REVIEW_HANDOFF.md` は過去のレビューで、採用・不採用の判断は SPEC 側に反映済み。作業の順番は SPEC 9章。

## コマンド

```bash
npm run dev                 # Vite + Cloudflare Vite プラグイン。Worker・Durable Object もローカル（workerd）で動く
npm test                    # vitest run（unit と worker の2プロジェクト）
npx vitest run --project unit                         # 純粋なロジックだけ（1秒未満）
npx vitest run --project worker                       # Durable Object の結合テスト（本物の Alarm を待つので約30秒）
npx vitest run tests/unit/game.test.ts -t "3回連続"   # 1ファイル・1テスト
npm run typecheck           # wrangler types → vue-tsc（src）→ tsc（worker）
npm run build
npm run dummy-videos        # stages.json の全動画のダミーを media/videos/ に ffmpeg で作る
npm run videos -- probe     # 本番の素材（media/raw/）を調べる。続けて convert（media/cuts.csv のとおりに変換）、check（そろっているか）。SPEC 10章
npm run drive -- http://localhost:5173 next           # 司会操作をCLIから送る（next/close/revote/skip/reset/state、jump '{"stageNo":2,"attemptNo":1}'、votes N 比率）
npm run smoke:vote          # dev サーバー起動中に、ヘッドレス Chromium のスマホ2台で /vote を通しで確認
npm run smoke:screen        # dev サーバー起動中に、1920×1080 のヘッドレス Chromium で /screen を通しで確認（media/videos のダミー動画が要る）
npm run smoke:manual        # 同じく /screen のキーボード操作と手動モード（回線を切った状態も含む）
npm run smoke:admin         # 同じく /admin（スマホの画面幅）
npm run smoke:offline       # 同じく、回線を切って /screen を再読み込みし、手動モードの続きから開けるか（Service Worker）
npm run loadtest -- http://localhost:5173 150   # 観客150台を WebSocket でつなぎ、3秒に集中させた投票を2ラウンド（SPEC 11章）。最後にリセットする
```

- `scripts/drive.mjs` と `smoke-*.mjs` は `.dev.vars` の `ADMIN_KEY` を読む。鍵の値は表示・出力しない。
- `smoke-vote.mjs` は Playwright のキャッシュの Chromium（`~/.cache/ms-playwright/chromium-1254/...`）を使う。別の場所なら `CHROME_PATH` で指定。スクリーンショットは `SHOTS`（既定 `media/shots`）。
- worker テストの鍵は `vitest.config.ts` の `miniflare.bindings` で固定値を入れている。
- `worker-configuration.d.ts` は `wrangler types` の生成物（git 対象外）。`wrangler.jsonc` を変えたら作り直す。
- この環境では Claude in Chrome 拡張のスクリーンショットが localhost のページでタイムアウトした。画面確認は playwright-core（ヘッドレス）で行う。

## 構成の要点

```
shared/   サーバーと画面の両方で使う。判定・状態遷移・配信用の状態・通信の型
worker/   入り口の Worker と Durable Object（部屋は "main" の1つだけ）
src/      Vue 3 の画面。パスで切り替え（ルーターなし）：/vote、/screen、/admin
```

**状態遷移は `shared/game.ts` の純粋関数 `reduce(state, event, cfg, now, tally)` に集約**している。変化がなければ `null`、変われば `rev` を1増やした新しい状態を返す。Durable Object も、今後作る `/screen` の手動モード（サーバーなしで進行）も、同じ関数を使う前提。進行のルール（再投票できる状態、3本目の外れで次へ、など）を変えるときはここを直し、`tests/unit/game.test.ts` に足す。

**ラウンドID は `roundSeq` の通番（`r12` など）**。intro に入るたびと再投票のたびに増え、リセットでも戻さない。場面・挑戦回数からは作らない（同じ場面へ戻ったときに前の票と混ざるため）。画面側は文字列の形に頼らず、サーバーから届いた `roundId` をそのまま送り返す。

**観客に何を送るかは `shared/view.ts` の `buildView` だけで決める。** 答えを漏らさないための要所：
- 正解（`answer.isAnomaly`）は result／reveal だけ、答えの文字（`answer.text`）は reveal だけ。
- 動画ファイル名は screen／admin にだけ送る。ファイル名（`s1_normal.mp4` など）から答えが分かるので、スクリーンに映る UI にも出さない（SPEC 6・19章）。
- `stages.json` は正解を含むので、`worker/config.ts` 経由で Worker にだけ組み込む。`src/` から import しない。起動時に `shared/validate.ts` で形式を検査し、誤りがあれば Worker が起動しない。

**Durable Object（`worker/room.ts`）**
- 進行の状態は同期 KV（`ctx.storage.kv` の `"state"`）に1件、票は SQLite の `votes(round_id, device_id)` を主キーにした表。集計はメモリに持ち、起動時と ラウンド変更時に数え直す。
- intro→playing、prompt→voting、voting→result の期限は Alarm（1件だけ。`nextAlarmAt` が次の期限を返す）。`setTimeout` は集計（200ms）と接続数（1秒）の間引きにだけ使う。
- WebSocket は Hibernation API。役割と端末IDは、Worker が検査したうえで `X-Room-Role`／`X-Room-Device` ヘッダーで渡し、タグと `serializeAttachment` に入れる。`ping`→`pong` は `setWebSocketAutoResponse` で自動応答。
- 司会の操作（`command`）は、端末が最後に受け取った `rev` が現在と一致したときだけ受け付ける（`/admin` と `/screen` の同時操作で二重に進まないように）。
- いまのラウンド以外の票は `wrongRound` で弾く。同じラウンドの再送には記録済みの票で `voteAck` を返す。
- 集計（`tally`）と接続数（`presence`）は screen／admin にだけ送る。

**入り口の Worker（`worker/index.ts`）**：`/ws` と `/api/*` だけを処理する（`wrangler.jsonc` の `run_worker_first`）。それ以外は静的ファイルで、`not_found_handling: "single-page-application"` により `index.html` が返り、`src/App.vue` がパスで画面を選ぶ。screen／admin と `/api/stages` は `?key=` を `ADMIN_KEY` と比べる。

**`/screen`（`src/pages/ScreenPage.vue`）**：16:9 の枠を取り、大きさは枠の幅（`cqw`）で決める。動画は選んだフォルダの File から object URL で再生し、`<video>` は場面が変わっても同じ要素を使って、prompt・voting では最終フレームを暗転して残す。どのラウンドの動画を読み込んだか（`loadedRound`）で、同じ state が届き直しても頭から再生し直さないようにしている。スクリーンに映る文字に動画ファイル名を出さない（欠けた動画のファイル名は折りたたみの「詳細」の中だけ）。キーボード操作（T・Space・Enter・R・N・←／→・M・H・Q、BGM の B・↑／↓）は、`shared/ops.ts` の `allowedOps` で効く状態か確かめてから `command` を送る（/admin のボタンも同じ関数で有効・無効を決める。`reduce` と食い違わないことを `tests/unit/ops.test.ts` で確かめている）。手動モードは `src/lib/manualGame.ts` が `reduce` を票数0で回し、localStorage（`jushin.manualState`、`stages.json` は `jushin.stagesCache`）に保存する。手動の間はサーバーの state で表示を上書きしない。手動中かどうかは `manualMode` コマンドでサーバーに伝え（`syncManualFlag`）、サーバーは手動中なら Alarm・`videoEnded`・票・リセット以外の操作を止める。

**画面側の共通部品（`src/lib/`）**：`connection.ts` は再接続（0.5→1→2→4→5秒、±30％）、30秒ごとの ping、画面復帰・回線復帰での確認（3秒以上隠れていたらつなぎ直し、それ以外は3秒待ちの ping）。最初の `state` が届くまでは「つながった」としない。単体テストは偽の WebSocket で `tests/unit/connection.test.ts`。`adminKey.ts` は /screen・/admin の鍵を URL から sessionStorage へ移してアドレスバーから消す。`wakeLock.ts` は画面の消灯止め。`screenLogic.ts` は /screen の表示用の純粋関数（バーの％、動画がそろっているか、結果の見出し、字幕）。`voteMachine.ts` は投票の状態（送信中→受付確認で投票済み、2秒で再送、ラウンドが変わったら破棄）を純粋関数で持つ。`serverClock.ts` はサーバー時刻とのずれを補正してカウントダウンする。`soundCues.ts` は効果音（SPEC 17章）を鳴らすかを決める純粋関数（前に見た状態との差だけで鳴らす。最初に見えた状態・届き直し・手動との切り替えでは鳴らさない。`tests/unit/soundCues.test.ts`）、`sound.ts` は Web Audio で音を合成して鳴らす（音声ファイルは使わない。最初のクリック・キー操作で AudioContext を作る）。`bgm.ts` は BGM（動画フォルダの `bgm.mp3` など。ロビーから進んだら流し、動画の再生中だけ小さくし、リセットで止める。いつ流すかは純粋関数で `tests/unit/bgm.test.ts`）。

## 守ること

- **リポジトリは GitHub の公開リポジトリ。** 本番の答えは git 対象外の `stages.prod.json` に書く（観客の職員が見られるので、本番が終わるまでコミットしない）。あれば `vite.config.ts` が Worker の `stages.json` をそちらに差し替え、`scripts/stagesFile.mjs` を通して確認スクリプトも読む（SPEC 7章）。`stages.json` の答えは「（仮）」のダミーのまま。テストはダミーで動く。
- **動画は git にもネットにも上げない**（職員の顔が映る）。動画は `media/` 配下だけに置く（`.gitignore` 済み）。`public/` は誰でも見られるので、置くのは `title.png`、`rules.png`、`robots.txt`、`_headers`、`sw.js` だけ。終了画面の画像は `src/assets/ending.png` とスマホ用の `ending-mobile.webp`（置いたときだけビルドに入る。`src/lib/endingImage.ts`）。画像に文字が入っているので、アプリは文字を重ねない。`sw.js` は /screen だけが登録し（`src/lib/offline.ts`）、`/api` と鍵の付いたURLはキャッシュしない。
- `npm run build` は `.dev.vars` を `dist/` にコピーする（Vite プラグインの動作）。`dist/` は git 対象外。
- 公開先は `workers.dev`（Workers Free プラン）。デプロイは指示があったときだけ行う。本番当日はデプロイしない（SPEC 20章）。
- ffmpeg を `while read` ループで回すときは `-nostdin` を付ける（付けないと一覧を読み込んでしまう）。
- 動画の変換は WSL のホーム以下で行う（`/mnt/c` は遅い）。手順は SPEC 10章。
