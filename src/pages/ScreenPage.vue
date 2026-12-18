<script setup lang="ts">
// 司会PCからスクリーンに映す画面（仕様書 3〜6章、19章）。1920×1080 の全画面が前提。
// 動画は司会PCで選んだフォルダからブラウザ内で再生する（ネットには上げない）。
// 動画ファイル名と答えの文字は、出してよい場面（reveal）以外では画面に出さない。
// キーボードで司会の操作ができる（8章）。回線が使えないときは手動モードで、サーバーなしで最後まで進める（19章）。
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { BgmPlayer, bgmGain, bgmTransition, findBgmName } from "../lib/bgm";
import { allowedOps } from "../../shared/ops";
import type { ServerMessage } from "../../shared/protocol";
import type { Command, GameState, RoomView, StagesConfig } from "../../shared/types";
import SevenSeg from "../components/SevenSeg.vue";
import CountdownRing from "../components/CountdownRing.vue";
import QrCode from "../components/QrCode.vue";
import StageTrack from "../components/StageTrack.vue";
import { forgetAdminKey, takeAdminKey } from "../lib/adminKey";
import { type ConnStatus, RoomConnection, wsUrl } from "../lib/connection";
import {
  clearManualState,
  loadManualState,
  loadStagesCache,
  ManualGame,
  saveStagesCache,
  stateFromView,
} from "../lib/manualGame";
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
import { endingImageUrl } from "../lib/endingImage";
import { registerOfflineCache } from "../lib/offline";
import { secondsLeft, useServerClock } from "../lib/serverClock";
import { fetchStages, InvalidAdminKeyError } from "../lib/stagesClient";
import { installAudioUnlock, playCues, playVideoSample, setSoundMuted, setSoundVolume, unlockAudio } from "../lib/sound";
import { type CueMemo, cuesForView, tickForRemaining } from "../lib/soundCues";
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
    const loaded = await fetchStages(key);
    // 回線が切れて再読み込みしても、手動モードで最後まで進められるように残しておく（19章）
    saveStagesCache(loaded);
    ready(loaded);
  } catch (err) {
    if (err instanceof InvalidAdminKeyError) {
      forgetAdminKey();
      keyState.value = "bad";
      return;
    }
    // サーバーにつながらない。前に取得した設定があれば、それで始める（手動モードで進められる）
    const cached = loadStagesCache();
    if (cached) {
      ready(cached);
      return;
    }
    loadFailed.value = true;
    loadTimer = setTimeout(loadStages, 3000);
  }
}

function ready(loaded: StagesConfig) {
  cfg.value = loaded;
  keyState.value = "ok";
  loadFailed.value = false;
  // 回線が全く無くても再読み込みで開けるよう、画面のファイルを手元に残す（19章）。鍵が通ってから登録する
  registerOfflineCache();
  // 手動モードの途中で再読み込みした場合は、手動のまま続ける
  const saved = loadManualState();
  if (saved && isStale(saved)) {
    // リハで切り替えたまま閉じた物が、本番に残らないようにする
    clearManualState();
  } else if (saved) {
    // 手動のまま再開すると、サーバーの進行とスマホの投票も止める。リハの残りで本番を止めないよう確かめる
    const resume = confirm("手動モードの続きがあります。手動モードのまま再開しますか？（キャンセルすると捨ててオンラインで始めます）");
    if (resume) startManual(saved);
    else clearManualState();
  }
  conn.start();
}

// ---------- 接続 ----------

/** サーバーから届いた状態 */
const serverView = shallowRef<RoomView | null>(null);
const tally = shallowRef<{ roundId: string; anomaly: number; normal: number } | null>(null);
const presence = ref(0);
const status = ref<ConnStatus>("connecting");
const clock = useServerClock();

