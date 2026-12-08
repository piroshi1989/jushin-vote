// /screen のキーボード操作と手動モードの通し確認（仕様書 8章・19章）。
// 事前に npm run dev と npm run dummy-videos が必要。鍵は出力しない。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const BASE = process.env.BASE ?? "http://localhost:5173";
const OUT = process.env.SHOTS ?? "media/shots";
const DRIVE = new URL("./drive.mjs", import.meta.url).pathname;
const CWD = new URL("..", import.meta.url).pathname;
const VIDEOS = join(CWD, "media/videos");
const exe = process.env.CHROME_PATH ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome`;
const KEY = readFileSync(join(CWD, ".dev.vars"), "utf8").match(/^ADMIN_KEY=(.*)$/m)[1].trim();

const drive = (...args) => JSON.parse(execFileSync("node", [DRIVE, BASE, ...args], { cwd: CWD, encoding: "utf8" }).trim());
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "OK  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);

const browser = await chromium.launch({ executablePath: exe, args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, locale: "ja-JP" });
// 効果音（17章）が鳴ったかを数える。Web Audio のオシレーターを作った数
await ctx.addInitScript(() => {
  window.__osc = 0;
  const orig = AudioContext.prototype.createOscillator;
  AudioContext.prototype.createOscillator = function () {
    window.__osc += 1;
    return orig.call(this);
  };
});
const page = await ctx.newPage();
const osc = () => page.evaluate(() => window.__osc);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && !/ERR_INTERNET_DISCONNECTED|WebSocket/.test(m.text()) && errors.push(`console: ${m.text()}`));
page.on("dialog", (d) => d.accept());
const text = () => page.locator("main").innerText();
const shot = (name) => page.screenshot({ path: `${OUT}/manual-${name}.png` });
// 同じ操作の連打は 600ms 無視されるので、押すたびに少し待つ
const key = async (k) => {
  await page.keyboard.press(k);
  await page.waitForTimeout(700);
};

drive("manualMode", '{"on":false}'); // 前の回が手動中のまま残っていても始められるように（リセットでは外れない）
drive("reset");
try {
  await page.goto(`${BASE}/screen?key=${encodeURIComponent(KEY)}`);
  await page.waitForSelector(".conn-open");
  await page.locator("input[type=file]").setInputFiles(VIDEOS);
  await page.waitForSelector(".files.ok");

  // ---- オンラインでのキー操作 ----
  await key("t");
  await page.waitForSelector(".key-flash >> text=計測開始");
  check("T で計測開始", true);
  await key("Enter");
  await page.waitForSelector(".key-flash.ng");
  check("効かない状態のキーは「いまは効きません」", (await page.locator(".key-flash").innerText()).includes("いまは効きません"));
  await key("Space");
  await page.waitForSelector("img[src='/rules.png']");
  check("Space で次へ（rules）", drive("state").phase === "rules");
  await key("Space");
  await page.waitForSelector(".big-sign");
  await page.waitForFunction(() => document.querySelector("video").currentTime > 0.3, null, { timeout: 6000 });
  await key("Space"); // 再生を打ち切る
  await page.waitForSelector(".countdown", { timeout: 6000 });
  check("Space で動画を打ち切って投票へ", drive("state").phase === "voting");
  await key("ArrowLeft");
  await page.waitForSelector(".result .head");
  const r1 = await text();
  check("← で手動判定（異変あり）", r1.includes("正解！") && r1.includes("挙手"), r1.replace(/\n/g, " / "));
  await key("Space");
  await page.waitForSelector(".reveal .answer");
  check("Space で答え合わせ", drive("state").phase === "reveal");

  // ---- 手動モード ----
  await key("h");
  await page.waitForSelector(".manual-badge");
  check("H で手動モード（確認つき）", true);
  await shot("01-manual-reveal");
  // サーバーとスマホにも手動中が伝わる
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, locale: "ja-JP" });
  const phone = await phoneCtx.newPage();
  await phone.goto(`${BASE}/vote`);
  await phone.waitForSelector("text=参加してください", { timeout: 5000 });
  check("スマホに「挙手で参加してください」", true);
  await phone.screenshot({ path: `${OUT}/manual-phone.png` });
  // /screen がもう1つ（オンラインのまま）開いていても、手動中を取り合わない
  const other = await ctx.newPage();
  await other.goto(`${BASE}/screen?key=${encodeURIComponent(KEY)}`);
  await other.waitForSelector(".conn-open");
  const revA = drive("state").rev;
  await other.waitForTimeout(2500);
  const revB = drive("state").rev;
  check("/screen が2つ開いていても手動中を取り合わない", revA === revB, `rev ${revA}→${revB}`);
  await other.close();
  // /admin から解除しても、スクリーンがまだ手動ならまた手動に戻る
  const adminPage = await ctx.newPage();
  adminPage.on("dialog", (d) => d.accept());
  await adminPage.goto(`${BASE}/admin?key=${encodeURIComponent(KEY)}`);
  await adminPage.waitForSelector(".manual-banner");
  await adminPage.click("text=手動モードを解除");
  await adminPage.waitForTimeout(1500);
  check("/admin から解除しても、手動のスクリーンがまた手動に戻す", (await adminPage.locator(".manual-banner").count()) === 1);
  await adminPage.close();
  const frozen = drive("next");
  check("手動中はサーバーの進行が止まる（/admin の次へが効かない）", frozen.phase === "reveal", JSON.stringify(frozen));
  const before = drive("state");
  await key("Space"); // 手動で2番へ
  await page.waitForSelector("text=2番", { timeout: 3000 });
  check("手動の操作はサーバーに送らない", drive("state").rev === before.rev);
  const oManual = await osc();
  await page.waitForSelector("text=挙手してください", { timeout: 20000 }); // 動画の終わり→prompt→voting を手元で進める
  check("手動の voting は挙手の案内", true);
  await page.waitForTimeout(300);
  check("手動でも投票開始の音", (await osc()) > oManual, `osc ${oManual}→${await osc()}`);
  const oJudge = await osc();
  await shot("02-manual-voting");
  await key("ArrowRight"); // 2番の1本目は異変なし
  await page.waitForSelector(".result .head");
  check("→ で手動判定（異変なし）", (await text()).includes("正解！"));
  await page.waitForTimeout(300);
  check("手動でも締め切り・正解の音", (await osc()) > oJudge, `osc ${oJudge}→${await osc()}`);

  // 再読み込みしても手動のまま続く
  await page.reload();
  await page.waitForSelector(".manual-badge");
  check("再読み込みしても手動モードのまま", (await text()).includes("正解！"));
  await page.locator("input[type=file]").setInputFiles(VIDEOS);

  // 回線を切っても進められる
  await ctx.setOffline(true);
  await key("Space");
  await page.waitForSelector(".reveal .answer");
  await key("Space");
  await page.waitForSelector("text=3番", { timeout: 3000 });
  check("回線なしでも手動で次の場面へ", true);
  await shot("03-manual-offline");

  // サーバー側が進んでも、手動の表示は上書きしない
  await ctx.setOffline(false);
  drive("reset"); // 手動中でもリセットは効く（手動中のまま lobby へ）
  await page.waitForTimeout(1500);
  check("サーバーの状態で手動の表示を上書きしない", (await page.locator(".sign-no").first().innerText()).startsWith("3"));

  // 終了画面まで手動で進めても、オンラインに戻さない限りそのまま
  for (let i = 0; i < 6; i++) await key("n");
  await page.waitForSelector("text=全ステージクリア");
  await page.waitForTimeout(1500);
  check("手動で終了画面まで進む", (await text()).includes("全ステージクリア"));

  // オンラインに戻す（確認つき）
  await page.click("text=オンラインに戻す");
  await page.waitForSelector(".conn-open");
  await phone.waitForSelector("text=参加してください", { state: "detached", timeout: 5000 });
  check("オンラインに戻すとスマホの「挙手」が消える", true);
  await phoneCtx.close();
  check("オンラインに戻すとサーバーの状態を出す", (await page.locator(".manual-badge").count()) === 0 && !(await text()).includes("全ステージクリア"));
  await page.reload();
  await page.waitForSelector(".conn-open");
  check("戻したあとは再読み込みしても手動にならない", (await page.locator(".manual-badge").count()) === 0);

  // 再生中に手動へ切り替えても、動画を頭から流し直さず、終わったら手動で投票へ進む
  await page.locator("input[type=file]").setInputFiles(VIDEOS);
  drive("jump", JSON.stringify({ stageNo: 3, attemptNo: 1 }));
  await page.waitForFunction(() => document.querySelector("video").currentTime > 2, null, { timeout: 8000 });
  await key("h");
  await page.waitForSelector(".manual-badge");
  const t = await page.evaluate(() => document.querySelector("video").currentTime);
  check("再生中に切り替えても頭から流し直さない", t > 1.8, `t=${t.toFixed(2)}`);
  await page.waitForSelector("text=異変あり？", { timeout: 12000 });
  check("切り替えた動画が終わると手動で投票へ", true);
  await page.click("text=オンラインに戻す");
  await page.waitForSelector(".conn-open");
} catch (e) {
  check("途中で失敗", false, String(e).split("\n")[0]);
  await shot("99-failed").catch(() => {});
} finally {
  check("ページのエラーなし", errors.length === 0, errors.join(" | "));
  console.log(results.join("\n"));
  await browser.close();
  drive("manualMode", '{"on":false}');
  drive("reset");
}
