// /admin の通し確認。ヘッドレス Chromium のスマホ画面（390×844）で開き、ボタンで進行を操作する。
// 票は drive.mjs で送る。事前に npm run dev が必要。鍵は出力しない。
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const BASE = process.env.BASE ?? "http://localhost:5173";
const OUT = process.env.SHOTS ?? "media/shots"; // media/ は git に入らない
const DRIVE = new URL("./drive.mjs", import.meta.url).pathname;
const CWD = new URL("..", import.meta.url).pathname;
const exe = process.env.CHROME_PATH ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome`;
const KEY = readFileSync(join(CWD, ".dev.vars"), "utf8").match(/^ADMIN_KEY=(.*)$/m)[1].trim();

mkdirSync(OUT, { recursive: true });
const drive = (...args) => JSON.parse(execFileSync("node", [DRIVE, BASE, ...args], { cwd: CWD, encoding: "utf8" }).trim());
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "OK  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);

const browser = await chromium.launch({ executablePath: exe });
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  locale: "ja-JP",
});
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
// リセットなどの確認ダイアログは「OK」
page.on("dialog", (d) => d.accept());

const text = () => page.locator("main").innerText();
const shot = (name) => page.screenshot({ path: `${OUT}/admin-${name}.png`, fullPage: true });
const btn = (name) => page.locator("button", { hasText: name }).first();
const enabled = (name) => btn(name).isEnabled();
const phaseIs = (label, timeout = 6000) =>
  page.waitForFunction((l) => document.querySelector(".phase")?.textContent?.trim() === l, label, { timeout });
/** 押せるようになるのを待ってから押す（前の操作の返事待ちが解けるまで） */
const press = async (name) => {
  await page.waitForFunction(
    (n) => [...document.querySelectorAll("button")].some((b) => b.textContent.includes(n) && !b.disabled),
    name,
    { timeout: 5000 },
  );
  await btn(name).click();
};

drive("manualMode", '{"on":false}'); // 前の回が手動中のまま残っていても始められるように（リセットでは外れない）
drive("reset");
try {
  // 鍵なし
  await page.goto(`${BASE}/admin`);
  await page.waitForSelector("text=鍵が必要です");
  check("鍵なしは「鍵が必要です」", (await text()).includes("鍵が必要です") && (await page.locator("button").count()) === 0);

  // 鍵あり
  await page.goto(`${BASE}/admin?key=${encodeURIComponent(KEY)}`);
  await page.waitForSelector("text=オンライン");
  check("アドレスバーから鍵が消える", !page.url().includes("key="), page.url().replace(KEY, "***"));
  await phaseIs("ロビー");
  check("ロビー：未計測の表示", (await text()).includes("未計測（計測開始を押してください）"));
  check("ロビー：計測開始が押せる", await enabled("計測開始"));
  check("ロビー：次へが押せる", await enabled("次へ"));
  check("ロビー：締め切りは押せない", !(await enabled("締め切り")));
  check("ロビー：手動判定は押せない", !(await enabled("異変あり")));
  // 手動モードの案内は、スクリーンが手動のときだけ出す（smoke-manual で手動中の動きを確かめる）
  check("手動でないときは手動モードの案内を出さない", (await page.locator(".manual-banner").count()) === 0);
  await shot("01-lobby");

  // 計測開始 → 経過時間
  await press("計測開始");
  await page.waitForSelector("text=経過", { timeout: 4000 });
  const t = await text();
  check("計測開始で経過と終了見込みが出る", t.includes("終了見込み") && t.includes("見込みは、これ以降やり直しがない前提"));
  check("計測開始は一度押すと押せない", !(await enabled("計測開始")));

  // 次へ → rules → intro → playing
  await press("次へ");
  await phaseIs("ルール説明");
  await press("次へ");
  await phaseIs("案内");
  await phaseIs("再生中", 6000);
  check("intro から自動で再生中へ", true);
  check("再生中：動画ファイル名を出す", (await page.locator(".file").count()) === 1);
  check("答えは折りたたみ（閉じている）", (await page.locator("details.answer").getAttribute("open")) === null);
  await shot("02-playing");

  // 次へ（動画を打ち切る）→ prompt → voting
  await press("次へ");
  await phaseIs("投票前", 4000).catch(() => {}); // prompt は2秒なので見逃してもよい
  await phaseIs("投票中", 6000);
  check("投票中：残り秒数", /残り \d+ 秒/.test(await text()));
  check("投票中：締め切りが押せる", await enabled("締め切り"));
  check("投票中：再投票が押せる", await enabled("再投票"));
  check("投票中：次へは押せない", !(await enabled("次へ")));

  const votes = drive("votes", "6", "0.5");
  check("6票送る", votes.acks === 6, JSON.stringify(votes));
  await page.waitForFunction(() => document.querySelector(".votes strong")?.textContent?.trim() === "6", null, {
    timeout: 3000,
  });
  check("投票数 計 6", (await page.locator(".votes").innerText()).includes("計 6"));
  await shot("03-voting");

  // 締め切り → result
  await press("締め切り");
  await phaseIs("結果");
  check("result：見出し", (await page.locator(".headline").count()) === 1, await page.locator(".headline").innerText());
  check("判定後は再投票できない", !(await enabled("再投票")));
  check("result：次へが押せる", await enabled("次へ"));
  // 答えを開いて確認
  await page.locator("details.answer summary").click();
  check("答え（司会用）を開くと正解が出る", /異変(あり|なし)/.test(await page.locator("details.answer").innerText()));
  await shot("04-result");

  // 次へ → reveal
  await press("次へ");
  await phaseIs("答え合わせ");
  await shot("05-reveal");

  // リハ用のリセット（確認ダイアログは OK）
  await page.locator("details.rehearsal summary").click();
  await press("リセット");
  await phaseIs("ロビー");
  check("リセットでロビーへ", (await text()).includes("未計測"));
  await shot("06-reset");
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