const conn = new RoomConnection({
  url: () => wsUrl({ role: "screen", key: key ?? "" }),
  onStatus: (s) => {
    if (s !== "open") clock.resetSamples();
    // つなぎ直したら、手動中かどうかをもう一度伝える
    if (s === "open") syncedRev = null;
    status.value = s;
  },
  onMessage: (msg: ServerMessage) => {
    if (msg.t === "state") {
      clock.sync(msg.view.serverNow);
      serverView.value = msg.view;
      syncManualFlag(msg.view);
      // 手動モードの間は、サーバーの状態で表示を上書きしない（19章）
      if (manual.value) return;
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
  manual.value?.stop();
  if (loadTimer) clearTimeout(loadTimer);
  unloadVideo();
});

// ---------- 手動モード ----------

/** 手動中かどうかを最後に伝えた rev（同じ状態に何度も送らない） */
let syncedRev: number | null = null;
/** 「オンラインに戻す」を押したので、サーバーの手動中を外したい */
let releasing = false;

/**
 * サーバーに、このスクリーンが手動中かどうかを伝える。サーバーは手動中なら進行・票・/admin の操作を止め、
 * スマホに「挙手で参加」を出す。rev が古くて捨てられたら次の state で送り直す。
 * 手動でないスクリーンは、自分から外しには行かない（/screen が2つ開いていても取り合いにならないように）。
 * 外すのは「オンラインに戻す」を押したときと、/admin の解除ボタンだけ
 */
function syncManualFlag(v: RoomView | null) {
  if (!v || status.value !== "open") return;
  const want = manual.value !== null ? true : releasing ? false : null;
  if (want === null) return;
  if (v.manualMode === want) {
    if (!want) releasing = false;
    return;
  }
  if (syncedRev === v.rev) return;
  if (conn.send({ t: "command", rev: v.rev, command: { op: "manualMode", on: want } })) syncedRev = v.rev;
}

/** 保存した手動の進行を使う期限。これより前に最後に動いた物は、リハの残りとみなして捨てる */
const MANUAL_STALE_MS = 6 * 60 * 60 * 1000;
function isStale(state: GameState): boolean {
  const last = Math.max(state.endedAt ?? 0, state.roundStartedAt ?? 0, state.startedAt ?? 0, state.deadline ?? 0);
  return last > 0 && Date.now() - last > MANUAL_STALE_MS;
}

/** 手動モードの進行。null ならオンライン（サーバーの状態で進む） */
const manual = shallowRef<ManualGame | null>(null);
const manualView = shallowRef<RoomView | null>(null);
/** 画面に出す状態 */
const view = computed<RoomView | null>(() => (manual.value ? manualView.value : serverView.value));

function startManual(state: GameState): ManualGame | null {
  if (!cfg.value) return null;
  manual.value?.stop();
  const game: ManualGame = new ManualGame(cfg.value, state, {
    onChange: () => (manualView.value = game.view()),
  });
  try {
    manualView.value = game.view();
  } catch {
    // 保存した進行が今の stages.json と合わない（場面の数が変わったなど）。捨ててオンラインで続ける
    game.stop();
    clearManualState();
    return null;
  }
  manual.value = game;
  return game;
}

function enterManual() {
  if (manual.value || !cfg.value) return;
  const ok = confirm(
    "手動モードに切り替えます。この回は最後まで手動（挙手と ← ／ →）で進めます。スマホの票は使いません。よろしいですか？",
  );
  if (!ok) return;
  // 切り替えた時点のサーバーの状態から続ける。一度もつながっていなければ最初から
  const from = serverView.value;
  const game = startManual(stateFromView(from, cfg.value, clock.serverNow(), Date.now()));
  syncManualFlag(serverView.value);
  const now = manualView.value;
  if (!game || !from || !now) return;
  // 手動のラウンドIDはサーバーと別に振り直すので、読み込み済みの動画をそのまま引き継ぐ（頭から流し直さない）
  const wasLoaded = loadedRound.value === from.roundId;
  const wasEnded = endedRound.value === from.roundId;
  if (wasLoaded) loadedRound.value = now.roundId;
  if (wasEnded) {
    endedRound.value = now.roundId;
    // 動画は終わったのに videoEnded が届かないまま切れていた場合は、ここで投票へ進める
    if (now.phase === "playing") game.videoEnded(now.roundId);
  }
}

function backToOnline() {
  if (!manual.value) return;
  const ok = confirm("手動の進行を捨てて、サーバーの状態から続けます。よろしいですか？（リハ用）");
  if (!ok) return;
  manual.value.stop();
  clearManualState();
  // 手動のラウンドID（r1, r2…）がサーバーの物と重なることがあるので、読み込んだ動画を外してから戻す
  unloadVideo();
  manual.value = null;
  manualView.value = null;
  syncedRev = null;
  releasing = true;
  syncManualFlag(serverView.value);
}

// ---------- キーボード操作（8章） ----------

/** M キーで効果音を消す（17章） */
const muted = ref(false);
/** 押したキーの確認表示 */
const keyFlash = ref<{ text: string; ok: boolean } | null>(null);
let flashTimer: ReturnType<typeof setTimeout> | null = null;

function flash(text: string, ok: boolean) {
  keyFlash.value = { text, ok };
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => (keyFlash.value = null), 1500);
}

/** キーの物理的な位置（e.code）で引く。日本語入力がオンでも効くように */
const KEY_COMMANDS: Record<string, { command: Command; label: string }> = {
  KeyT: { command: { op: "startClock" }, label: "計測開始" },
  Space: { command: { op: "next" }, label: "次へ" },
  Enter: { command: { op: "close" }, label: "締め切り" },
  NumpadEnter: { command: { op: "close" }, label: "締め切り" },
  KeyR: { command: { op: "revote" }, label: "再投票" },
  KeyN: { command: { op: "skip" }, label: "スキップ" },
  ArrowLeft: { command: { op: "manual", choice: "anomaly" }, label: "判定：異変あり" },
  ArrowRight: { command: { op: "manual", choice: "normal" }, label: "判定：異変なし" },
};

/** 連打で2つ進まないよう、同じ操作を続けて押したらこの間隔まで無視する（Space の2度押しで答え合わせが消えるなど） */
const KEY_COOLDOWN_MS = 600;
let lastCommand: { op: string; at: number } | null = null;

function sendCommand(command: Command, label: string) {
  const v = view.value;
  // ← ／ → は、判定が出たあとの result では効かせない（プレゼン用リモコンや押し間違いで判定が書き換わらないように）
  if (command.op === "manual" && v?.phase === "result" && v.outcome && v.outcome.kind !== "insufficient") {
    flash(`${label}（判定が出たあとは /admin から）`, false);
    return;
  }
  const game = manual.value;
  const sv = serverView.value;
  const usable = game ? !!v && allowedOps(v).has(command.op) : !!sv && status.value === "open" && allowedOps(sv).has(command.op);
  if (!usable) {
    flash(`${label}（いまは効きません）`, false);
    return;
  }
  // 連打の抑止は、実際に進める操作にだけかける
  const t = performance.now();
  if (lastCommand && lastCommand.op === command.op && t - lastCommand.at < KEY_COOLDOWN_MS) {
    flash(`${label}（続けて押したので無視しました）`, false);
    return;
  }
  if (game) {
    const ok = game.command(command);
    if (ok) lastCommand = { op: command.op, at: t };
    flash(ok ? label : `${label}（いまは効きません）`, ok);
    return;
  }
  if (!sv) return;
  const sent = conn.send({ t: "command", rev: sv.rev, command });
  if (sent) lastCommand = { op: command.op, at: t };
  flash(sent ? label : `${label}（送れませんでした）`, sent);
}

function onKeyDown(e: KeyboardEvent) {
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || !cfg.value) return;
  const target = e.target as HTMLElement | null;
  if (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
  const key = e.code;
  // QRの大きな表示が開いている間は、どのキーでも閉じるだけにする（裏で進行が進まないように）
  if (qrOpen.value) {
    qrOpen.value = false;
    e.preventDefault();
    return;
  }
  if (key === "KeyQ") {
    qrOpen.value = true;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    return;
  }
  const entry = KEY_COMMANDS[key];
  if (entry && key === "Space" && needsClick.value && view.value?.phase === "playing") {
    // 自動再生が止められているときの Space は「再生」にする（動画を見せずに投票へ進まないように）
    playVideo();
  } else if (entry) {
    sendCommand(entry.command, entry.label);
  } else if (key === "KeyM") {
    muted.value = !muted.value;
    flash(muted.value ? "効果音を消しました" : "効果音を戻しました", true);
  } else if (key === "KeyH") {
    enterManual();
  } else if (key === "KeyB") {
    toggleBgm();
  } else if (key === "ArrowUp" || key === "ArrowDown") {
    bgm.setBase(bgm.base + (key === "ArrowUp" ? 0.1 : -0.1));
    flash(`BGM 音量 ${Math.round(bgm.base * 100)}%`, true);
  } else {
    return;
  }
  // Space でのスクロールや、フォーカスのあるボタンが押されるのを止める
  e.preventDefault();
  (document.activeElement as HTMLElement | null)?.blur?.();
}

onMounted(() => window.addEventListener("keydown", onKeyDown));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeyDown);
  if (flashTimer) clearTimeout(flashTimer);
});

