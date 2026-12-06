<script setup lang="ts">
// 司会PCからスクリーンに映す画面（仕様書 3〜6章、19章）。1920×1080 の全画面が前提。
// 動画は司会PCで選んだフォルダからブラウザ内で再生する（ネットには上げない）。
// 動画ファイル名と答えの文字は、出してよい場面（reveal）以外では画面に出さない。
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import type { ServerMessage } from "../../shared/protocol";
import type { RoomView, StagesConfig } from "../../shared/types";
import QrCode from "../components/QrCode.vue";
import { forgetAdminKey, takeAdminKey } from "../lib/adminKey";
import { type ConnStatus, RoomConnection, wsUrl } from "../lib/connection";
import {
  activeCaptions,
  anomalyPercent,
  attemptFor,
  CHOICE_LABEL,
  checkFiles,
  judgementLines,
  playbackErrorText,
  resultHeadline,
  roundedPercents,
} from "../lib/screenLogic";
import { secondsLeft, useServerClock } from "../lib/serverClock";
import { useWakeLock } from "../lib/wakeLock";

// ---------- 鍵と設定 ----------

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

const conn = new RoomConnection({
  url: () => wsUrl({ role: "screen", key: key ?? "" }),
  onStatus: (s) => {
    if (s !== "open") clock.resetSamples();
    status.value = s;
  },
  onMessage: (msg: ServerMessage) => {
    if (msg.t === "state") {
      clock.sync(msg.view.serverNow);
      view.value = msg.view;
      // 動画が終わったことを送れないまま切れていたら、つながり直したときに送り直す
      if (msg.view.phase === "playing" && endedRound.value === msg.view.roundId) {
        conn.send({ t: "videoEnded", roundId: msg.view.roundId });
      }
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
  unloadVideo();
});

// ---------- 動画フォルダ ----------

const files = shallowRef<Map<string, File>>(new Map());
const fileCheck = computed(() => (cfg.value ? checkFiles(cfg.value, new Set(files.value.keys())) : null));
const folderInput = ref<HTMLInputElement | null>(null);

function pickFolder() {
  folderInput.value?.click();
}

function onFolderPicked(e: Event) {
  const input = e.target as HTMLInputElement;
  const map = new Map<string, File>();
  // ファイル名で引く（サブフォルダにあっても見つける。同じ名前は最初の物）
  for (const f of input.files ?? []) if (!map.has(f.name)) map.set(f.name, f);
  input.value = "";
  if (map.size === 0) return;
  files.value = map;
  void keepAwake();
}

// ---------- 動画の再生 ----------

const videoEl = ref<HTMLVideoElement | null>(null);
/** 動画を読み込んだラウンド。prompt・voting では、このラウンドの最終フレームを暗転して残す */
const loadedRound = ref<string | null>(null);
/** 最後まで再生し終えたラウンド */
const endedRound = ref<string | null>(null);
const videoError = ref<string | null>(null);
/** ブラウザが自動再生を止めた（ページを操作する前に再読み込みした場合など） */
const needsClick = ref(false);
const videoTime = ref(0);
let objectUrl: string | null = null;

function revokeUrl() {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
}

function unloadVideo() {
  const el = videoEl.value;
  if (el) {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
  revokeUrl();
  loadedRound.value = null;
  endedRound.value = null;
  videoError.value = null;
  needsClick.value = false;
  videoTime.value = 0;
}

function playVideo() {
  const el = videoEl.value;
  if (!el) return;
  el.play().then(
    () => (needsClick.value = false),
    (err: unknown) => {
      if (err instanceof DOMException && err.name === "NotAllowedError") needsClick.value = true;
    },
  );
}

function startVideo(v: RoomView) {
  const el = videoEl.value;
  // フォルダを選ぶまでは待つ。選んだら watch からもう一度呼ばれる
  if (!el || files.value.size === 0) return;
  unloadVideo();
  loadedRound.value = v.roundId;
  const file = v.file ? files.value.get(v.file) : undefined;
  if (!file) {
    videoError.value = playbackErrorText(v.stageNo, v.attemptNo);
    return;
  }
  objectUrl = URL.createObjectURL(file);
  el.src = objectUrl;
  // 再読み込みからの復帰でも、再生中だった動画は頭から流す（19章）
  el.currentTime = 0;
  playVideo();
}

function syncVideo() {
  const v = view.value;
  if (!v) return;
  if (v.phase === "playing") {
    // 読み込めなかったときは、フォルダを選び直したら読み込み直す
    if (loadedRound.value !== v.roundId || videoError.value !== null) startVideo(v);
  } else if (v.phase === "prompt" || v.phase === "voting" || v.phase === "result" || v.phase === "reveal") {
    // 司会が「次へ」で打ち切ったときは、その場面で止めて暗転する。
    // result・reveal でも外さない（票数不足の result から再投票すると、また最終フレームを暗転して出す）
    if (videoEl.value && !videoEl.value.paused) videoEl.value.pause();
    needsClick.value = false;
  } else if (loadedRound.value !== null || videoError.value !== null) {
    unloadVideo();
  }
}

watch([() => view.value?.phase, () => view.value?.roundId, files, videoEl], syncVideo);

function onVideoEnded() {
  const v = view.value;
  const round = loadedRound.value;
  if (!v || !round || round !== v.roundId) return;
  endedRound.value = round;
  if (v.phase === "playing") {
    conn.send({ t: "videoEnded", roundId: round });
    // 瞬断で届いていないことがある。接続を短い待ち時間で確かめ、だめならつなぎ直して送り直す
    conn.probe();
  }
}

function onVideoError() {
  const v = view.value;
  // src を外したときにも error が来ることがあるので、読み込み中の物だけ扱う
  if (!v || !videoEl.value?.getAttribute("src") || loadedRound.value !== v.roundId) return;
  videoError.value = playbackErrorText(v.stageNo, v.attemptNo);
}

function onTimeUpdate() {
  videoTime.value = videoEl.value?.currentTime ?? 0;
}

// ---------- 表示 ----------

const phase = computed(() => view.value?.phase ?? null);
const videoVisible = computed(
  () => phase.value === "playing" || phase.value === "prompt" || phase.value === "voting",
);
const voteUrl = `${location.origin}/vote`;
const voteUrlText = `${location.host}/vote`;

const captions = computed(() => {
  const v = view.value;
  if (!cfg.value || !v || v.phase !== "playing" || loadedRound.value !== v.roundId || videoError.value) return [];
  return activeCaptions(attemptFor(cfg.value, v.stageNo, v.attemptNo)?.captions, videoTime.value);
});

const remaining = computed(() => secondsLeft(view.value?.deadline ?? null, clock.now.value));

/** バーに使う票数。結果発表では確定した数、投票中はいまのラウンドの集計 */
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
const totalVotes = computed(() => counts.value.anomaly + counts.value.normal);
const barWidth = computed(() => anomalyPercent(counts.value.anomaly, counts.value.normal));
const percents = computed(() => roundedPercents(counts.value.anomaly, counts.value.normal));
/** 投票中にバーを出すか（showLiveBar が false なら締め切りまで隠す） */
const showLiveBar = computed(() => cfg.value?.showLiveBar !== false);

/** 数字をなめらかに目標値まで動かす */
function useCountUp(target: () => number, ms = 500) {
  const shown = ref(target());
  let raf = 0;
  watch(target, (to) => {
    cancelAnimationFrame(raf);
    const from = shown.value;
    const start = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / ms);
      shown.value = Math.round(from + (to - from) * k);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  });
  onBeforeUnmount(() => cancelAnimationFrame(raf));
  return shown;
}
const shownAnomaly = useCountUp(() => percents.value.anomaly);
const shownNormal = useCountUp(() => percents.value.normal);
const shownTotal = useCountUp(() => totalVotes.value);

const headline = computed(() => (view.value ? resultHeadline(view.value) : null));
const judgement = computed(() => (view.value ? judgementLines(view.value) : null));
/** 手動判定は票数でなく挙手なので、バーは出さない */
/** 票数不足は判定していないので、判定したように見えるバーは出さない */
const showResultBar = computed(() => {
  const o = view.value?.outcome;
  return !!o && !o.manual && o.kind !== "insufficient";
});

const statusText = computed(() => {
  if (status.value === "open") return "オンライン";
  if (status.value === "reconnecting") return "再接続中…";
  return "接続中…";
});
</script>

<template>
  <main class="screen">
    <div v-if="keyState === 'missing'" class="gate">鍵が必要です</div>
    <div v-else-if="keyState === 'bad'" class="gate">鍵が違います</div>
    <div v-else-if="!cfg" class="gate">{{ loadFailed ? "サーバーにつながりません。再試行中…" : "読み込み中…" }}</div>

    <div v-else class="stage" :class="phase ? `is-${phase}` : 'is-loading'">
      <!-- 動画は場面が変わっても同じ要素を使い、最終フレームを暗転して残す -->
      <video
        v-show="videoVisible"
        ref="videoEl"
        class="video"
        playsinline
        preload="auto"
        @ended="onVideoEnded"
        @error="onVideoError"
        @timeupdate="onTimeUpdate"
      />

      <!-- ロビー（接続前もタイトルを出しておく） -->
      <template v-if="phase === 'lobby' || !view">
        <img class="bg" src="/title.png" alt="" />
        <div class="lobby-note">
          <p class="lobby-rule">異変があっても、なくても、<br />毎回どちらかに投票</p>
          <p class="lobby-count">参加 <strong>{{ presence }}</strong> 人</p>
          <p v-if="cfg.wifi" class="lobby-wifi">Wi‑Fi {{ cfg.wifi.ssid }} ／ {{ cfg.wifi.password }}</p>
        </div>
        <div class="lobby-qr">
          <div class="qr-box"><QrCode :value="voteUrl" /></div>
          <p class="qr-url">{{ voteUrlText }}</p>
        </div>
      </template>

      <template v-else-if="phase === 'rules'">
        <img class="bg" src="/rules.png" alt="" />
      </template>

      <!-- 案内板 -->
      <div v-else-if="phase === 'intro'" class="center">
        <p v-if="view.isRetry" class="retry">{{ view.stageNo }}番に戻された…</p>
        <div class="sign big-sign">
          <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
          <span class="sign-title">{{ view.stageTitle }}</span>
        </div>
        <p v-if="view.isRetry" class="sub">{{ view.attemptNo }}本目</p>
      </div>

      <template v-else-if="phase === 'playing'">
        <div v-if="captions.length" class="captions">
          <p v-for="(c, i) in captions" :key="i">{{ c.text }}</p>
        </div>
        <div v-if="files.size === 0" class="notice">
          <p>動画フォルダを選んでください</p>
          <button type="button" class="pick" @click="pickFolder">フォルダを選ぶ</button>
        </div>
        <div v-else-if="videoError" class="notice error" role="alert">
          <p>{{ videoError }}</p>
          <p class="notice-sub">「次へ」で投票に進むか、「スキップ」で次の場面へ</p>
          <button type="button" class="pick" @click="pickFolder">フォルダを選び直す</button>
        </div>
        <button v-else-if="needsClick" type="button" class="notice click" @click="playVideo">
          クリックすると再生します
        </button>
      </template>

      <div v-else-if="phase === 'prompt'" class="dim center">
        <p class="question"><span class="q-anomaly">異変あり？</span> <span class="q-normal">異変なし？</span></p>
      </div>

      <div v-else-if="phase === 'voting'" class="dim center voting">
        <div class="sign small-sign">
          <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
          <span class="sign-title">{{ view.stageTitle }}</span>
          <span v-if="view.revote > 0" class="sign-tag">再投票</span>
        </div>
        <p class="countdown" :class="{ hurry: remaining <= 5 }">{{ remaining }}</p>
        <div v-if="showLiveBar" class="tug">
          <div class="tug-track">
            <div class="tug-anomaly" :style="{ width: `${barWidth}%` }" />
            <div class="tug-mid" />
          </div>
          <div class="tug-labels">
            <span class="l-anomaly">{{ CHOICE_LABEL.anomaly }} {{ shownAnomaly }}%</span>
            <span class="l-normal">{{ shownNormal }}% {{ CHOICE_LABEL.normal }}</span>
          </div>
        </div>
        <p class="votes">投票 <strong>{{ shownTotal }}</strong> 人</p>
      </div>

      <div v-else-if="phase === 'result' && headline" class="center result" :class="`tone-${headline.tone}`">
        <div class="sign small-sign">
          <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
          <span class="sign-title">{{ view.stageTitle }}</span>
        </div>
        <p class="head">{{ headline.head }}</p>
        <p class="sub">{{ headline.sub }}</p>
        <div v-if="showResultBar && totalVotes > 0" class="tug">
          <div class="tug-track">
            <div class="tug-anomaly" :style="{ width: `${barWidth}%` }" />
            <div class="tug-mid" />
          </div>
          <div class="tug-labels">
            <span class="l-anomaly">{{ CHOICE_LABEL.anomaly }} {{ shownAnomaly }}%（{{ counts.anomaly }}）</span>
            <span class="l-normal">（{{ counts.normal }}）{{ shownNormal }}% {{ CHOICE_LABEL.normal }}</span>
          </div>
        </div>
        <p v-if="judgement" class="judge">
          {{ judgement.venue }}<template v-if="judgement.truth"> ／ {{ judgement.truth }}</template>
        </p>
      </div>

      <div v-else-if="phase === 'reveal'" class="center reveal">
        <div class="sign small-sign">
          <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
          <span class="sign-title">{{ view.stageTitle }}</span>
        </div>
        <p class="label">正解</p>
        <p class="answer">{{ view.answer?.text ?? "" }}</p>
      </div>

      <div v-else-if="phase === 'ending'" class="center ending">
        <img class="ending-title" src="/title.png" alt="" />
        <p class="head">全ステージクリア</p>
      </div>

      <!-- 進行中も隅にQRを出し続ける -->
      <div v-if="view && phase !== 'lobby'" class="corner-qr">
        <div class="qr-box"><QrCode :value="voteUrl" /></div>
        <p>参加 {{ presence }}人</p>
      </div>

      <!-- 隅：接続状態と動画フォルダ -->
      <div class="corner-left">
        <span class="conn" :class="`conn-${status}`" role="status">{{ statusText }}</span>
        <template v-if="phase === 'lobby' || !view || files.size === 0">
          <button type="button" class="pick small" @click="pickFolder">
            {{ files.size === 0 ? "動画フォルダを選ぶ" : "選び直す" }}
          </button>
          <span v-if="fileCheck && files.size > 0" class="files" :class="{ ok: fileCheck.ok }">
            <template v-if="fileCheck.ok">動画 {{ fileCheck.found }}/{{ fileCheck.total }} ✓</template>
            <template v-else>
              <span v-for="s in fileCheck.stages" :key="s.stageNo" class="file-stage" :class="{ ok: s.ok }">
                {{ s.stageNo }}番
                <span v-for="m in s.marks" :key="m.label" :class="m.ok ? 'm-ok' : 'm-ng'">{{ m.label }}</span>
                {{ s.ok ? "✓" : "✗" }}
              </span>
            </template>
          </span>
          <!-- ファイル名から答えが分かるので、折りたたみを開いたときだけ出す -->
          <details v-if="fileCheck && files.size > 0 && !fileCheck.ok" class="file-detail">
            <summary>詳細</summary>
            <ul>
              <template v-for="s in fileCheck.stages" :key="s.stageNo">
                <li v-for="m in s.marks.filter((x) => !x.ok)" :key="m.label">{{ s.stageNo }}番{{ m.label }}：{{ m.file }} がありません</li>
              </template>
            </ul>
          </details>
        </template>
      </div>

      <input
        ref="folderInput"
        class="hidden-input"
        type="file"
        webkitdirectory
        multiple
        @change="onFolderPicked"
      />
    </div>
  </main>
</template>

<style scoped>
/* 画面いっぱいに 16:9 の枠を取り、中の大きさはすべて枠の幅（cqw）で決める。1cqw ＝ 1920px のとき 19.2px */
.screen {
  position: fixed;
  inset: 0;
  display: grid;
  place-items: center;
  background: var(--black);
  overflow: hidden;
  cursor: default;
}
.gate {
  color: var(--yellow);
  font-size: 4vw;
  font-weight: 900;
}
.stage {
  position: relative;
  width: min(100vw, calc(100vh * 16 / 9));
  height: min(100vh, calc(100vw * 9 / 16));
  container-type: size;
  background: var(--yellow);
  overflow: hidden;
}
.stage.is-playing,
.stage.is-prompt,
.stage.is-voting {
  background: var(--black);
}
.bg,
.video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 2cqw;
  text-align: center;
  padding: 4cqw 6cqw;
}
p {
  margin: 0;
}

/* ロビー：タイトル画像の人物と「1484」を隠さないよう、下の左右の余白に置く */
.lobby-note {
  position: absolute;
  left: 2cqw;
  bottom: 2cqw;
  width: 31cqw;
  display: flex;
  flex-direction: column;
  gap: 0.8cqw;
}
.lobby-rule {
  background: var(--black);
  color: var(--yellow);
  border-radius: 1cqw;
  padding: 1cqw 1.4cqw;
  font-size: 1.9cqw;
  line-height: 1.4;
  white-space: nowrap;
}
.lobby-count {
  font-size: 1.8cqw;
}
.lobby-count strong {
  font-size: 3cqw;
}
.lobby-wifi {
  font-size: 1.3cqw;
}
.lobby-qr {
  position: absolute;
  right: 2cqw;
  bottom: 1.5cqw;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.4cqw;
}
.lobby-qr .qr-box {
  width: 14cqw;
  height: 14cqw;
}
.qr-box {
  background: var(--white);
  border-radius: 0.6cqw;
  overflow: hidden;
}
.qr-url {
  background: var(--white);
  border-radius: 0.4cqw;
  padding: 0.2cqw 0.8cqw;
  font-size: 1.2cqw;
}

/* 進行中の隅のQR */
.corner-qr {
  position: absolute;
  top: 1.2cqw;
  right: 1.2cqw;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.3cqw;
  font-size: 1cqw;
}
.corner-qr .qr-box {
  width: 6.5cqw;
  height: 6.5cqw;
}
.corner-qr p {
  background: var(--white);
  border-radius: 0.3cqw;
  padding: 0.1cqw 0.5cqw;
}

.corner-left {
  position: absolute;
  top: 1cqw;
  left: 1cqw;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.6cqw;
  max-width: 70cqw;
  font-size: 1cqw;
}
.conn {
  border-radius: 999px;
  padding: 0.2cqw 0.8cqw;
  background: var(--black);
  color: var(--yellow);
}
.conn-open {
  opacity: 0.6;
}
.conn-reconnecting,
.conn-connecting {
  background: var(--red);
  color: var(--white);
  font-size: 1.6cqw;
}
.pick {
  border: 0.2cqw solid var(--black);
  border-radius: 0.6cqw;
  background: var(--white);
  padding: 0.6cqw 1.4cqw;
  font-size: 1.6cqw;
  font-weight: 900;
  cursor: pointer;
}
.pick.small {
  font-size: 1cqw;
  padding: 0.2cqw 0.8cqw;
}
.files {
  background: var(--black);
  color: var(--white);
  border-radius: 0.4cqw;
  padding: 0.2cqw 0.8cqw;
  display: flex;
  gap: 0.8cqw;
}
.files.ok {
  color: var(--yellow);
}
.file-stage .m-ng {
  color: var(--red);
  text-decoration: line-through;
}
.file-stage:not(.ok) {
  color: #ff8a80;
}
.file-detail {
  background: var(--white);
  border-radius: 0.4cqw;
  padding: 0.2cqw 0.8cqw;
}
.file-detail ul {
  margin: 0.4cqw 0 0;
  padding-left: 1.2cqw;
}
.hidden-input {
  display: none;
}

/* 案内板 */
.sign {
  display: inline-flex;
  align-items: center;
  gap: 1.5cqw;
  background: var(--black);
  color: var(--white);
  border-radius: 1.4cqw;
  padding: 1cqw 3cqw;
}
.sign-no {
  color: var(--yellow);
  font-weight: 900;
  line-height: 1;
}
.sign-title {
  font-weight: 900;
}
.big-sign .sign-no {
  font-size: 14cqw;
}
.big-sign .sign-no small {
  font-size: 5cqw;
}
.big-sign .sign-title {
  font-size: 7cqw;
}
.small-sign {
  padding: 0.5cqw 2cqw;
}
.small-sign .sign-no {
  font-size: 4cqw;
}
.small-sign .sign-no small {
  font-size: 2cqw;
}
.small-sign .sign-title {
  font-size: 2.6cqw;
}
.sign-tag {
  font-size: 1.8cqw;
  color: var(--yellow);
  border: 0.15cqw solid var(--yellow);
  border-radius: 999px;
  padding: 0.1cqw 1cqw;
}
.retry {
  font-size: 6cqw;
  color: var(--red);
  font-weight: 900;
}
.sub {
  font-size: 3cqw;
}

/* 再生中 */
.captions {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 5cqw;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.5cqw;
}
.captions p {
  background: rgba(0, 0, 0, 0.75);
  color: var(--white);
  font-size: 3.2cqw;
  padding: 0.4cqw 1.6cqw;
  border-radius: 0.6cqw;
}
.notice {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  background: var(--yellow);
  color: var(--black);
  border: 0.4cqw solid var(--black);
  border-radius: 1.4cqw;
  padding: 2cqw 4cqw;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1.2cqw;
  font-size: 3.4cqw;
  font-weight: 900;
  white-space: nowrap;
}
.notice.error {
  background: var(--white);
  border-color: var(--red);
  color: var(--red);
}
.notice-sub {
  font-size: 1.8cqw;
  color: var(--black);
}
.notice.click {
  cursor: pointer;
  font: inherit;
  font-size: 3.4cqw;
}

/* 暗転 */
.dim {
  background: rgba(0, 0, 0, 0.82);
  color: var(--white);
}
.question {
  font-size: 7cqw;
  font-weight: 900;
}
.q-anomaly {
  color: #ff5a4f;
}
.q-normal {
  color: #5c9bff;
}
.voting {
  gap: 1.5cqw;
}
.countdown {
  font-size: 12cqw;
  font-weight: 900;
  line-height: 1;
  color: var(--yellow);
  font-variant-numeric: tabular-nums;
}
.countdown.hurry {
  color: #ff5a4f;
}
.votes {
  font-size: 3cqw;
}
.votes strong {
  font-size: 4.5cqw;
  font-variant-numeric: tabular-nums;
}

/* 綱引きバー：左が異変あり（赤）、右が異変なし（青） */
.tug {
  width: 80cqw;
  display: flex;
  flex-direction: column;
  gap: 0.8cqw;
}
.tug-track {
  position: relative;
  height: 5cqw;
  border-radius: 999px;
  overflow: hidden;
  background: var(--blue);
  border: 0.35cqw solid var(--white);
}
.tug-anomaly {
  height: 100%;
  background: var(--red);
  transition: width 0.6s cubic-bezier(0.2, 0.8, 0.2, 1);
}
.tug-mid {
  position: absolute;
  left: 50%;
  top: -10%;
  bottom: -10%;
  width: 0.35cqw;
  transform: translateX(-50%);
  background: var(--white);
}
.tug-labels {
  display: flex;
  justify-content: space-between;
  font-size: 3cqw;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
}
.l-anomaly {
  color: #ff5a4f;
}
.l-normal {
  color: #5c9bff;
}
.result .tug-track {
  border-color: var(--black);
}
.result .tug-mid {
  background: var(--black);
}
.result .l-anomaly {
  color: var(--red);
}
.result .l-normal {
  color: var(--blue);
}

/* 結果 */
.head {
  font-size: 8cqw;
  font-weight: 900;
  line-height: 1.15;
}
.tone-bad .head {
  color: var(--red);
}
.judge {
  font-size: 2.4cqw;
}
.reveal .label {
  background: var(--black);
  color: var(--yellow);
  border-radius: 999px;
  padding: 0.4cqw 3cqw;
  font-size: 3cqw;
}
.reveal .answer {
  font-size: 5.5cqw;
  font-weight: 900;
  line-height: 1.3;
}
.ending-title {
  width: 55cqw;
}
</style>
