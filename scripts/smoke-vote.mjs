// /vote の通し確認。スマホ2台（A・B）をヘッドレス Chromium で開き、司会操作は drive.mjs で送る。
import { mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const BASE = process.env.BASE ?? "http://localhost:5173";
const OUT = process.env.SHOTS ?? "media/shots"; // media/ は git に入らない
const DRIVE = new URL("./drive.mjs", import.meta.url).pathname;
const CWD = new URL("..", import.meta.url).pathname;
const exe = process.env.CHROME_PATH ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1254/chrome-linux64/chrome`;

// 答え合わせの文字は stages.json から取る（本番の答えに差し替えても確認が通るように）。
// この確認では場面1・1本目の結果と答えを見る。答えの中身は出力しない
const stages = JSON.parse(readFileSync(new URL("../stages.json", import.meta.url), "utf8")).stages;
const ANSWER = stages.find((s) => s.no === 1).attempts[0].answer;

mkdirSync(OUT, { recursive: true });
const drive = (...args) => execFileSync("node", [DRIVE, BASE, ...args], { cwd: CWD, encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push(`${ok ? "OK  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
};

const browser = await chromium.launch({ executablePath: exe });
const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: "ja-JP" };
const ctxA = await browser.newContext(phone);
const ctxB = await browser.newContext(phone);
const A = await ctxA.newPage();
const B = await ctxB.newPage();
const errors = [];
for (const [name, p] of [["A", A], ["B", B]]) {
  p.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  p.on("console", (m) => m.type() === "error" && errors.push(`${name} console: ${m.text()}`));
}
const text = (p) => p.locator("main").innerText();
const shot = (p, name) => p.screenshot({ path: `${OUT}/${name}.png` });

drive("manualMode", '{"on":false}'); // 前の回が手動中のまま残っていても始められるように（リセットでは外れない）
drive("reset");
try {
await A.goto(`${BASE}/vote`);
await B.goto(`${BASE}/vote`);
await A.waitForSelector("text=まもなく始まります");
await shot(A, "01-lobby");
check("lobby に「毎回どちらかに投票」", (await text(A)).includes("毎回どちらかに投票"));

drive("next"); // rules
await A.waitForSelector("text=ルール説明中");
drive("next"); // intro
await A.waitForSelector(".sign");
await shot(A, "02-intro");
await A.waitForSelector("text=動画のあとに投票します");
await shot(A, "03-playing");
check("intro→playing が自動で進む", true);

drive("next"); // playing → prompt（動画打ち切り）
await A.waitForSelector("text=まもなく投票開始");
await shot(A, "04-prompt");
const disabled = await A.locator("button.choice").evaluateAll((bs) => bs.every((b) => b.disabled));
check("prompt ではボタンを押せない", disabled);

await A.waitForSelector("text=残り", { timeout: 5000 });
await shot(A, "05-voting");
check("voting でボタンが押せる", await A.locator("button.choice.anomaly").isEnabled());

// A：普通に投票
await A.locator("button.choice.anomaly").tap();
await A.waitForSelector("text=✓ 投票済み");
await shot(A, "06-voted");
check("A は投票済みになる", true);
check("投票済みのあとは押せない", await A.locator("button.choice.normal").isDisabled());

// B：回線を切って投票 → 送信中 → 回線を戻すと再送されて投票済み
await ctxB.setOffline(true);
await sleep(300);
await B.locator("button.choice.normal").tap();
await B.waitForSelector("text=送信中");
await shot(B, "07-pending-offline");
check("B は回線なしで「送信中」", true);
await ctxB.setOffline(false);
await B.waitForSelector("text=✓ 投票済み", { timeout: 8000 });
await shot(B, "08-voted-after-reconnect");
check("B は回線復帰後に再送されて投票済み", true);

// A：再読み込みしても投票済みに戻る
await A.reload();
await A.waitForSelector("text=✓ 投票済み", { timeout: 8000 });
check("A は再読み込み後も投票済み", true);

// 判定に5票必要なので、仮の投票者を4台足す（すべて「異変あり」）
const extra = JSON.parse(drive("votes", "4", "1"));
check("仮の投票者4台の票が受け付けられる", extra.acks === 4, JSON.stringify(extra));
const tally = JSON.parse(drive("state"));
check("サーバーの状態は voting", tally.phase === "voting", JSON.stringify(tally));

// 締め切り → 結果
drive("close");
await A.waitForSelector(".result");
await shot(A, "09-result-A");
await shot(B, "09-result-B");
const ta = await text(A);
check("result に会場の結果と自分の正誤", ta.includes("あなた"), ta.replace(/\n/g, " / "));
check("result では答えの文字を出さない", !ta.includes(ANSWER));

drive("next"); // reveal
await A.waitForSelector("text=舞台の答え合わせ");
await shot(A, "10-reveal");
check("reveal で答えの文字を出す", (await text(A)).includes(ANSWER));

drive("jump", JSON.stringify({ stageNo: 7, attemptNo: 1 }));
await A.waitForSelector("text=動画のあとに投票します", { timeout: 6000 });
drive("skip");
await A.waitForSelector("text=全ステージクリア");
await A.waitForFunction(() => document.querySelector("img.ending-picture")?.naturalWidth > 0);
check("スマホの終了画面に背景画像", true);
check("終了画面に文字入りの画像（切らずに表示）と参加のお礼", (await A.locator("img.ending-picture").evaluate((i) => Math.abs(i.getBoundingClientRect().width / i.getBoundingClientRect().height - 720 / 405) < 0.05)) && (await text(A)).includes("ご参加ありがとうございました"));
await shot(A, "11-ending");
check("ending", true);

} catch (e) {
  check("途中で失敗", false, String(e).split("\n")[0]);
} finally {
  check("ページのエラーなし", errors.length === 0, errors.join(" | "));
  console.log(results.join("\n"));
  await browser.close();
  drive("manualMode", '{"on":false}');
  drive("reset");
}
