<script setup lang="ts">
// 観客のスマホ（仕様書 3〜5章、15章）。「異変あり」「異変なし」の2ボタンだけ。ログインなし。
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import type { ServerMessage } from "../../shared/protocol";
import type { Choice, RoomView } from "../../shared/types";
import { type ConnStatus, RoomConnection, wsUrl } from "../lib/connection";
import { getDeviceId } from "../lib/deviceId";
import { endingMobileImageUrl } from "../lib/endingImage";
import { secondsLeft, useServerClock } from "../lib/serverClock";
import { canVote, choose, initialVoteState, onReply, onView, resendIfDue, type VoteState } from "../lib/voteMachine";
import { useWakeLock } from "../lib/wakeLock";

const deviceId = getDeviceId();
const view = shallowRef<RoomView | null>(null);
const vote = shallowRef<VoteState>(initialVoteState);
const status = ref<ConnStatus>("connecting");
const clock = useServerClock();
// 画面の消灯を止める（対応していない端末では何もしない）
const keepAwake = useWakeLock();

const conn = new RoomConnection({
  url: () => wsUrl({ role: "vote", device: deviceId }),
  onStatus: (s) => {
    // つなぎ直すときは時計のずれも測り直す
    if (s !== "open") clock.resetSamples();
    status.value = s;
  },
  onMessage: (msg: ServerMessage) => {
    if (msg.t === "state") {
      clock.sync(msg.view.serverNow);
      view.value = msg.view;
      vote.value = onView(vote.value, msg.view);
      // 再接続のあとなど、まだ確認の来ていない票があれば待たずに送り直す
      sendResend(true);
    } else if (msg.t === "voteAck" || msg.t === "voteRejected") {
      vote.value = onReply(vote.value, msg);
    }
  },
});

function sendResend(force: boolean) {
  const r = resendIfDue(vote.value, Date.now(), force);
  if (!r) return;
  vote.value = r.state;
  conn.send(r.send);
  // 受付確認が来ないのは、接続が死んでいるからかもしれない。短い待ち時間で確かめる
  if (!force) conn.probe();
}

// 受付確認が来なければ2秒ごとに送り直す
const resendTimer = setInterval(() => sendResend(false), 500);

function press(choice: Choice) {
  const r = choose(vote.value, view.value, choice, clock.serverNow(), Date.now());
  if (!r) return;
  vote.value = r.state;
  conn.send(r.send); // 送れなくても pending のまま残り、再接続後に送り直す
  navigator.vibrate?.(20);
  void keepAwake();
}

onMounted(() => {
  conn.start();
});
onBeforeUnmount(() => {
  conn.stop();
  clearInterval(resendTimer);
});

// ---------- 表示 ----------

const phase = computed(() => view.value?.phase ?? null);
const enabled = computed(() => canVote(vote.value, view.value, clock.now.value));
const showButtons = computed(() => phase.value === "prompt" || phase.value === "voting");
const remaining = computed(() => secondsLeft(view.value?.deadline ?? null, clock.now.value));
const myChoice = computed<Choice | null>(() => vote.value.confirmed ?? vote.value.pending?.choice ?? null);

const LABEL: Record<Choice, string> = { anomaly: "異変あり", normal: "異変なし" };

const voteNote = computed(() => {
  if (vote.value.confirmed) return "投票済み";
  if (vote.value.pending) return "送信中…";
  if (vote.value.missed) return "締め切りに間に合いませんでした";
  return "";
});

