// 開発用：司会の操作をコマンドラインから送る。鍵は .dev.vars から読み、表示しない。
// 使い方: node drive.mjs <base> <op> [json...]   例: node drive.mjs http://localhost:5173 next
//         node drive.mjs <base> votes N   … N台ぶんの投票を送る（いまのラウンド）
import { readFileSync } from "node:fs";

const [, , base, op, ...rest] = process.argv;
const key = readFileSync(process.env.DEV_VARS ?? ".dev.vars", "utf8").match(/^ADMIN_KEY=(.*)$/m)[1].trim();
const wsBase = base.replace(/^http/, "ws");

function open(query) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    const msgs = [];
    ws.onmessage = (e) => {
      if (typeof e.data === "string" && e.data !== "pong") msgs.push(JSON.parse(e.data));
    };
    ws.onopen = () => resolve({ ws, msgs });
    ws.onerror = reject;
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastState = (msgs) => [...msgs].reverse().find((m) => m.t === "state")?.view;

const admin = await open(`role=admin&key=${encodeURIComponent(key)}`);
await sleep(300);
let st = lastState(admin.msgs);

if (op === "state") {
  console.log(JSON.stringify({ phase: st.phase, stage: st.stageNo, attempt: st.attemptNo, roundId: st.roundId, rev: st.rev, outcome: st.outcome }));
} else if (op === "votes") {
  const n = Number(rest[0] ?? 10);
  const ratio = Number(rest[1] ?? 0.7);
  const voters = await Promise.all(Array.from({ length: n }, (_, i) => open(`role=vote&device=drive-${String(i).padStart(6, "0")}`)));
  await sleep(300);
  voters.forEach((v, i) => v.ws.send(JSON.stringify({ t: "vote", roundId: st.roundId, choice: i < n * ratio ? "anomaly" : "normal" })));
  await sleep(800);
  const acks = voters.filter((v) => v.msgs.some((m) => m.t === "voteAck")).length;
  const tally = [...admin.msgs].reverse().find((m) => m.t === "tally");
  console.log(JSON.stringify({ acks, tally }));
  voters.forEach((v) => v.ws.close());
} else {
  const command = { op, ...(rest[0] ? JSON.parse(rest[0]) : {}) };
  admin.ws.send(JSON.stringify({ t: "command", rev: st.rev, command }));
  await sleep(400);
  st = lastState(admin.msgs);
  console.log(JSON.stringify({ phase: st.phase, stage: st.stageNo, attempt: st.attemptNo, roundId: st.roundId, rev: st.rev, outcome: st.outcome?.kind ?? null }));
}
admin.ws.close();
process.exit(0);
