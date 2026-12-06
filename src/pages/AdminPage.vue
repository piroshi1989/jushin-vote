<script setup lang="ts">
// 司会のスマホ（仕様書 3章、8章、14章、18章）。進行の操作と、状態・票数・経過時間の確認。
// 縦持ち前提。答え（正解と動画ファイル名）は司会用なので出してよいが、答えは折りたたみの中に置く。
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { estimateEnd } from "../../shared/game";
import { allowedOps, type OpName } from "../../shared/ops";
import type { ServerMessage } from "../../shared/protocol";
import type { Choice, Command, Phase, RoomView, StagesConfig } from "../../shared/types";
import { forgetAdminKey, takeAdminKey } from "../lib/adminKey";
import { type ConnStatus, RoomConnection, wsUrl } from "../lib/connection";
import { attemptFor, CHOICE_LABEL, resultHeadline } from "../lib/screenLogic";
import { secondsLeft, useServerClock } from "../lib/serverClock";
import { useWakeLock } from "../lib/wakeLock";

// ---------- 鍵と設定（/screen と同じ流れ） ----------

const key = takeAdminKey();
type KeyState = "missing" | "checking" | "bad" | "ok";
const keyState = ref<KeyState>(key ? "checking" : "missing");
const cfg = shallowRef<StagesConfig | null>(null);
const loadFailed = ref(false);
let loadTimer: ReturnType<typeof setTimeout> | null = null;