const resultLines = computed(() => {
  const v = view.value;
  if (!v || (v.phase !== "result" && v.phase !== "reveal") || !v.outcome) return null;
  const o = v.outcome;
  if (o.kind === "insufficient") {
    return {
      head: "投票が足りません",
      sub: `（${o.anomaly + o.normal}票）司会の指示を待ってください`,
      truth: "",
      mine: vote.value.confirmed ? `あなたの票（${LABEL[vote.value.confirmed]}）は届いています` : "",
      tone: "neutral",
    };
  }
  const head =
    o.kind === "correct" ? "会場は正解！" : o.kind === "wrong" ? `${v.stageNo}番に戻された…` : "時間切れ！";
  const sub =
    o.kind === "wrong"
      ? "別の動画でもう一度"
      : v.nextStageNo !== null
        ? `${v.nextStageNo}番へ進みます`
        : "全ステージ終了";
  const truthChoice: Choice | null = v.answer ? (v.answer.isAnomaly ? "anomaly" : "normal") : null;
  const truth = truthChoice ? `この動画は「${LABEL[truthChoice]}」でした` : "";
  const mine = !vote.value.confirmed
    ? vote.value.missed
      ? "あなたの票は締め切りに間に合いませんでした"
      : "あなたは投票していません"
    : truthChoice === null
      ? `あなたの票：${LABEL[vote.value.confirmed]}`
      : vote.value.confirmed === truthChoice
        ? `あなたも正解！（${LABEL[vote.value.confirmed]}）`
        : `あなたは不正解…（${LABEL[vote.value.confirmed]}）`;
  return { head, sub, truth, mine, tone: o.kind === "correct" ? "good" : "bad" };
});
</script>

<template>
  <main class="vote" :class="phase ? `is-${phase}` : 'is-loading'">
    <header class="bar">
      <span class="logo">1484受診</span>
      <!-- 最初の接続中は本文に出すので、ヘッダーには出さない -->
      <span v-if="view && status === 'reconnecting'" class="conn" role="status">再接続中…</span>
      <span v-else-if="view && status === 'connecting'" class="conn" role="status">接続中…</span>
    </header>

    <div v-if="status === 'full'" class="center" role="status">
      <p class="big">満員です</p>
      <p class="note">しばらくすると自動で入れます。スクリーンを見ながら挙手で参加してください</p>
    </div>

    <div v-else-if="!view" class="center" role="status">
      <p class="big">接続中…</p>
    </div>

    <div v-else-if="view.manualMode && view.phase !== 'ending'" class="center" role="status" aria-live="polite">
      <p class="big">挙手で<br />参加してください</p>
      <p class="rule">いまはスマホの投票を使いません。<br />スクリーンと司会の指示に従ってください</p>
    </div>

    <div v-else class="content" role="status" aria-live="polite">
      <!-- 案内板：いまの場面 -->
      <section v-if="phase !== 'lobby' && phase !== 'rules' && phase !== 'ending'" class="sign">
        <span class="sign-no">{{ view.stageNo }}<small>番</small></span>
        <span class="sign-title">{{ view.stageTitle }}</span>
        <span v-if="view.isRetry" class="sign-retry">{{ view.attemptNo }}本目</span>
      </section>

      <div v-if="phase === 'lobby'" class="center">
        <p class="big">まもなく始まります</p>
        <p class="rule">異変があっても、なくても、<br />毎回どちらかに投票してください</p>
        <p class="note">この画面を開いたままお待ちください</p>
      </div>

      <div v-else-if="phase === 'rules'" class="center">
        <p class="big">ルール説明中</p>
        <p class="note">スクリーンを見てください</p>
      </div>

      <div v-else-if="phase === 'intro'" class="center">
        <p v-if="view.isRetry" class="big">{{ view.stageNo }}番に<br />戻された…</p>
        <p v-else class="big">動画が<br />始まります</p>
        <p class="note">スクリーンを見てください</p>
      </div>

      <div v-else-if="phase === 'playing'" class="center">
        <p class="big">スクリーンを<br />見てください</p>
        <p class="note">動画のあとに投票します</p>
      </div>

      <section v-else-if="showButtons" class="voting">
        <p v-if="view.revote > 0 && !vote.confirmed" class="revote">再投票です。もう一度投票してください</p>
        <p class="countdown" :class="{ hurry: phase === 'voting' && remaining <= 5 }">
          <template v-if="phase === 'prompt'">まもなく投票開始</template>
          <template v-else-if="vote.confirmed">投票済み</template>
          <template v-else>残り <strong>{{ remaining }}</strong> 秒</template>
        </p>
        <div class="buttons">
          <button
            v-for="c in (['anomaly', 'normal'] as const)"
            :key="c"
            type="button"
            class="choice"
            :class="[c, { chosen: myChoice === c, dimmed: myChoice !== null && myChoice !== c }]"
            :disabled="!enabled"
            @click="press(c)"
          >
            {{ LABEL[c] }}
            <span v-if="myChoice === c" class="mark">{{ vote.confirmed ? "✓ 投票済み" : "送信中…" }}</span>
          </button>
        </div>
        <p class="note">{{ voteNote }}</p>
      </section>

      <div v-else-if="resultLines" class="center result" :class="`tone-${resultLines.tone}`">
        <template v-if="phase === 'reveal' && view.answer?.text">
          <p class="label">正解</p>
          <p class="answer">{{ view.answer.text }}</p>
          <p class="note">舞台の答え合わせをご覧ください</p>
        </template>
        <template v-else>
          <p class="big">{{ resultLines.head }}</p>
          <p class="note">{{ resultLines.sub }}</p>
          <p v-if="resultLines.truth" class="truth">{{ resultLines.truth }}</p>
        </template>
        <p v-if="resultLines.mine" class="mine">{{ resultLines.mine }}</p>
      </div>

      <section v-else-if="phase === 'ending'" class="center phone-ending" aria-labelledby="ending-title">
        <div class="ending-card" :class="{ 'has-image': endingMobileImageUrl }">
          <div v-if="endingMobileImageUrl" class="ending-picture">
            <img :src="endingMobileImageUrl" alt="" width="720" height="405" />
          </div>
          <div class="ending-copy">
            <h1 id="ending-title">受診完了！</h1>
            <p class="ending-wish">お大事に。</p>
            <p class="ending-thanks">ご参加ありがとうございました</p>
          </div>
        </div>
      </section>
    </div>
  </main>