// ---------- 動画フォルダ ----------

const files = shallowRef<Map<string, File>>(new Map());
const fileCheck = computed(() => (cfg.value ? checkFiles(cfg.value, new Set(files.value.keys())) : null));
const folderInput = ref<HTMLInputElement | null>(null);

function pickFolder() {
  // 最初の操作で音の準備をする（ブラウザは操作前の音を止めるため。17章）
  unlockAudio();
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
  loadBgm(map);
}

// ---------- BGM（17章） ----------
// フォルダの bgm.mp3 などを通しで流し、動画の再生中だけ小さくする。いつ流すかは bgm.ts の純粋関数で決める

const bgm = new BgmPlayer();
const bgmHas = ref(false);
const bgmOn = ref(false);
bgm.onChange = () => {
  bgmHas.value = bgm.hasFile;
  bgmOn.value = bgm.playing;
};
onBeforeUnmount(() => bgm.dispose());

function loadBgm(map: Map<string, File>) {
  const name = findBgmName(map.keys());
  // 流れている途中でフォルダを選び直したら、同じ位置から続ける
  const wasAt = bgm.playing ? bgm.position : null;
  const saved = bgm.saved();
  bgm.setFile(name ? (map.get(name) ?? null) : null);
  if (!name) return;
  const p = view.value?.phase ?? null;
  bgm.setGain(bgmGain(p));
  if (wasAt !== null) void bgm.play(wasAt);
  // 本番中に再読み込みした：前に流れていたら続きから（フォルダを選ぶ操作のあとなので鳴らせる）
  else if (saved?.on && p !== null && p !== "lobby") void bgm.play(saved.pos);
}

