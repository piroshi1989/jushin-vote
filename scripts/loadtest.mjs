// 負荷テスト（仕様書 11章・13章）：観客の端末 N 台を WebSocket でつなぎ、投票を3秒以内に集中させて、
// 全票が数えられること・集計（バー）が止まらないこと・状態が全員に届くことを確かめる。
// 鍵は ADMIN_KEY（環境変数）か .dev.vars から読み、表示しない。
//
// 使い方: node scripts/loadtest.mjs <base> [台数=150] [ラウンド数=2]
//   例: npm run loadtest -- http://localhost:5173 150
//
// 進め方：場面1の1回目へ移動 → 再生中に「次へ」→ 投票開始を待つ → 全端末が3秒以内に投票 →
//   2ラウンド目以降は「再投票」で新しいラウンドにして同じことをする → 締め切り → 最後にリセット。
// 部屋の進行を動かすので、本番当日（12/20）には実行しない（仕様書 13章）。

import { readFileSync } from "node:fs";

const [, , base = "http://localhost:5173", nArg = "150", roundsArg = "2"] = process.argv;
const N = Number(nArg);
const ROUNDS = Number(roundsArg);
const SPREAD_MS = 3000; // 投票を集中させる幅
const key =
  process.env.ADMIN_KEY ??
  readFileSync(process.env.DEV_VARS ?? ".dev.vars", "utf8").match(/^ADMIN_KEY=(.*)$/m)[1].trim();
const wsBase = base.replace(/^http/, "ws");
const runId = Date.now().toString(36);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const pct = (arr, p) => {
  if (arr.length === 0) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const ms = (x) => (Number.isFinite(x) ? `${Math.round(x)}ms` : "-");

let fails = 0;
function check(ok, label, detail = "") {
  if (!ok) fails++;
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
}

/** 1本つなぐ。最初の state（観客は full も）が届いたら resolve */
function connect(query, label) {
  return new Promise((resolve) => {
    const c = { label, ws: null, msgs: [], view: null, closed: null, full: false, openMs: NaN, onMsg: null };
    const t0 = now();
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    c.ws = ws;
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve(c);
      }
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== "string" || e.data === "pong") return;
      const m = JSON.parse(e.data);
      m.at = now();
      c.msgs.push(m);
      if (m.t === "state") {
        c.view = m.view;
        if (Number.isNaN(c.openMs)) c.openMs = m.at - t0;
        finish();
      }
      if (m.t === "full") {
        c.full = true;
        finish();
      }
      c.onMsg?.(m);
    };
    ws.onclose = (e) => {
      c.closed = { code: e.code, reason: e.reason, at: now() };
      finish();
    };
    ws.onerror = () => finish();
    setTimeout(finish, 15_000);
  });
}

function waitFor(c, pred, timeoutMs, what) {
  return new Promise((resolve, reject) => {
    if (c.view && pred(c.view)) return resolve(c.view);
    const timer = setTimeout(() => {
      c.onMsg = null;
      reject(new Error(`待ちきれず: ${what}（いま ${c.view?.phase}）`));
    }, timeoutMs);
    c.onMsg = (m) => {
      if (m.t === "state" && pred(m.view)) {
        clearTimeout(timer);
        c.onMsg = null;
        resolve(m.view);
      }
    };
  });
}

async function command(admin, op, extra = {}) {
  admin.ws.send(JSON.stringify({ t: "command", rev: admin.view.rev, command: { op, ...extra } }));
}

console.log(`負荷テスト: ${base}  端末 ${N} 台  ラウンド ${ROUNDS}`);

// ---- 司会の接続 ----
const admin = await connect(`role=admin&key=${encodeURIComponent(key)}`, "admin");
if (!admin.view) {
  console.log(`FAIL 司会として接続できない（${admin.closed ? `close ${admin.closed.code}` : "応答なし"}）`);
  process.exit(1);
}
if (admin.view.manualMode) {
  console.log("FAIL スクリーンが手動モード中。手動を解除してから実行してください");
  process.exit(1);
}

// ---- 観客 N 台を一斉に接続 ----
const tConn = now();
const voters = await Promise.all(
  Array.from({ length: N }, (_, i) => connect(`role=vote&device=load-${runId}-${String(i).padStart(4, "0")}`, `v${i}`)),
);
const connectWall = now() - tConn;
const connected = voters.filter((v) => v.view && !v.closed);
const openTimes = connected.map((v) => v.openMs);
check(connected.length === N, `${N} 台が一斉に接続できる`, `${connected.length}/${N}、全員そろうまで ${ms(connectWall)}、1台 p50 ${ms(pct(openTimes, 50))} p95 ${ms(pct(openTimes, 95))}`);
const fullCount = voters.filter((v) => v.full).length;
if (fullCount) console.log(`     満員で断られた端末: ${fullCount}`);
await sleep(1500);
const presence = [...admin.msgs].reverse().find((m) => m.t === "presence");
check(presence && presence.count >= N, "司会に届く接続数が台数以上", `presence=${presence?.count}`);

// ---- 投票開始まで進める ----
await command(admin, "jump", { stageNo: 1, attemptNo: 1 });
await waitFor(admin, (v) => v.phase === "playing", 15_000, "再生中");
await command(admin, "next");
let view = await waitFor(admin, (v) => v.phase === "voting", 15_000, "投票開始");