</template>

<style scoped>
.vote {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  min-height: 100dvh;
  padding: max(12px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right))
    max(16px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
  gap: 12px;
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

.content {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.center {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  text-align: center;
  gap: 16px;
}
.big {
  margin: 0;
  font-size: clamp(2rem, 9vw, 3rem);
  font-weight: 900;
  line-height: 1.25;
}
.rule {
  margin: 0;
  font-size: clamp(1.2rem, 5.5vw, 1.6rem);
  line-height: 1.5;
  background: var(--black);
  color: var(--yellow);
  padding: 12px 16px;
  border-radius: 12px;
}
.note {
  margin: 0;
  font-size: 1.05rem;
  font-weight: 700;
  min-height: 1.5em;
}

/* 終了：黄色・写真の切り抜き・黒と白の札をスクリーンとそろえる。 */
.phone-ending {
  padding: 18px 0 24px;
}
.ending-card {
  width: min(100%, 28rem);
  overflow: hidden;
}
.ending-picture {
  position: relative;
  aspect-ratio: 16 / 5;
  align-self: center;
  border: 4px solid var(--black);
  border-radius: 18px;
  overflow: hidden;
}
.ending-picture img {
  position: absolute;
  width: 200%;
  max-width: none;
  height: auto;
  left: -50%;
  top: 50%;
  transform: translateY(-44.5%);
}
.ending-copy {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 8px 18px 28px;
}
.ending-copy h1 {
  margin: 0;
  padding: 10px 18px;
  border-radius: 14px;
  background: var(--black);
  color: var(--yellow);
  font-size: clamp(2rem, 10vw, 2.9rem);
  font-weight: 900;
  line-height: 1.2;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.ending-wish {
  margin: 0;
  padding: 6px 14px 6px 20px;
  border-radius: 12px;
  background: var(--white);
  box-shadow: 0 5px 0 var(--black);
  font-size: clamp(1.4rem, 6vw, 1.7rem);
  font-weight: 900;
}
.ending-thanks {
  margin: 2px 0 0;
  font-size: 0.95rem;
  line-height: 1.6;
  text-wrap: balance;
}
@media (orientation: landscape) and (max-height: 560px) {
  .phone-ending {
    padding: 8px 0 16px;
  }
  .ending-card.has-image {
    display: grid;
    grid-template-columns: 1fr 1fr;
    width: min(100%, 52rem);
  }
  .ending-copy {
    justify-content: center;
    gap: 10px;
    padding: 18px 12px;
  }
  .ending-copy h1 {
    font-size: clamp(1.6rem, 4.8vw, 2.5rem);
  }
}

/* 案内板 */
.sign {
  display: flex;
  align-items: center;
  gap: 12px;
  background: var(--black);
  color: var(--white);
  border-radius: 14px;
  padding: 8px 16px;
  /* /screen の案内板と同じ影 */
  box-shadow: 0 4px 0 rgba(0, 0, 0, 0.22);
}
.sign-no {
  color: var(--yellow);
  font-size: 2.6rem;
  font-weight: 900;
  line-height: 1;
}
.sign-no small {
  font-size: 1.2rem;
  margin-left: 2px;
}
.sign-title {
  font-size: 1.4rem;
  font-weight: 900;
}
.sign-retry {
  margin-left: auto;
  font-size: 0.95rem;
  color: var(--yellow);
}

/* 投票 */
.voting {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.countdown {
  margin: 0;
  text-align: center;
  font-size: 1.6rem;
  font-weight: 900;
}
.countdown strong {
  font-size: 2.6rem;
}
.countdown.hurry strong {
  color: var(--red);
}
.buttons {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.choice {
  flex: 1;
  min-height: 140px;
  border: 4px solid var(--black);
  border-radius: 20px;
  font-size: clamp(2.2rem, 11vw, 3.2rem);
  font-weight: 900;
  color: var(--white);
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  transition:
    transform 0.08s,
    opacity 0.2s,
    filter 0.2s;
}
.choice.anomaly {
  background: var(--red);
}
.choice.normal {
  background: var(--blue);
}
.choice:active:not(:disabled) {
  transform: scale(0.97);
}
/* prompt 中など、まだ押せないとき。半透明にすると黄色と混ざって濁るので、灰色にする */
.choice:disabled {
  cursor: default;
  background: #8a8a8a;
  border-color: #5c5c5c;
}
/* 自分が選んだ方は色を残して太い枠 */
.choice.chosen:disabled {
  border-color: var(--black);
  box-shadow: 0 0 0 5px var(--black);
}
.choice.chosen.anomaly:disabled {
  background: var(--red);
}
.choice.chosen.normal:disabled {
  background: var(--blue);
}
/* 選ばなかった方 */
.choice.dimmed:disabled {
  background: #d9d9d9;
  border-color: #b5b5b5;
  color: #555555;
}
.revote {
  margin: 0;
  text-align: center;
  background: var(--black);
  color: var(--yellow);
  border-radius: 10px;
  padding: 6px 10px;
  font-size: 1.1rem;
}

/* 横持ち：ボタンを左右に並べ、スクロールせずに押せるようにする */
@media (orientation: landscape) and (max-height: 560px) {
  .buttons {
    flex-direction: row;
  }
  .choice {
    min-height: 96px;
    font-size: clamp(1.8rem, 6vw, 2.6rem);
  }
  .sign-no {
    font-size: 1.8rem;
  }
}
.mark {
  font-size: 1.1rem;
  background: var(--black);
  color: var(--yellow);
  border-radius: 999px;
  padding: 4px 14px;
}

/* 結果 */
.result .label {
  margin: 0;
  background: var(--black);
  color: var(--yellow);
  padding: 4px 18px;
  border-radius: 999px;
  font-size: 1.2rem;
}
.result .answer {
  margin: 0;
  font-size: clamp(1.6rem, 7.5vw, 2.4rem);
  font-weight: 900;
  line-height: 1.35;
}
.truth {
  margin: 0;
  font-size: 1.3rem;
}
.mine {
  margin: 8px 0 0;
  font-size: 1.2rem;
  border-top: 3px solid var(--black);
  padding-top: 12px;
}
.tone-good .big {
  color: var(--black);
}
.tone-bad .big {
  color: var(--red);
}
</style>
