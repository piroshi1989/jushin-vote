// /screen の通し確認。ヘッドレス Chromium（1920×1080）で開き、司会操作は drive.mjs で送る。
// 事前に npm run dev と npm run dummy-videos が必要。答えの文字と鍵は出力しない。
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { loadStages } from "./stagesFile.mjs";

const BASE = process.env.BASE ?? "http://localhost:5173";
const OUT = process.env.SHOTS ?? "media/shots"; // media/ は git に入らない
const DRIVE = new URL("./drive.mjs", import.meta.url).pathname;
const CWD = new URL("..", import.meta.url).pathname;
const VIDEOS = join(CWD, "media/videos");
const exe = process.env.CHROME_PATH ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome`;
const KEY = readFileSync(join(CWD, ".dev.vars"), "utf8").match(/^ADMIN_KEY=(.*)$/m)[1].trim();

const cfg = loadStages();
const ANSWER = cfg.stages[0].attempts[0].answer;
const FILES = cfg.stages.flatMap((s) => s.attempts.map((a) => a.file));

mkdirSync(OUT, { recursive: true });
const drive = (...args) => JSON.parse(execFileSync("node", [DRIVE, BASE, ...args], { cwd: CWD, encoding: "utf8" }).trim());
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "OK  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);

// 1本だけ欠けたフォルダ（読み込み失敗の表示の確認用）
// 動画は media/ の外に置かない（本物の動画に差し替えたあとに実行しても外へ出ないように）
mkdirSync(join(CWD, "media/tmp"), { recursive: true });
const partial = mkdtempSync(join(CWD, "media/tmp/screen-smoke-"));
for (const f of readdirSync(VIDEOS)) if (f !== FILES[0] && !/^bgm\./i.test(f)) cpSync(join(VIDEOS, f), join(partial, f));
// BGM（17章）の確認用：全部そろったフォルダの写しに、ダミーの bgm.m4a（2分のサイン波）を入れる
const full = mkdtempSync(join(CWD, "media/tmp/screen-smoke-full-"));
for (const f of readdirSync(VIDEOS)) if (!/^bgm\./i.test(f)) cpSync(join(VIDEOS, f), join(full, f));
execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=f=220:d=120", "-c:a", "aac", join(full, "bgm.m4a")]);
cpSync(join(full, "bgm.m4a"), join(partial, "bgm.m4a"));

const browser = await chromium.launch({ executablePath: exe, args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, locale: "ja-JP" });
// 効果音（17章）が鳴ったかを数える。Web Audio のオシレーターを作った数（1音＝1〜2個）
await ctx.addInitScript(() => {
  window.__osc = 0;
  const orig = AudioContext.prototype.createOscillator;
  AudioContext.prototype.createOscillator = function () {
    window.__osc += 1;
    return orig.call(this);
  };
  // BGM は DOM に入れない Audio なので、play() したときに捕まえる
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (this.tagName === "AUDIO") window.__bgm = this;
    return play.call(this);
  };
});
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
// 鍵違いの確認で出る 401 は想定どおりなので数えない
page.on("console", (m) => m.type() === "error" && !m.text().includes("401") && errors.push(`console: ${m.text()}`));
const text = () => page.locator("main").innerText();
const shot = (name) => page.screenshot({ path: `${OUT}/screen-${name}.png` });
/** スクリーンに映る文字に、動画ファイル名が出ていないか（折りたたみの中は除く） */
const leaksFileName = async () => {
  const t = await page.evaluate(() => {
    const main = document.querySelector("main").cloneNode(true);
    main.querySelectorAll("details").forEach((d) => d.remove());
    return main.innerText;
  });
  return FILES.some((f) => t.includes(f));
};
const osc = () => page.evaluate(() => window.__osc);
const bgmState = () =>
  page.evaluate(() => {
    const a = window.__bgm;
    return a ? { on: !a.paused, vol: Math.round(a.volume * 100) / 100, t: Math.round(a.currentTime * 10) / 10 } : null;
  });
const near = (x, y) => Math.abs(x - y) < 0.03;
const videoState = () =>
  page.evaluate(() => {
    const v = document.querySelector("video");
    return { t: v.currentTime, paused: v.paused, ended: v.ended, src: !!v.getAttribute("src") };
  });

drive("manualMode", '{"on":false}'); // 前の回が手動中のまま残っていても始められるように（リセットでは外れない）
drive("reset");
try {
  // 鍵なし・鍵違い
  await page.goto(`${BASE}/screen`);
  await page.waitForSelector("text=鍵が必要です");
  check("鍵なしは「鍵が必要です」だけ", (await text()).trim() === "鍵が必要です");
  await page.goto(`${BASE}/screen?key=wrong-key`);
  await page.waitForSelector("text=鍵が違います");
  check("鍵違いは「鍵が違います」", true);

  // 正しい鍵
  await page.goto(`${BASE}/screen?key=${encodeURIComponent(KEY)}`);
  await page.waitForSelector(".lobby-count");
  // 「毎回どちらかに投票」はスマホにだけ出す（スクリーンのロビーには出さない。SPEC 3章）
  check("スクリーンのロビーに「毎回どちらかに投票」を出さない", !(await text()).includes("毎回どちらかに投票"));
  check("アドレスバーから鍵が消える", !page.url().includes("key="), page.url().replace(KEY, "***"));
  await page.waitForSelector("text=オンライン");
  // ロビーにはQRを置かない。QRは「QRコード」ボタンで開く小窓だけで出す
  check("ロビーにQRを置かない", (await page.locator("svg path").count()) === 0);

  // 「QRコード」ボタンで大きなQRを出す。どのキーでも閉じるだけで、裏で進行は進まない
  await page.locator("button", { hasText: "QRコード" }).click();
  await page.waitForSelector(".qr-modal");
  await page.waitForTimeout(500); // 開くときの拡大の動きが終わってから測る
  check("「QRコード」で大きなQRを出す", (await page.locator(".qr-modal svg path").count()) === 1);
  check("小窓に /vote のURL", (await page.locator(".qr-modal").innerText()).includes("/vote"));
  // 本番の長い URL でも1行で、小窓が画面からはみ出さないこと（localhost は短いので差し替えて測る）
  const fit = await page.evaluate(() => {
    const url = document.querySelector(".qr-modal-url");
    const before = url.textContent;
    const shortHeight = url.getBoundingClientRect().height;
    url.textContent = "jushin-vote.sub-pharm.workers.dev/vote";
    // 短い URL（1行）と高さが同じなら1行
    const oneLine = Math.abs(url.getBoundingClientRect().height - shortHeight) < 2;
    const stage = document.querySelector(".qr-modal").getBoundingClientRect();
    const card = document.querySelector(".qr-modal-card").getBoundingClientRect();
    url.textContent = before;
    return { oneLine, inside: card.left >= stage.left && card.right <= stage.right };
  });
  check("長い URL でも1行で、小窓がはみ出さない", fit.oneLine && fit.inside, JSON.stringify(fit));
  const qrSize = await page.locator(".qr-modal-box").evaluate((e) => e.getBoundingClientRect().width);
  check("大きなQRは画面の高さの4分の3以上", qrSize >= 1080 * 0.75, `${Math.round(qrSize)}px`);
  const revBefore = drive("state").rev;
  await page.keyboard.press("Space");
  await page.waitForSelector(".qr-modal", { state: "detached", timeout: 2000 });
  await page.waitForTimeout(400);
  check("QRを開いている間の Space は閉じるだけ", drive("state").rev === revBefore);
  await page.keyboard.press("q");
  await page.waitForSelector(".qr-modal", { timeout: 2000 });
  await page.locator(".qr-modal").click();
  await page.waitForSelector(".qr-modal", { state: "detached", timeout: 2000 });
  check("Q で開き、クリックで閉じる", true);
  await shot("01-lobby");
  check("ロビーに音テスト（フォルダ未選択は効果音のみ）", (await page.locator("button", { hasText: "音テスト（効果音のみ）" }).count()) === 1);

  // 欠けたフォルダ → 一覧に✗、詳細にだけファイル名
  await page.locator("input[type=file]").setInputFiles(partial);
  await page.waitForSelector(".file-stage");
  check("欠けた動画を ✗ で示す", (await page.locator(".file-stage:not(.ok)").count()) === 1);
  check("一覧にファイル名を出さない", !(await leaksFileName()));
  check("BGM を見つけたことをロビーに出す", (await text()).includes("BGM ✓"));
  check("ロビーではまだ BGM を流さない", (await bgmState()) === null);
  await shot("02-files-partial");

  // 音テスト：効果音1つと動画の冒頭3秒（画面には出さない）
  const o0 = await osc();
  await page.click("button:has-text('音テスト')");
  await page.waitForSelector("text=音テスト中…", { timeout: 3000 });
  check("音テストで効果音が鳴る", (await osc()) > o0, `osc ${o0}→${await osc()}`);
  check("音テスト中に動画を画面に出さない", !(await page.locator("video").isVisible()) && !(await leaksFileName()));
  await page.waitForSelector("button:text-is('音テスト')", { timeout: 6000 });
  check("音テストは3秒ほどで終わる", true);

  // 1本目が欠けたまま再生 → 「1番の1本目が再生できません」
  drive("next"); // rules
  await page.waitForSelector("img[src='/rules.png']");
  await page.waitForTimeout(1000);
  const bRules = await bgmState();
  check("ロビーから進んだら BGM を頭から流す", bRules?.on && near(bRules.vol, 0.6) && bRules.t < 3, JSON.stringify(bRules));
  await shot("03-rules");
  check("rules でルール画像と隅のQR", (await page.locator(".corner-qr svg").count()) === 1);
  drive("next"); // intro
  await page.waitForSelector(".big-sign");
  await shot("04-intro");
  await page.waitForSelector("text=1番の1本目が再生できません", { timeout: 6000 });
  await shot("05-missing");
  check("欠けた動画は場面と順番で知らせる", !(await leaksFileName()));

  // エラー表示のボタンから選び直す → その場で頭から再生
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("text=フォルダを選び直す")]);
  await chooser.setFiles(full);
  await page.waitForFunction(() => document.querySelector("video").currentTime > 0.5, null, { timeout: 5000 });
  check("選び直すと再生が始まる", true);
  check("再生中にファイル名を出さない", !(await leaksFileName()));
  await page.waitForTimeout(1000);
  const bPlay = await bgmState();
  check("動画の再生中は BGM を小さくし、選び直しても止めない", bPlay?.on && near(bPlay.vol, 0.12), JSON.stringify(bPlay));
  await shot("06-playing");

  // 字幕（stages.json の1番1本目に3秒からの字幕がある）
  const cap = cfg.stages[0].attempts[0].captions?.[0];
  if (cap) {
    await page.waitForSelector(".captions", { timeout: (cap.at + 2) * 1000 });
    check("字幕を重ねる", (await page.locator(".captions").innerText()).includes(cap.text));
    await shot("07-caption");
  }

  // 再生中に再読み込み → フォルダを選び直すと頭から
  await page.reload();
  await page.waitForSelector("text=動画フォルダを選んでください");
  check("再読み込み後は鍵なしでも開ける（sessionStorage）", true);
  // ボタンから選ぶ（このクリックで音の準備をする。17章）
  const [chooser2] = await Promise.all([page.waitForEvent("filechooser"), page.click(".notice button:has-text('フォルダを選ぶ')")]);
  await chooser2.setFiles(full);
  await page.waitForFunction(() => document.querySelector("video").currentTime > 0.2, null, { timeout: 5000 });
  const t0 = (await videoState()).t;
  check("再読み込みからの復帰は頭から再生", t0 < 2, `t=${t0.toFixed(2)}`);
  await page.waitForTimeout(1000);
  const bReload = await bgmState();
  check("再読み込みしても BGM は続きから", bReload?.on && bReload.t > 3 && near(bReload.vol, 0.12), JSON.stringify(bReload));
  const oPlay = await osc();

  // 最後まで再生 → videoEnded → prompt（最終フレームのまま暗転）
  await page.waitForSelector("text=異変あり？", { timeout: 15000 });
  const vs = await videoState();
  check("動画の終わりで prompt に進む", vs.ended && vs.src, JSON.stringify(vs));
  check("prompt で暗転して問いかけ", (await page.locator(".dim").count()) === 1);
  check("再生中は効果音を鳴らさない", (await osc()) === oPlay, `osc ${oPlay}→${await osc()}`);
  await shot("08-prompt");

  // voting：カウントダウン、バー、人数
  const oPrompt = await osc();
  await page.waitForSelector(".countdown", { timeout: 5000 });
  check("voting で最終フレームを残す", (await videoState()).src);
  await page.waitForTimeout(300);
  check("投票開始の音", (await osc()) > oPrompt, `osc ${oPrompt}→${await osc()}`);
  await page.waitForTimeout(700);
  const bVote = await bgmState();
  check("投票中は BGM を元の大きさに戻す", bVote?.on && near(bVote.vol, 0.6), JSON.stringify(bVote));
  await page.keyboard.press("b");
  await page.waitForTimeout(200);
  const bOff = await bgmState();
  await page.keyboard.press("b");
  await page.waitForTimeout(200);
  const bOn = await bgmState();
  check("B で BGM を止め、もう一度で続きから", !bOff.on && bOn.on && bOn.t >= bOff.t, `${JSON.stringify(bOff)} → ${JSON.stringify(bOn)}`);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(1000);
  check("↑ で BGM の音量を上げる", near((await bgmState()).vol, 0.7), JSON.stringify(await bgmState()));
  const empty = await page.locator(".tug-anomaly").evaluate((e) => e.style.width);
  check("0票なら境目は中央", empty === "50%", empty);
  const votes = drive("votes", "8", "0.75");
  check("8票送る", votes.acks === 8, JSON.stringify(votes));
  await page.waitForFunction(() => document.querySelector(".tug-anomaly").style.width === "75%", null, { timeout: 3000 });
  await page.waitForTimeout(800);
  check("バーが票に合わせて動く", (await text()).includes("75%"));
  // 途中経過を出す投票中（電光掲示板）は、場面名と投票人数を出さない
  check("投票中は場面名と投票人数を出さない", (await page.locator(".board .votes, .board .sign").count()) === 0);
  await shot("09-voting");

  const oVote = await osc();
  drive("close");
  await page.waitForSelector(".result .head");
  await page.waitForTimeout(300);
  check("締め切り・正解の音", (await osc()) > oVote, `osc ${oVote}→${await osc()}`);
  const r = await text();
  check("result：正解の見出し", r.includes("正解！") && r.includes("2番へ"), r.replace(/\n/g, " / "));
  check("result では答えの文字を出さない", !r.includes(ANSWER));
  // 票数不足からの再投票に備えて外さずに隠す
  check("result では動画を隠す", !(await page.locator("video").isVisible()));
  await shot("10-result");

  drive("next");
  await page.waitForSelector(".reveal .answer");
  check("reveal で答えの文字を出す", (await page.locator(".reveal .answer").innerText()) === ANSWER);
  await shot("11-reveal");

  // 外れ：2番で全員「異変あり」（2番の1本目は異変なし）→ 戻された
  drive("next"); // 2番 intro
  await page.waitForSelector("text=2番", { timeout: 4000 });
  await page.waitForTimeout(2500); // intro の2秒を待つ
  drive("next"); // playing → prompt（動画を打ち切る）
  await page.waitForSelector(".countdown", { timeout: 6000 });
  check("打ち切ったら再生を止める", (await videoState()).paused);
  drive("votes", "6", "1");
  drive("close");
  await page.waitForSelector("text=2番に戻された…");
  await shot("12-wrong");
  drive("next"); // reveal
  drive("next"); // やり直しの intro
  await page.waitForSelector(".retry", { timeout: 4000 });
  await shot("13-retry-intro");
  check("やり直しの案内板", (await text()).includes("2本目"));

  // 票数不足
  await page.waitForTimeout(2500);
  drive("next");
  await page.waitForSelector(".countdown", { timeout: 6000 });
  drive("votes", "2", "1");
  drive("close");
  await page.waitForSelector("text=投票が足りません");
  check("票数不足の表示", (await text()).includes("（2票）"));
  check("票数不足ではバーを出さない", (await page.locator(".tug").count()) === 0);
  drive("revote");
  await page.waitForSelector("text=異変あり？", { timeout: 3000 });
  check("票数不足からの再投票でも最終フレームを残す", (await videoState()).src);
  await page.waitForSelector(".countdown", { timeout: 5000 });
  await shot("14-insufficient");
  // 数字は輪の中の span にあり :text-is は内側の要素に当たるので、textContent で待つ
  // 残り5秒からの刻み：残り6秒で数え始め、残り2秒になるまでに 5・4・3 の3回（2 が鳴った直後なら4回）
  await page.waitForFunction((n) => document.querySelector(".countdown")?.textContent?.trim() === n, "6", { timeout: 16000 });
  const oTick = await osc();
  await page.waitForFunction((n) => document.querySelector(".countdown")?.textContent?.trim() === n, "2", { timeout: 6000 });
  await page.waitForTimeout(100);
  const ticks = (await osc()) - oTick;
  check("残り5秒から1秒ごとに刻む", ticks >= 3 && ticks <= 4, `${ticks}回`);

  // 締め切り（Alarm）と同時に送ると rev が合わず捨てられるので、結果が出てから飛ぶ
  await page.waitForSelector(".is-result", { timeout: 8000 });
  drive("jump", JSON.stringify({ stageNo: 7, attemptNo: 1 }));
  await page.waitForTimeout(2500);
  const oEnd = await osc();
  drive("skip");
  await page.waitForSelector("text=全ステージクリア");
  await page.waitForFunction(() => document.querySelector(".is-ending > .bg")?.naturalWidth > 0);
  check("終了画面に生成した背景画像", true);
  await page.waitForTimeout(300);
  check("全ステージクリアの音", (await osc()) > oEnd, `osc ${oEnd}→${await osc()}`);
  await shot("15-ending");
  check("ending", true);
  check("終了画面でも BGM は流したまま", (await bgmState()).on);
  drive("reset");
  await page.waitForSelector(".is-lobby", { timeout: 5000 });
  await page.waitForTimeout(300);
  const bReset = await bgmState();
  check("リセットでロビーに戻ったら BGM を止めて頭に戻す", !bReset.on && bReset.t === 0, JSON.stringify(bReset));
} catch (e) {
  check("途中で失敗", false, String(e).split("\n")[0]);
  await shot("99-failed").catch(() => {});
} finally {
  check("ページのエラーなし", errors.length === 0, errors.join(" | "));
  console.log(results.join("\n"));
  await browser.close();
  rmSync(partial, { recursive: true, force: true });
  rmSync(full, { recursive: true, force: true });
  drive("manualMode", '{"on":false}');
  drive("reset");
}