async function toggleBgm() {
  if (!bgm.hasFile) {
    flash("BGMがありません（フォルダに bgm.mp3 を入れる）", false);
  } else if (bgm.playing) {
    bgm.stop(false);
    flash("BGMを止めました", true);
  } else {
    const ok = await bgm.play();
    flash(ok ? "BGMを流しました" : "BGMを流せませんでした", ok);
  }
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
  if (manual.value) {
    manual.value.videoEnded(round);
    return;
  }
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
watch(phase, (next, prev) => {
  bgm.setGain(bgmGain(next));
  const t = bgmTransition(prev ?? null, next);
  if (t === "start" && bgm.hasFile && !bgm.playing) void bgm.play(0);
  else if (t === "stop") bgm.stop(true);
});
const videoVisible = computed(
  () => phase.value === "playing" || phase.value === "prompt" || phase.value === "voting",
);
const voteUrl = `${location.origin}/vote`;
/** QRを画面いっぱいに出す小窓（「QRコード」ボタン、隅のQRのクリック、Q キーで開く。どのキー・クリックでも閉じる） */
const qrOpen = ref(false);
const voteUrlText = `${location.host}/vote`;

const captions = computed(() => {
  const v = view.value;
  if (!cfg.value || !v || v.phase !== "playing" || loadedRound.value !== v.roundId || videoError.value) return [];
  return activeCaptions(attemptFor(cfg.value, v.stageNo, v.attemptNo)?.captions, videoTime.value);
});

// 手動モードの締め切りはこの PC の時計で決めるので、ずれの補正をしない
const remaining = computed(() => {
  const serverTime = clock.now.value; // 200ms ごとに更新される
  return secondsLeft(view.value?.deadline ?? null, manual.value ? Date.now() : serverTime);
});

/** バーに使う票数。結果発表では確定した数、投票中はいまのラウンドの集計 */
const counts = computed(() => {
  const v = view.value;
  if (!v) return { anomaly: 0, normal: 0 };
  if ((v.phase === "result" || v.phase === "reveal") && v.outcome) {
    return { anomaly: v.outcome.anomaly, normal: v.outcome.normal };
  }
  if (!manual.value && tally.value && tally.value.roundId === v.roundId) {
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

const headline = computed(() => {
  const v = view.value;
  if (!v) return null;
  // 手動モードは挙手なので、票数不足ではなく「挙手で判定」を出す
  if (manual.value && v.phase === "result" && v.outcome?.kind === "insufficient") {
    return { head: "挙手で判定します", sub: "異変あり？ 異変なし？", tone: "neutral" as const };
  }
  return resultHeadline(v);
});
const judgement = computed(() => (view.value ? judgementLines(view.value) : null));
/** 手動判定は票数でなく挙手なので、バーは出さない。票数不足は判定していないので、判定したように見えるバーは出さない */
const showResultBar = computed(() => {
  const o = view.value?.outcome;
  return !!o && !o.manual && o.kind !== "insufficient";
});

const statusText = computed(() => {
  if (status.value === "open") return "オンライン";
  if (status.value === "reconnecting") return "再接続中…";
  return "接続中…";
});

// ---------- 効果音（17章） ----------
// どれを鳴らすかは soundCues.ts、音の合成は sound.ts。ここは状態の変化を渡すだけ

const soundOpts = () => ({ enabled: cfg.value?.sound.enabled ?? false, muted: muted.value });
let cueMemo: CueMemo | null = null;

watch(
  () => [view.value?.roundId, view.value?.phase, view.value?.outcome?.kind, manual.value !== null] as const,
  () => {
    const v = view.value;
    if (!v) return;
    const r = cuesForView(cueMemo, v, manual.value ? "manual" : "server", soundOpts());
    cueMemo = r.memo;
    playCues(r.cues);
  },
);
watch(remaining, (sec) => {
  const v = view.value;
  if (!v) return;
  const r = tickForRemaining(cueMemo, v, sec, soundOpts());
  cueMemo = r.memo;
  if (r.play) playCues(["tick"]);
});
watch(muted, (m) => setSoundMuted(m));
watch(cfg, (c) => c && setSoundVolume(c.sound.volume), { immediate: true });
let removeAudioUnlock: (() => void) | null = null;
onMounted(() => (removeAudioUnlock = installAudioUnlock()));
onBeforeUnmount(() => removeAudioUnlock?.());

/** 音テスト中（動画の冒頭を鳴らしている間） */
const soundTesting = ref(false);
let stopSample: (() => void) | null = null;
onBeforeUnmount(() => stopSample?.());

/** ロビーの「音テスト」：効果音1つと、選んだ動画の冒頭3秒を鳴らす（会場のスピーカーで音量の釣り合いを見る） */
function soundTest() {
  unlockAudio();
  const opts = soundOpts();
  if (!opts.enabled) flash("効果音はオフです（stages.json）", false);
  else if (opts.muted) flash("消音中です（M で戻す）", false);
  else playCues(["correct"]);
  // 最初にそろっている動画（stages.json の順）
  const name = cfg.value?.stages.flatMap((s) => s.attempts.map((a) => a.file)).find((f) => files.value.has(f));
  const file = name ? files.value.get(name) : undefined;
  if (!file || soundTesting.value) return;
  soundTesting.value = true;
  // 効果音のあとに動画の音を続ける
  setTimeout(() => {
    stopSample = playVideoSample(file, 3, () => {
      soundTesting.value = false;
      stopSample = null;
    });
  }, 900);
}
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
          <p class="lobby-count">参加 <strong>{{ presence }}</strong> 人</p>
          <p v-if="cfg.wifi" class="lobby-wifi">Wi‑Fi {{ cfg.wifi.ssid }} ／ {{ cfg.wifi.password }}</p>
        </div>
      </template>

      <template v-else-if="phase === 'rules'">
        <img class="bg" src="/rules.png" alt="" />
      </template>

      <!-- 案内板：上に呼び出し表示板（場面の進み具合）、中央に「3番 検査」 -->
      <div v-else-if="phase === 'intro'" class="center intro" :class="{ 'is-retry': view.isRetry }">
        <StageTrack
          class="intro-track"
          size="big"
          :total="view.totalStages"
          :current="view.stageNo"
          :titles="cfg.stages.map((s) => s.title)"
          :advance="!view.isRetry && view.stageNo > 1"
          :retry="view.isRetry"
        />
        <div class="intro-main">
          <p v-if="view.isRetry" class="retry">{{ view.stageNo }}番に戻された…</p>
          <!-- 場面名が長い（「診察（結果説明）」など）と横にはみ出すので、文字数で大きさを決める（--len） -->
          <div class="sign big-sign" :style="{ '--len': view.stageTitle.length }">
            <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
            <span class="sign-title">{{ view.stageTitle }}</span>
          </div>
          <p v-if="view.isRetry" class="sub attempt">{{ view.attemptNo }}本目</p>
        </div>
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

      <div v-else-if="phase === 'prompt'" class="dim center prompt">
        <p class="question"><span class="q-anomaly">異変あり？</span> <span class="q-normal">異変なし？</span></p>
        <p class="prompt-sub">まもなく投票開始</p>
      </div>

      <!-- 途中経過を出す投票中：電光掲示板。左に異変あり、右に異変なしの％を7セグで大きく、画面の中央に輪、下にバー。場面名と投票人数は出さない -->
      <div v-else-if="phase === 'voting' && !manual && showLiveBar" class="board voting">
        <div class="board-side side-anomaly">
          <p class="side-label">{{ CHOICE_LABEL.anomaly }}</p>
          <p class="side-pct" :aria-label="`${CHOICE_LABEL.anomaly} ${shownAnomaly}%`">
            <SevenSeg
              class="side-num"
              :class="{ three: shownAnomaly >= 100 }"
              :value="shownAnomaly"
              :digits="shownAnomaly >= 100 ? 3 : 2"
            /><span
              class="side-unit"
              >%</span
            >
          </p>
        </div>
        <!-- 輪は中央の列に。左右と同じ高さの見えない見出しを上に置き、数字の高さの真ん中にそろえる -->
        <div class="board-side board-mid">
          <p class="side-label" aria-hidden="true">&nbsp;</p>
          <div class="side-pct mid-box">
            <CountdownRing class="countdown board-ring" :remaining="remaining" :total="cfg.timings.votingSec" />
          </div>
        </div>
        <div class="board-side side-normal">
          <p class="side-label">{{ CHOICE_LABEL.normal }}</p>
          <p class="side-pct" :aria-label="`${CHOICE_LABEL.normal} ${shownNormal}%`">
            <SevenSeg
              class="side-num"
              :class="{ three: shownNormal >= 100 }"
              :value="shownNormal"
              :digits="shownNormal >= 100 ? 3 : 2"
            /><span
              class="side-unit"
              >%</span
            >
          </p>
        </div>
        <div class="board-foot">
          <div class="tug">
            <div class="tug-track">
              <div class="tug-anomaly" :style="{ width: `${barWidth}%` }" />
              <div class="tug-mid" />
            </div>
          </div>
        </div>
        <!-- 7セグは SVG なので文字にならない。スモークや読み上げ用に％を文字でも置く（画面には出さない） -->
        <p class="sr-only">{{ CHOICE_LABEL.anomaly }} {{ shownAnomaly }}% ／ {{ shownNormal }}% {{ CHOICE_LABEL.normal }}</p>
      </div>

      <div v-else-if="phase === 'voting'" class="dim center voting">
        <div class="sign small-sign">
          <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
          <span class="sign-title">{{ view.stageTitle }}</span>
          <span v-if="view.revote > 0" class="sign-tag">再投票</span>
        </div>
        <CountdownRing class="countdown" :remaining="remaining" :total="cfg.timings.votingSec" />
        <template v-if="manual">
          <p class="hands">挙手してください</p>
          <p class="hands-sub"><span class="l-anomaly">異変あり？</span>　<span class="l-normal">異変なし？</span></p>
        </template>
        <template v-else>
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
        </template>
      </div>

      <div v-else-if="phase === 'result' && headline" class="center result" :class="`tone-${headline.tone}`">
        <div class="hdr">
          <div class="sign small-sign">
            <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
            <span class="sign-title">{{ view.stageTitle }}</span>
          </div>
          <StageTrack
            :total="view.totalStages"
            :current="view.stageNo"
            :cleared="view.outcome?.kind === 'correct' || view.outcome?.kind === 'exhausted'"
            :retry="view.outcome?.kind === 'wrong'"
          />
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
        <div class="hdr">
          <div class="sign small-sign">
            <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
            <span class="sign-title">{{ view.stageTitle }}</span>
          </div>
          <StageTrack
            :total="view.totalStages"
            :current="view.stageNo"
            :cleared="view.outcome?.kind === 'correct' || view.outcome?.kind === 'exhausted'"
          />
        </div>
        <div class="answer-card">
          <p class="label">
            正解
            <span
              v-if="view.answer"
              class="truth-chip"
              :class="view.answer.isAnomaly ? 'is-anomaly' : 'is-normal'"
            >{{ view.answer.isAnomaly ? CHOICE_LABEL.anomaly : CHOICE_LABEL.normal }}</span>
          </p>
          <p class="answer">{{ view.answer?.text ?? "" }}</p>
        </div>
        <p v-if="headline" class="next">{{ headline.sub }}</p>
      </div>

      <div v-else-if="phase === 'ending'" class="is-ending">
        <!-- 終了画像（src/assets/ending.png）は文字入り。あれば全面に出すだけにし、表示板や札は重ねない -->
        <template v-if="endingImageUrl">
          <img class="bg" :src="endingImageUrl" alt="" />
          <p class="sr-only">全ステージクリア これにて終了です。お大事になさってくださいませ</p>
        </template>
        <div v-else class="center ending">
          <StageTrack :total="view.totalStages" :current="view.totalStages" all-done />
          <img class="ending-title" src="/title.png" alt="" />
          <p class="head">全ステージクリア</p>
          <p class="sub">お大事に。</p>
        </div>
      </div>

      <!-- 進行中も隅にQRを出し続ける -->
      <div
        v-if="view && phase !== 'lobby'"
        class="corner-qr"
        role="button"
        title="クリックでQRを大きく出す（Q）"
        @click="qrOpen = true"
      >
        <div class="qr-box"><QrCode :value="voteUrl" /></div>
        <p>参加 {{ presence }}人</p>
      </div>

      <!-- 隅：接続状態と動画フォルダ -->
      <div class="corner-left">
        <span v-if="manual" class="manual-badge" role="status">手動モード</span>
        <span v-else class="conn" :class="`conn-${status}`" role="status">{{ statusText }}</span>
        <button v-if="manual" type="button" class="pick small" @click="backToOnline">オンラインに戻す</button>
        <button v-else-if="status !== 'open'" type="button" class="pick small" @click="enterManual">
          手動モードへ（H）
        </button>
        <span v-if="muted" class="muted-badge">消音</span>
        <span v-if="keyFlash" class="key-flash" :class="{ ng: !keyFlash.ok }">{{ keyFlash.text }}</span>
        <button v-if="phase === 'lobby' || !view" type="button" class="pick small" @click="qrOpen = true">
          QRコード（Q）
        </button>
        <template v-if="phase === 'lobby' || !view || files.size === 0">
          <button type="button" class="pick small" @click="pickFolder">
            {{ files.size === 0 ? "動画フォルダを選ぶ" : "選び直す" }}
          </button>
          <button
            v-if="phase === 'lobby' || !view"
            type="button"
            class="pick small"
            :disabled="soundTesting"
            :title="files.size === 0 ? 'フォルダを選ぶと動画の音も鳴らします' : undefined"
            @click="soundTest"
          >
            {{ soundTesting ? "音テスト中…" : files.size === 0 ? "音テスト（効果音のみ）" : "音テスト" }}
          </button>
          <span v-if="files.size > 0 && (phase === 'lobby' || !view)" class="files" :class="{ ok: bgmHas }">
            {{ bgmHas ? (bgmOn ? "BGM 再生中（B）" : "BGM ✓（B で試聴）") : "BGMなし" }}
          </span>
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

      <!-- QRの大きな表示。観客が後ろの席からも読み取れるように画面の高さいっぱいに出す -->
      <div v-if="qrOpen" class="qr-modal" role="dialog" aria-label="参加用のQRコード" @click="qrOpen = false">
        <div class="qr-modal-card">
          <div class="qr-modal-box"><QrCode :value="voteUrl" /></div>
          <div class="qr-modal-text">
            <p class="qr-modal-head">スマホで<br />読み取って<br />参加</p>
            <p class="qr-modal-url">{{ voteUrlText }}</p>
            <p class="qr-modal-count">参加 <strong>{{ presence }}</strong> 人</p>
          </div>
        </div>
        <button type="button" class="qr-modal-close" aria-label="閉じる">×</button>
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
.lobby-count {
  font-size: 1.8cqw;
}
.lobby-count strong {
  font-size: 3cqw;
}
.lobby-wifi {
  font-size: 1.3cqw;
}
.qr-box {
  background: var(--white);
  border-radius: 0.6cqw;
  overflow: hidden;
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
.corner-qr {
  cursor: pointer;
}
/* QRの大きな表示 */
.qr-modal {
  position: absolute;
  inset: 0;
  z-index: 50;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.78);
  cursor: pointer;
  animation: fade-in 0.2s ease-out both;
}
/* 左に大きなQR、右に案内。縦に積むと画面の高さが足りずQRが小さくなるため横に並べる */
.qr-modal-card {
  max-width: 96cqw;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 3cqw;
  background: var(--yellow);
  color: var(--black);
  border-radius: 2.4cqw;
  padding: 2cqw 4cqw 2cqw 2cqw;
  box-shadow: 0 1.5cqw 4cqw rgba(0, 0, 0, 0.6);
  animation: pop 0.35s cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
}
.qr-modal-text {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2cqw;
}
.qr-modal-head {
  font-size: 4.4cqw;
  font-weight: 900;
  line-height: 1.25;
}
/* QrCode は周りに白い余白を持っているので、箱には余白を足さない */
.qr-modal-box {
  width: 44cqw;
  height: 44cqw;
  background: var(--white);
  border-radius: 1.6cqw;
  overflow: hidden;
}
/* 本番の URL（jushin-vote.sub-pharm.workers.dev/vote）は長いので、折り返さずに1行で収まる大きさにする */
.qr-modal-url {
  white-space: nowrap;
  font-size: 1.9cqw;
  font-weight: 900;
  background: var(--white);
  border-radius: 0.8cqw;
  padding: 0.3cqw 1.4cqw;
}
.qr-modal-count {
  font-size: 2cqw;
  font-weight: 900;
}
.qr-modal-count strong {
  font-size: 3cqw;
}
.qr-modal-close {
  position: absolute;
  top: 0.5cqw;
  right: 1cqw;
  width: 3cqw;
  height: 3cqw;
  border-radius: 50%;
  border: 0.25cqw solid var(--white);
  background: transparent;
  color: var(--white);
  font-size: 1.8cqw;
  line-height: 1;
  cursor: pointer;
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
.manual-badge {
  background: var(--red);
  color: var(--white);
  border-radius: 0.6cqw;
  padding: 0.4cqw 1.4cqw;
  font-size: 2.4cqw;
  font-weight: 900;
}
.muted-badge,
.key-flash {
  border-radius: 999px;
  padding: 0.2cqw 0.8cqw;
  background: var(--white);
  color: var(--black);
  border: 0.15cqw solid var(--black);
}
.key-flash.ng {
  color: var(--red);
  border-color: var(--red);
}
.hands {
  font-size: 7cqw;
  font-weight: 900;
}
.hands-sub {
  font-size: 4cqw;
  font-weight: 900;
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

/* 案内板：黒地に黄色の番号、白の場面名。左に黄色の帯を入れて、病院の番号案内の札に見せる */
.sign {
  display: inline-flex;
  align-items: center;
  gap: 1.5cqw;
  background: var(--black);
  color: var(--white);
  border-radius: 1.4cqw;
  padding: 1cqw 3cqw;
  box-shadow: 0 0.5cqw 0 rgba(0, 0, 0, 0.22);
}
.sign-no {
  color: var(--yellow);
  font-weight: 900;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}
.sign-title {
  font-weight: 900;
  line-height: 1.1;
}
.big-sign {
  gap: 2.4cqw;
  padding: 1.2cqw 4.5cqw 1.6cqw 4cqw;
  border-radius: 2cqw;
  /* 黄色のすき間をあけて黒の外枠。案内の札に見せる */
  outline: 0.5cqw solid var(--black);
  outline-offset: 0.6cqw;
}
.big-sign .sign-no {
  font-size: 15cqw;
  letter-spacing: -0.04em;
}
.big-sign .sign-no small {
  font-size: 5cqw;
  margin-left: 0.4cqw;
  letter-spacing: 0;
}
.big-sign .sign-title {
  font-size: 7.5cqw;
}
.small-sign {
  padding: 0.5cqw 2cqw;
  gap: 1cqw;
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
  line-height: 1.1;
}
.sub {
  font-size: 3cqw;
}

/* intro：上に表示板、中央に案内板 */
.intro {
  justify-content: flex-start;
  padding-top: 4.5cqw;
  gap: 0;
}
.intro-track {
  flex: none;
  animation: slide-down 0.4s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
}
/* 表示板の下の残りの高さの真ん中に案内板を置く */
.intro-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 2cqw;
}
.intro .big-sign {
  animation: pop 0.5s 0.15s cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  gap: 3cqw;
  padding: 1cqw 5cqw 1.6cqw 4.5cqw;
}
/* intro の案内板は画面いっぱいに大きく。場面名は4文字までは 11cqw、長いと横幅に収まるよう小さくする */
.intro .big-sign .sign-no {
  font-size: 22cqw;
}
.intro .big-sign .sign-no small {
  font-size: 7cqw;
}
.intro .big-sign .sign-title {
  font-size: min(11cqw, calc(56cqw / var(--len, 4)));
}
.intro.is-retry .retry {
  animation: shake-in 0.6s 0.1s ease-out both;
}
/* やり直しは「戻された…」と「2本目」も出すので、少しだけ小さく */
.intro.is-retry .big-sign .sign-no {
  font-size: 16cqw;
}
.intro.is-retry .big-sign .sign-no small {
  font-size: 5.5cqw;
}
.intro.is-retry .big-sign .sign-title {
  font-size: min(8.5cqw, calc(52cqw / var(--len, 4)));
}
.intro .attempt {
  background: var(--black);
  color: var(--yellow);
  border-radius: 999px;
  padding: 0.3cqw 2.4cqw;
  animation: pop 0.4s 0.4s ease-out both;
}

/* result・reveal の上の行：案内板と表示板を横に並べる */
.hdr {
  display: flex;
  align-items: center;
  gap: 1.6cqw;
  animation: slide-down 0.35s ease-out both;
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
/* prompt：赤と青の札を左右から出す */
/* スマホの2つのボタンと同じ見た目の大きな札。画面の横幅いっぱいに2枚並べる */
.question {
  display: flex;
  gap: 3cqw;
  font-size: 7.6cqw;
  font-weight: 900;
  line-height: 1;
}
.question span {
  display: grid;
  place-items: center;
  width: 44cqw;
  height: 26cqw;
  border-radius: 2.4cqw;
  border: 0.5cqw solid var(--white);
  box-shadow: 0 1.2cqw 3cqw rgba(0, 0, 0, 0.55);
  color: var(--white);
  white-space: nowrap;
}
.question .q-anomaly {
  background: var(--red);
  animation: from-left 0.45s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
}
.question .q-normal {
  background: var(--blue);
  animation: from-right 0.45s 0.12s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
}
.prompt-sub {
  font-size: 3.6cqw;
  color: var(--yellow);
  animation: blink 0.8s ease-in-out infinite alternate;
}
.voting {
  gap: 1.4cqw;
}
.voting .small-sign {
  animation: slide-down 0.35s ease-out both;
}
.voting .countdown {
  animation: pop 0.45s cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
}
.votes {
  font-size: 3cqw;
}
.votes strong {
  font-size: 4.5cqw;
  color: var(--yellow);
  font-variant-numeric: tabular-nums;
}

/* 投票中の電光掲示板（途中経過を出すとき）。数字は7セグ（SevenSeg.vue）を色で光らせる */
.board {
  position: absolute;
  inset: 0;
  background: #04070c;
  color: var(--white);
  display: grid;
  /* 左右は中身の幅に関係なく同じ幅（minmax(0, 1fr)）。数字の幅で輪が左右にずれないように */
  /* 中央の列は輪の幅に固定し、輪が常に画面の左右の真ん中に来るようにする */
  grid-template-columns: minmax(0, 1fr) 13cqw minmax(0, 1fr);
  grid-template-rows: 1fr auto;
  align-items: center;
  padding: 2cqw 2.5cqw 2.2cqw;
  column-gap: 1.6cqw;
}
.board-side {
  grid-row: 1;
  align-self: stretch;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1.2cqw;
  min-width: 0;
}
.side-anomaly {
  grid-column: 1;
  --glow: #ff2d3a;
  color: #ff3442;
  animation: from-left 0.45s cubic-bezier(0.2, 0.9, 0.3, 1.2) backwards;
}
.side-normal {
  grid-column: 3;
  --glow: #00a8ff;
  color: #10b4ff;
  animation: from-right 0.45s 0.08s cubic-bezier(0.2, 0.9, 0.3, 1.2) backwards;
}
.side-label {
  font-size: 4.2cqw;
  font-weight: 900;
  letter-spacing: 0.14em;
  text-shadow: 0 0 1.2cqw color-mix(in srgb, var(--glow) 60%, transparent);
}
.side-pct {
  display: flex;
  align-items: flex-end;
  height: 25cqw;
  white-space: nowrap;
}
.side-num {
  height: 100%;
}
/* 100% は3桁。2桁と同じ幅に収まるよう高さを縮める（桁の幅の比 220:340。SevenSeg の W と PITCH から） */
.side-num.three {
  height: calc(100% * 220 / 340);
}
.side-unit {
  font-size: 6.5cqw;
  font-weight: 900;
  font-style: italic;
  line-height: 0.8;
  margin-left: 1cqw;
  text-shadow: 0 0 1.2cqw var(--glow);
}
.board-mid {
  grid-column: 2;
}
.mid-box {
  align-items: center;
  justify-content: center;
}
.board .board-ring {
  --size: 13cqw;
  animation: pop 0.45s cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
}
.board-foot {
  grid-column: 1 / -1;
  grid-row: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.6cqw;
}
.board .tug {
  width: 92cqw;
}
.board .tug-track {
  height: 2.4cqw;
  border-width: 0.25cqw;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
@media (prefers-reduced-motion: reduce) {
  .board-side,
  .board-ring {
    animation: none;
  }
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

/* 結果：見出しを札にして、ポンと出す。外れは赤で震わせる */
.head {
  font-size: 8cqw;
  font-weight: 900;
  line-height: 1.15;
}
.result {
  gap: 1.6cqw;
}
.result .hdr {
  margin-bottom: 1cqw;
}
.result .head {
  font-size: 8.5cqw;
  border-radius: 2cqw;
  padding: 0.6cqw 4cqw 0.9cqw;
  animation: pop 0.5s 0.1s cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
}
.tone-good .head {
  background: var(--black);
  color: var(--yellow);
  rotate: -2deg;
}
.tone-bad .head {
  background: var(--red);
  color: var(--white);
  animation:
    pop 0.4s 0.1s ease-out both,
    shake 0.5s 0.5s ease-in-out;
}
.tone-neutral .head {
  background: var(--white);
  border: 0.4cqw solid var(--black);
}
.result .sub {
  font-size: 3.6cqw;
  animation: rise 0.4s 0.35s ease-out both;
}
.result .tug {
  animation: rise 0.4s 0.45s ease-out both;
}
.judge {
  font-size: 2.4cqw;
  animation: rise 0.4s 0.55s ease-out both;
}

/* 答え合わせ：白い札に大きく。会場の後ろからも読めるように */
.reveal {
  gap: 4cqw;
}
.answer-card {
  position: relative;
  max-width: 86cqw;
  background: var(--white);
  border: 0.6cqw solid var(--black);
  border-radius: 2cqw;
  padding: 3.4cqw 4cqw 2.6cqw;
  box-shadow: 0 0.8cqw 0 rgba(0, 0, 0, 0.25);
  animation: pop 0.5s 0.1s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
}
.reveal .label {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translate(-50%, -55%);
  display: flex;
  align-items: center;
  gap: 1cqw;
  white-space: nowrap;
  background: var(--black);
  color: var(--yellow);
  border-radius: 999px;
  padding: 0.4cqw 1cqw 0.4cqw 3cqw;
  font-size: 3cqw;
}
.truth-chip {
  border-radius: 999px;
  padding: 0.1cqw 1.4cqw;
  font-size: 2.4cqw;
  color: var(--white);
}
.truth-chip.is-anomaly {
  background: var(--red);
}
.truth-chip.is-normal {
  background: var(--blue);
}
.reveal .answer {
  font-size: 6.4cqw;
  font-weight: 900;
  line-height: 1.3;
  /* 折り返しを文節の切れ目にする（Chrome）。行の長さもそろえる */
  word-break: auto-phrase;
  text-wrap: balance;
}
.reveal .next {
  font-size: 3cqw;
  animation: rise 0.4s 0.6s ease-out both;
}
.reveal .next::before {
  content: "▶ ";
}

/* 終わり */
.ending {
  gap: 1.6cqw;
}
.ending-title {
  width: 42cqw;
  animation: pop 0.6s 0.2s ease-out both;
}
.ending .head {
  background: var(--black);
  color: var(--yellow);
  border-radius: 2cqw;
  padding: 0.4cqw 4cqw 0.7cqw;
  font-size: 7cqw;
  animation: pop 0.5s 0.8s cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
}
.ending .sub {
  background: var(--white);
  color: var(--black);
  border-radius: 1.4cqw;
  /* 「。」の右の空きぶん、右の余白を詰めて中央に見せる */
  padding: 0.2cqw 1.6cqw 0.4cqw 3cqw;
  font-size: 4.4cqw;
  font-weight: 900;
  box-shadow: 0 0.5cqw 0 rgba(0, 0, 0, 0.85);
  animation: pop 0.5s 1.3s cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
}
.is-ending {
  position: absolute;
  inset: 0;
}
.is-ending > .bg {
  animation: fade-in 0.8s ease-out both;
}

/* ---- 入りの動き（短く。2秒の intro・prompt の中で終わる長さ） ---- */
@keyframes fade-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@keyframes pop {
  from {
    opacity: 0;
    transform: scale(0.6);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
@keyframes slide-down {
  from {
    opacity: 0;
    transform: translateY(-120%);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@keyframes rise {
  from {
    opacity: 0;
    transform: translateY(1.5cqw);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@keyframes from-left {
  from {
    opacity: 0;
    transform: translateX(-40cqw);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
@keyframes from-right {
  from {
    opacity: 0;
    transform: translateX(40cqw);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
@keyframes shake {
  0%,
  100% {
    translate: 0 0;
  }
  20%,
  60% {
    translate: -1cqw 0;
  }
  40%,
  80% {
    translate: 1cqw 0;
  }
}
@keyframes shake-in {
  0% {
    opacity: 0;
    translate: 0 -2cqw;
  }
  30% {
    opacity: 1;
    translate: 0 0;
  }
  45%,
  75% {
    translate: -1cqw 0;
  }
  60%,
  90% {
    translate: 1cqw 0;
  }
  100% {
    translate: 0 0;
  }
}
@keyframes blink {
  from {
    opacity: 1;
  }
  to {
    opacity: 0.45;
  }
}
@media (prefers-reduced-motion: reduce) {
  .stage * {
    animation: none !important;
  }
}
</style>
