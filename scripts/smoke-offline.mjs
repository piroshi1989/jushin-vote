// /screen を回線なしで開き直せるかの通し確認（仕様書 19章、public/sw.js）。
// 事前に npm run dev と npm run dummy-videos が必要。鍵は出力しない。
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const BASE = process.env.BASE ?? "http://localhost:5173";
const OUT = process.env.SHOTS ?? "media/shots"; // media/ は git に入らない
const DRIVE = new URL("./drive.mjs", import.meta.url).pathname;
const CWD = new URL("..", import.meta.url).pathname;
const VIDEOS = join(CWD, "media/videos");
const exe = process.env.CHROME_PATH ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome`;
const KEY = readFileSync(join(CWD, ".dev.vars"), "utf8").match(/^ADMIN_KEY=(.*)$/m)[1].trim();

mkdirSync(OUT, { recursive: true });
const drive = (...args) => JSON.parse(execFileSync("node", [DRIVE, BASE, ...args], { cwd: CWD, encoding: "utf8" }).trim());
const results = [];
const check = (name, ok, detail = "") => results.push(`${ok ? "OK  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);

const browser = await chromium.launch({ executablePath: exe, args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, locale: "ja-JP" });
const page = await ctx.newPage();
const errors = [];
let offline = false;
page.on("pageerror", (e) => errors.push(e.message));
// 回線なしの間に出る通信エラーは想定どおりなので数えない
page.on("console", (m) => {
  if (m.type() !== "error") return;
  if (offline || /ERR_INTERNET_DISCONNECTED|WebSocket|Failed to fetch/.test(m.text())) return;
  errors.push(`console: ${m.text()}`);
});
page.on("dialog", (d) => d.accept());
const shot = (name) => page.screenshot({ path: `${OUT}/offline-${name}.png` });
// 同じ操作の連打は 600ms 無視されるので、押すたびに少し待つ
const key = async (k) => {
  await page.keyboard.press(k);
  await page.waitForTimeout(700);
};
const controlled = () => page.evaluate(() => !!navigator.serviceWorker.controller);

drive("manualMode", '{"on":false}'); // 前の回が手動中のまま残っていても始められるように（リセットでは外れない）
drive("reset");
try {
  await page.goto(`${BASE}/screen?key=${encodeURIComponent(KEY)}`);
  await page.waitForSelector(".conn-open");

  // ScreenPage がまだ登録しない場合の予備（登録済みなら何もしない）
  const hasReg = await page.evaluate(async () => {
    await new Promise((r) => setTimeout(r, 1000));
    return !!(await navigator.serviceWorker.getRegistration("/"));
  });
  if (!hasReg) await page.evaluate(() => navigator.serviceWorker.register("/sw.js", { scope: "/" }));
  check("Service Worker の登録", true, hasReg ? "画面が登録" : "smoke から登録");
  await page.evaluate(() => navigator.serviceWorker.ready);

  // 最初の読み込みは Service Worker を通っていない。画面の入れ物は install で、読み込み済みのファイルは
  // offline.ts からの一覧で保存されるはずなので、読み直さずに保存されるのを待つ
  const cached = () =>
    page.evaluate(async () => {
      const c = await caches.open("jushin-v1");
      return (await c.keys()).map((r) => new URL(r.url).pathname);
    });
  let paths = [];
  for (let i = 0; i < 20; i++) {
    paths = await cached();
    if (paths.includes("/__offline-shell__") && paths.some((p) => p.includes("ScreenPage"))) break;
    await page.waitForTimeout(250);
  }
  const firstVisit = paths.includes("/__offline-shell__") && paths.some((p) => p.includes("ScreenPage"));
  check("最初に開いただけで入れ物と /screen の JS を保存", firstVisit, `${paths.length}件`);
  // 画面が登録していない（smoke から登録した）ときは一覧が送られないので、1回読み直して保存させる
  if (!firstVisit || !(await controlled())) {
    await page.reload();
    await page.waitForSelector(".conn-open");
  }
  check("Service Worker が画面を制御", await controlled());

  await page.locator("input[type=file]").setInputFiles(VIDEOS);
  await page.waitForSelector(".files.ok");
  await key("h");
  await page.waitForSelector(".manual-badge");
  await key("Space"); // rules（/rules.png も保存される）
  await page.waitForSelector("img[src='/rules.png']");
  check("手動モードで rules へ", true);

  // ---- 回線を切る ----
  await ctx.setOffline(true);
  offline = true;
  // setOffline が Service Worker からの取得も止めるか（保存していない URL を取りに行かせる）
  const swFetch = await page.evaluate(async () => {
    try {
      const r = await fetch(`/robots.txt?probe=${Date.now()}`);
      return `通った ${r.status}`;
    } catch {
      return "止まった";
    }
  });
  check("setOffline で Service Worker の取得も止まる", swFetch === "止まった", swFetch);

  await page.reload();
  const body = await page.locator("body").innerText();
  check("回線なしでも再読み込みで画面が出る", !/ERR_INTERNET_DISCONNECTED|インターネットに接続されていません/.test(body));
  await page.waitForSelector(".manual-badge", { timeout: 10000 });
  check("回線なしの再読み込みで手動モードのまま", true);
  await page.waitForSelector("img[src='/rules.png']");
  const imgOk = await page.locator("img[src='/rules.png']").evaluate((img) => img.complete && img.naturalWidth > 0);
  check("ルール画像を保存した物から出す", imgOk);
  await shot("01-rules");

  // rules では一覧が出ないので、選んだあと少し待つ
  await page.locator("input[type=file]").setInputFiles(VIDEOS);
  await page.waitForTimeout(500);
  await key("Space");
  await page.waitForSelector(".big-sign", { timeout: 5000 });
  check("回線なしで intro へ進める", true);
  await shot("02-intro");

  // ---- 回線を戻す ----
  await ctx.setOffline(false);
  offline = false;
  await page.click("text=オンラインに戻す");
  await page.waitForSelector(".conn-open", { timeout: 15000 });
  check("オンラインに戻せる", (await page.locator(".manual-badge").count()) === 0);

  // 保存した物に鍵や答えが入っていないか
  const urls = await page.evaluate(async () => {
    const out = [];
    for (const name of await caches.keys()) {
      const c = await caches.open(name);
      for (const r of await c.keys()) out.push(`${name} ${new URL(r.url).pathname}${new URL(r.url).search}`);
    }
    return out;
  });
  const bad = urls.filter((u) => u.includes("/api/") || u.includes("key="));
  check("保存した物に /api/ と key= がない", bad.length === 0, `${urls.length}件${bad.length ? `、問題 ${bad.length}件` : ""}`);
  check("画面の入れ物を保存している", urls.some((u) => u.endsWith("/__offline-shell__")));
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