const allRounds = [];
for (let r = 0; r < ROUNDS; r++) {
  const roundId = view.roundId;
  const votingRev = view.rev;
  // 全端末にこのラウンドの voting が届いているか
  await sleep(500);
  const got = connected.filter((v) => v.view?.roundId === roundId && v.view?.phase === "voting").length;
  check(got === connected.length, `ラウンド${r + 1}：投票開始が全端末に届く`, `${got}/${connected.length}`);

  const tallyFrom = admin.msgs.length;
  const sentAt = new Map();
  const ackMs = [];
  let rejected = 0;
  const choiceOf = (i) => (i % 10 < 6 ? "anomaly" : "normal"); // 6:4
  const expected = { anomaly: 0, normal: 0 };
  const acked = new Promise((resolve) => {
    let left = connected.length;
    if (left === 0) resolve();
    connected.forEach((v, i) => {
      const prev = v.onMsg;
      v.onMsg = (m) => {
        prev?.(m);
        if (m.roundId !== roundId) return;
        if (m.t === "voteAck") {
          ackMs.push(m.at - sentAt.get(v));
          if (--left === 0) resolve();
        } else if (m.t === "voteRejected") {
          rejected++;
          if (--left === 0) resolve();
        }
      };
      const c = choiceOf(i);
      expected[c]++;
      setTimeout(() => {
        sentAt.set(v, now());
        v.ws.send(JSON.stringify({ t: "vote", roundId, choice: c }));
      }, Math.random() * SPREAD_MS);
    });
  });
  const tVote = now();
  await Promise.race([acked, sleep(SPREAD_MS + 10_000)]);
  const ackWall = now() - tVote;
  connected.forEach((v) => (v.onMsg = null));
  check(ackMs.length === connected.length && rejected === 0, `ラウンド${r + 1}：全票に受付確認が返る`, `確認 ${ackMs.length}、拒否 ${rejected}、全部そろうまで ${ms(ackWall)}`);
  check(pct(ackMs, 95) < 1000, `ラウンド${r + 1}：受付確認の待ち時間 p95 が1秒未満`, `p50 ${ms(pct(ackMs, 50))} p95 ${ms(pct(ackMs, 95))} 最大 ${ms(Math.max(...ackMs))}`);

  await sleep(800); // 集計の間引き（200ms）を待つ
  const tallies = admin.msgs.slice(tallyFrom).filter((m) => m.t === "tally" && m.roundId === roundId);
  const last = tallies.at(-1);
  check(
    last && last.anomaly === expected.anomaly && last.normal === expected.normal,
    `ラウンド${r + 1}：集計が全票と一致`,
    `集計 ${last?.anomaly}:${last?.normal}、送った票 ${expected.anomaly}:${expected.normal}`,
  );
  // バーが止まらない：投票の集中中に集計が何度も届き、間が空きすぎない
  const inBurst = tallies.filter((m) => m.at <= tVote + SPREAD_MS + 200).map((m) => m.at);
  const gaps = inBurst.slice(1).map((t, i) => t - inBurst[i]);
  const maxGap = gaps.length ? Math.max(...gaps) : Infinity;
  check(inBurst.length >= 5 && maxGap < 1000, `ラウンド${r + 1}：投票中に集計が途切れず届く`, `${SPREAD_MS / 1000}秒で ${inBurst.length} 回、最大の間 ${ms(maxGap)}`);
  allRounds.push({ roundId, ackMs, tallies: tallies.length });

  // 次のラウンドへ：再投票（最後は締め切り）
  const tCmd = now();
  if (r < ROUNDS - 1) {
    await command(admin, "revote");
    view = await waitFor(admin, (v) => v.phase === "prompt" && v.roundId !== roundId, 10_000, "再投票");
    // 前のラウンドの票は wrongRound で弾かれる
    const late = connected[0];
    const rejectedPromise = new Promise((resolve) => {
      late.onMsg = (m) => m.t === "voteRejected" && m.roundId === roundId && resolve(m.reason);
      setTimeout(() => resolve(null), 3000);
    });
    late.ws.send(JSON.stringify({ t: "vote", roundId, choice: "anomaly" }));
    const reason = await rejectedPromise;
    late.onMsg = null;
    check(reason === "wrongRound", "再投票のあと、前のラウンドの票は弾かれる", `reason=${reason}`);
    view = await waitFor(admin, (v) => v.phase === "voting" && v.roundId === view.roundId, 15_000, "再投票の投票開始");
  } else {
    await command(admin, "close");
    view = await waitFor(admin, (v) => v.phase === "result" && v.rev > votingRev, 10_000, "締め切り");
  }
  // 状態の変化が全端末へ届くまでの時間
  await sleep(1500);
  const arrivals = connected
    .map((v) => v.msgs.find((m) => m.t === "state" && m.at >= tCmd && m.view.rev > votingRev))
    .filter(Boolean)
    .map((m) => m.at - tCmd);
  check(arrivals.length === connected.length, `ラウンド${r + 1}のあと：次の状態が全端末に届く`, `${arrivals.length}/${connected.length}、p95 ${ms(pct(arrivals, 95))} 最大 ${ms(Math.max(...arrivals))}`);
}

// ---- 途中で切れた接続がないか ----
const dropped = voters.filter((v) => v.closed && !v.full);
check(dropped.length === 0, "テスト中に切れた観客の接続がない", dropped.length ? dropped.slice(0, 5).map((v) => `${v.label}:${v.closed.code}`).join(", ") : "");
check(!admin.closed, "司会の接続が切れていない");

// ---- 後片付け ----
await command(admin, "reset");
await waitFor(admin, (v) => v.phase === "lobby", 5000, "リセット").catch(() => console.log("     リセットを確認できず（手で /admin からリセットしてください）"));
voters.forEach((v) => v.ws.close());
admin.ws.close();

console.log(`\n結果: ${fails === 0 ? "すべて OK" : `${fails} 件 FAIL`}`);
process.exit(fails === 0 ? 0 : 1);