async function loadStages() {
  if (!key) return;
  try {
    const res = await fetch(`/api/stages?key=${encodeURIComponent(key)}`, { cache: "no-store" });
    if (res.status === 401) {
      forgetAdminKey();
      keyState.value = "bad";
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cfg.value = (await res.json()) as StagesConfig;
    keyState.value = "ok";
    loadFailed.value = false;
    conn.start();
  } catch {
    // サーバーにつながらない。つながるまで試し続ける
    loadFailed.value = true;
    loadTimer = setTimeout(loadStages, 3000);
  }
}

// ---------- 接続 ----------

const view = shallowRef<RoomView | null>(null);
const tally = shallowRef<{ roundId: string; anomaly: number; normal: number } | null>(null);
const presence = ref(0);
const status = ref<ConnStatus>("connecting");
const clock = useServerClock();

/** 送った操作の返事待ち。送ったときの rev を持つ。違う rev の state が届くか、1.5秒たったら解く */
const inFlightRev = ref<number | null>(null);
let inFlightTimer: ReturnType<typeof setTimeout> | null = null;
const IN_FLIGHT_MS = 1500;

function clearInFlight() {
  inFlightRev.value = null;
  if (inFlightTimer) clearTimeout(inFlightTimer);
  inFlightTimer = null;
}

const conn = new RoomConnection({
  url: () => wsUrl({ role: "admin", key: key ?? "" }),
  onStatus: (s) => {
    if (s !== "open") {
      clock.resetSamples();
      // 切れたら返事は来ない。つながり直したら押し直せるようにする
      clearInFlight();
    }
    status.value = s;
  },
  onMessage: (msg: ServerMessage) => {
    if (msg.t === "state") {
      clock.sync(msg.view.serverNow);
      view.value = msg.view;
      // 状態が進んだら返事が来たとみなす（rev が古くて捨てられたときは同じ rev が届くので、時間切れを待つ）
      if (inFlightRev.value !== null && msg.view.rev !== inFlightRev.value) clearInFlight();
    } else if (msg.t === "tally") {
      tally.value = { roundId: msg.roundId, anomaly: msg.anomaly, normal: msg.normal };
    } else if (msg.t === "presence") {
      presence.value = msg.count;
    }
  },
});

const keepAwake = useWakeLock();

onMounted(() => {
  void loadStages();
});
onBeforeUnmount(() => {
  conn.stop();
  if (loadTimer) clearTimeout(loadTimer);
  clearInFlight();
});

// ---------- 操作 ----------

const ops = computed(() => (view.value ? allowedOps(view.value) : new Set<OpName>()));
const canSend = computed(() => status.value === "open" && view.value !== null && inFlightRev.value === null);

function can(op: OpName): boolean {
  return canSend.value && ops.value.has(op);
}

function send(command: Command) {
  const v = view.value;
  if (!v || !can(command.op)) return;
  if (!conn.send({ t: "command", rev: v.rev, command })) return;
  inFlightRev.value = v.rev;
  if (inFlightTimer) clearTimeout(inFlightTimer);
  inFlightTimer = setTimeout(clearInFlight, IN_FLIGHT_MS);
  navigator.vibrate?.(15);
  void keepAwake();
}

function manual(choice: Choice) {
  send({ op: "manual", choice });
}

function reset() {
  if (!can("reset")) return;
  if (!confirm("票と進行を消して最初に戻します。よろしいですか？")) return;
  send({ op: "reset" });
}

/** スクリーンのPCが落ちて「オンラインに戻す」を押せないときに、サーバーの手動中を外す */
function releaseManual() {
  if (!view.value?.manualMode) return;
  const ok = confirm(
    "サーバーの手動モードを外し、止まっていた進行とスマホの投票を再開します。スクリーンがまだ手動モードなら、また手動に戻ります。よろしいですか？",
  );
  if (!ok) return;
  send({ op: "manualMode", on: false });
}

// リハ用：場面を指定して移動
const jumpStage = ref(1);
const jumpAttempt = ref(1);
const jumpAttemptCount = computed(
  () => cfg.value?.stages.find((s) => s.no === jumpStage.value)?.attempts.length ?? 1,
);
watch(cfg, (c) => {
  const first = c?.stages[0];
  if (c && first && !c.stages.some((s) => s.no === jumpStage.value)) jumpStage.value = first.no;
});
watch(jumpAttemptCount, (n) => {
  if (jumpAttempt.value > n) jumpAttempt.value = 1;
});

function jump() {
  if (!can("jump")) return;
  if (!confirm(`${jumpStage.value}番の${jumpAttempt.value}本目へ移動します。よろしいですか？`)) return;
  send({ op: "jump", stageNo: jumpStage.value, attemptNo: jumpAttempt.value });
}

// ---------- 表示 ----------

const PHASE_LABEL: Record<Phase, string> = {
  lobby: "ロビー",
  rules: "ルール説明",
  intro: "案内",
  playing: "再生中",
  prompt: "投票前",
  voting: "投票中",
  result: "結果",
  reveal: "答え合わせ",
  ending: "終了",
};

const phase = computed(() => view.value?.phase ?? null);
/** 場面の中にいるか（ロビー・ルール説明・終了では、場面・票・動画・答えを出さない） */
const inRound = computed(() => phase.value !== null && !["lobby", "rules", "ending"].includes(phase.value));
const remaining = computed(() => secondsLeft(view.value?.deadline ?? null, clock.now.value));
const attemptsInStage = computed(() => {
  const v = view.value;
  return cfg.value?.stages.find((s) => s.no === v?.stageNo)?.attempts.length ?? 0;
});

/** 票数。結果が出ていれば確定した数、そうでなければいまのラウンドの集計 */
const counts = computed(() => {
  const v = view.value;
  if (!v) return { anomaly: 0, normal: 0 };
  if ((v.phase === "result" || v.phase === "reveal") && v.outcome) {
    return { anomaly: v.outcome.anomaly, normal: v.outcome.normal };
  }
  if (tally.value && tally.value.roundId === v.roundId) {
    return { anomaly: tally.value.anomaly, normal: tally.value.normal };
  }
  return { anomaly: 0, normal: 0 };
});

const headline = computed(() => (view.value ? resultHeadline(view.value) : null));

/** 司会用の答え（いまの挑戦の動画） */
const answer = computed(() => {
  const v = view.value;
  if (!v || !cfg.value) return null;
  return attemptFor(cfg.value, v.stageNo, v.attemptNo);
});

const estimate = computed(() => {
  const v = view.value;
  const c = cfg.value;
  if (!v || !c) return null;
  const idx = c.stages.findIndex((s) => s.no === v.stageNo);
  return estimateEnd(
    {
      phase: v.phase,
      stageIdx: idx < 0 ? 0 : idx,
      startedAt: v.startedAt ?? null,
      endedAt: v.endedAt ?? null,
      roundStartedAt: v.roundStartedAt ?? null,
      rounds: v.rounds ?? [],
      outcome: v.outcome,
    },
    { timings: c.timings, stageCount: c.stages.length },
    clock.now.value,
  );
});

/** ミリ秒を m:ss にする */
function mmss(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

const statusText = computed(() => {
  if (status.value === "open") return "オンライン";
  if (status.value === "reconnecting") return "再接続中…";
  return "接続中…";
});
</script>

<template>
  <main class="admin">
    <header class="bar">
      <span class="logo">1484受診 司会</span>
      <span v-if="keyState === 'ok'" class="conn" :class="`conn-${status}`" role="status">{{ statusText }}</span>
    </header>

    <div v-if="keyState === 'missing'" class="gate">鍵が必要です</div>
    <div v-else-if="keyState === 'bad'" class="gate">鍵が違います</div>
    <div v-else-if="!cfg" class="gate">{{ loadFailed ? "サーバーにつながりません。再試行中…" : "読み込み中…" }}</div>
    <div v-else-if="!view" class="gate">接続中…</div>

    <template v-else>
      <!-- 操作 -->
      <section class="controls">
        <button type="button" class="btn next" :disabled="!can('next')" @click="send({ op: 'next' })">次へ</button>
        <div class="row">
          <button type="button" class="btn" :disabled="!can('close')" @click="send({ op: 'close' })">締め切り</button>
          <button type="button" class="btn" :disabled="!can('revote')" @click="send({ op: 'revote' })">再投票</button>
        </div>
        <div class="row">
          <button type="button" class="btn" :disabled="!can('startClock')" @click="send({ op: 'startClock' })">
            計測開始
          </button>
          <button type="button" class="btn" :disabled="!can('skip')" @click="send({ op: 'skip' })">スキップ</button>
        </div>
        <p class="sub-label">手動判定（ネット不調時。挙手の結果）</p>
        <div class="row">
          <button type="button" class="btn manual anomaly" :disabled="!can('manual')" @click="manual('anomaly')">
            {{ CHOICE_LABEL.anomaly }}
          </button>
          <button type="button" class="btn manual normal" :disabled="!can('manual')" @click="manual('normal')">
            {{ CHOICE_LABEL.normal }}
          </button>
        </div>
        <div v-if="view.manualMode" class="manual-banner" role="status">
          <p>スクリーンは手動モードです。進行はスクリーンのキーボードで行います。サーバーの進行とスマホの投票は止まっています</p>
          <!-- スクリーンのPCが落ちて「オンラインに戻す」を押せないときのため -->
          <button type="button" class="release" :disabled="status !== 'open'" @click="releaseManual">
            手動モードを解除（スクリーンが使えないとき）
          </button>
        </div>
        <p v-else class="note">スクリーンを手動モードにしてもここに案内が出ないときは、スクリーンの回線が切れています。挙手に切り替えたことを口頭で伝えてください</p>
      </section>
      <!-- 状態 -->
      <section class="card status-card">
        <div class="phase-row">
          <span class="phase" :class="`phase-${phase}`">{{ phase ? PHASE_LABEL[phase] : "" }}</span>
          <span v-if="phase === 'voting'" class="remaining">残り {{ remaining }} 秒</span>
        </div>
        <dl class="facts">
          <div v-if="inRound">
            <dt>場面</dt>
            <dd>{{ view.stageNo }}番 {{ view.stageTitle }}<small> ／ 全{{ view.totalStages }}場面</small></dd>
          </div>
          <div v-if="inRound">
            <dt>挑戦</dt>
            <dd>{{ view.attemptNo }}本目／{{ attemptsInStage }}本</dd>
          </div>
          <div v-if="view.revote > 0">
            <dt>再投票</dt>
            <dd>{{ view.revote }}回</dd>
          </div>
          <div>
            <dt>接続人数</dt>
            <dd>{{ presence }}人</dd>
          </div>
          <div v-if="inRound" class="votes">
            <dt>投票数</dt>
            <dd>
              <span class="v-anomaly">{{ CHOICE_LABEL.anomaly }} {{ counts.anomaly }}</span>・<span class="v-normal"
                >{{ CHOICE_LABEL.normal }} {{ counts.normal }}</span
              >・計 <strong>{{ counts.anomaly + counts.normal }}</strong>
            </dd>
          </div>
          <div v-if="inRound && view.file">
            <dt>動画</dt>
            <dd class="file">{{ view.file }}</dd>
          </div>
        </dl>
        <p v-if="headline" class="headline" :class="`tone-${headline.tone}`">
          {{ headline.head }} <small>{{ headline.sub }}</small>
        </p>
        <!-- 場面が変わったら閉じる（次の場面の答えをうっかり見ないように） -->
        <details v-if="inRound && answer" :key="view.roundId" class="answer">
          <summary>答え（司会用）</summary>
          <p>
            <strong :class="answer.isAnomaly ? 'v-anomaly' : 'v-normal'">{{
              CHOICE_LABEL[answer.isAnomaly ? "anomaly" : "normal"]
            }}</strong>
          </p>
          <p>{{ answer.answer }}</p>
        </details>
      </section>


      <!-- 時間（18章） -->
      <section class="card time-card">
        <p v-if="!estimate" class="untimed">未計測（計測開始を押してください）</p>
        <template v-else>
          <dl class="facts time">
            <div>
              <dt>経過</dt>
              <dd class="num">{{ mmss(estimate.elapsedMs) }}</dd>
            </div>
            <div>
              <dt>終了見込み</dt>
              <dd class="num" :class="{ over: estimate.overTarget }">{{ mmss(estimate.projectedMs) }}</dd>
            </div>
            <div>
              <dt>残りの場面</dt>
              <dd>{{ estimate.remainingStages }}</dd>
            </div>
            <div>
              <dt>やり直し</dt>
              <dd>{{ estimate.retries }}回</dd>
            </div>
          </dl>
          <p class="note">見込みは、これ以降やり直しがない前提（目安 {{ cfg.timings.targetMinutes }}分）</p>
        </template>
      </section>

      <details class="card rehearsal">
        <summary>リハ用</summary>
        <div class="jump">
          <label>
            場面
            <select v-model.number="jumpStage">
              <option v-for="s in cfg.stages" :key="s.no" :value="s.no">{{ s.no }}番 {{ s.title }}</option>
            </select>
          </label>
          <label>
            挑戦
            <select v-model.number="jumpAttempt">
              <option v-for="n in jumpAttemptCount" :key="n" :value="n">{{ n }}本目</option>
            </select>
          </label>
          <button type="button" class="btn small" :disabled="!can('jump')" @click="jump">場面を指定して移動</button>
        </div>
        <button type="button" class="btn small danger" :disabled="!can('reset')" @click="reset">リセット</button>
      </details>
    </template>
  </main>
</template>

<style scoped>
.admin {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  min-height: 100dvh;
  padding: max(12px, env(safe-area-inset-top)) max(14px, env(safe-area-inset-right))
    max(16px, env(safe-area-inset-bottom)) max(14px, env(safe-area-inset-left));
  gap: 12px;
}
p {
  margin: 0;
}

.bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 1rem;
}
.logo {
  font-weight: 900;
  letter-spacing: 0.04em;
  /* /screen の札と同じ、黒地に黄色の文字 */
  background: var(--black);
  color: var(--yellow);
  border-radius: 8px;
  padding: 2px 10px;
}
.conn {
  background: var(--black);
  color: var(--yellow);
  border-radius: 999px;
  padding: 4px 12px;
  font-size: 0.9rem;
}
.conn-connecting,
.conn-reconnecting {
  background: var(--red);
  color: var(--white);
}

.gate {
  flex: 1;
  display: grid;
  place-items: center;
  font-size: clamp(1.6rem, 8vw, 2.4rem);
  font-weight: 900;
  text-align: center;
}

.card {
  background: var(--white);
  border: 3px solid var(--black);
  border-radius: 14px;
  padding: 10px 14px;
}

.phase-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.phase {
  background: var(--black);
  color: var(--yellow);
  border-radius: 10px;
  padding: 2px 12px;
  font-size: 1.6rem;
  font-weight: 900;
}
.phase-voting {
  background: var(--red);
  color: var(--white);
}
.remaining {
  font-size: 1.5rem;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
}

.facts {
  margin: 0;
  display: grid;
  gap: 2px;
}
.facts > div {
  display: flex;
  gap: 10px;
  align-items: baseline;
}
.facts dt {
  flex: 0 0 5em;
  font-size: 0.85rem;
  color: #555;
}
.facts dd {
  margin: 0;
  font-size: 1.1rem;
}
.facts dd small {
  font-size: 0.8rem;
  color: #555;
}
.votes strong {
  font-size: 1.4rem;
  font-variant-numeric: tabular-nums;
}
.v-anomaly {
  color: var(--red);
}
.v-normal {
  color: var(--blue);
}
.file {
  font-family: ui-monospace, monospace;
  font-size: 0.95rem !important;
  word-break: break-all;
}
.headline {
  margin-top: 6px;
  font-size: 1.3rem;
  font-weight: 900;
}
.headline small {
  font-size: 0.95rem;
}
.headline.tone-bad {
  color: var(--red);
}
.answer {
  margin-top: 8px;
  border-top: 2px dashed #999;
  padding-top: 6px;
}
.answer summary {
  cursor: pointer;
  font-size: 0.95rem;
}
.answer p {
  margin-top: 4px;
  font-size: 1.05rem;
}

.untimed {
  font-size: 1.05rem;
}
.time {
  grid-template-columns: 1fr 1fr;
  column-gap: 8px;
}
.time > div {
  flex-direction: column;
  gap: 0;
}
.time dt {
  flex: none;
}
.time .num {
  font-size: 1.8rem;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
.over {
  color: var(--red);
}
.note {
  font-size: 0.85rem;
  font-weight: 700;
  margin-top: 4px;
}

.controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.btn {
  min-height: 64px;
  border: 3px solid var(--black);
  border-radius: 14px;
  background: var(--black);
  color: var(--yellow);
  font-size: 1.35rem;
  font-weight: 900;
  cursor: pointer;
  transition: transform 0.08s;
}
.btn:active:not(:disabled) {
  transform: scale(0.97);
}
.btn.next {
  min-height: 96px;
  font-size: 2rem;
}
.btn.manual {
  color: var(--white);
}
.btn.manual.anomaly {
  background: var(--red);
}
.btn.manual.normal {
  background: var(--blue);
}
/* 押せないときは灰色（半透明だと黄色と混ざって濁る）。手動判定の赤・青より優先する */
.btn:disabled,
.btn.manual:disabled {
  cursor: default;
  background: #d0d0d0;
  border-color: #a8a8a8;
  color: #888;
}
.sub-label {
  font-size: 0.9rem;
  margin-bottom: -4px;
}

.rehearsal summary {
  cursor: pointer;
  font-size: 1rem;
}
.jump {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: end;
  margin: 10px 0;
}
.jump label {
  display: flex;
  flex-direction: column;
  font-size: 0.85rem;
  gap: 2px;
}
.jump select {
  font: inherit;
  font-size: 1rem;
  padding: 6px;
  min-height: 44px;
}
.btn.small {
  min-height: 48px;
  font-size: 1rem;
  padding: 0 14px;
}
.btn.danger:not(:disabled) {
  background: var(--white);
  color: var(--red);
  border-color: var(--red);
}
.manual-banner {
  margin: 0;
  background: var(--red);
  color: var(--white);
  border-radius: 12px;
  padding: 10px 14px;
  font-size: 1.05rem;
  line-height: 1.5;
}
.manual-banner p {
  margin: 0 0 8px;
}
.release {
  width: 100%;
  border: 3px solid var(--white);
  border-radius: 10px;
  background: var(--black);
  color: var(--yellow);
  padding: 8px;
  font-weight: 900;
}
</style>
