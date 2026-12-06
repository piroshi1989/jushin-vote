<script setup lang="ts">
// 病院の呼び出し表示板のような、場面の進み具合（仕様書 1章「番号の案内板が進んでいく見た目」）。
// /screen の中で使い、大きさは /screen の枠の幅（cqw）で決める。場面の数は view.totalStages から受け取る。
// 終わった場面は塗りつぶし、いまの場面は光らせ、先の場面は枠だけ。
import { computed } from "vue";

const props = withDefaults(
  defineProps<{
    total: number;
    /** いまの場面番号（1始まり） */
    current: number;
    size?: "big" | "small";
    /** 番号の下に出す場面名（big のときだけ出す） */
    titles?: readonly string[];
    /** 前の番号からいまの番号へ、光が進むように動かす（intro） */
    advance?: boolean;
    /** いまの場面も終わった扱いにする（正解・時間切れの result） */
    cleared?: boolean;
    /** いまの場面でやり直し（戻された） */
    retry?: boolean;
    /** 全部終わった（ending） */
    allDone?: boolean;
  }>(),
  { size: "small", titles: () => [], advance: false, cleared: false, retry: false, allDone: false },
);

const items = computed(() =>
  Array.from({ length: Math.max(0, props.total) }, (_, i) => {
    const no = i + 1;
    const isCurrent = !props.allDone && no === props.current;
    const done = props.allDone || no < props.current || (isCurrent && props.cleared);
    return {
      no,
      title: props.titles[i] ?? "",
      state: done ? "done" : isCurrent ? "current" : "future",
      // いまの番号の1つ前は、intro の頭では光っていて、そこから塗りつぶしに変わる
      leaving: props.advance && no === props.current - 1,
      arriving: props.advance && isCurrent,
      clearing: isCurrent && props.cleared,
      shaking: isCurrent && props.retry,
      // 番号のあいだの線：次の番号まで進んでいれば点ける
      lineOn: props.allDone || no + 1 <= props.current,
      lineGrow: props.advance && no === props.current - 1,
      delay: `${i * 0.08}s`,
    };
  }),
);

const label = computed(() =>
  props.allDone ? `全${props.total}番 すべて終了` : `全${props.total}番のうち ${props.current}番目`,
);
</script>

<template>
  <div class="track" :class="[`size-${size}`, { 'all-done': allDone }]" role="img" :aria-label="label">
    <template v-for="(it, i) in items" :key="it.no">
      <div class="slot">
        <div
          class="box"
          :class="[
            `is-${it.state}`,
            { leaving: it.leaving, arriving: it.arriving, clearing: it.clearing, shaking: it.shaking },
          ]"
          :style="allDone ? { animationDelay: it.delay } : undefined"
        >
          <span class="no">{{ it.no }}</span>
        </div>
        <span v-if="size === 'big' && it.title" class="title" :class="`is-${it.state}`">{{ it.title }}</span>
      </div>
      <div v-if="i < items.length - 1" class="line" :class="{ on: it.lineOn, grow: it.lineGrow }" />
    </template>
  </div>
</template>

<style scoped>
.track {
  /* 1つの箱の大きさ。ほかの寸法はこれを基にする */
  --box: 3.2cqw;
  --line: 1.2cqw;
  display: inline-flex;
  align-items: flex-start;
  background: var(--black);
  border-radius: calc(var(--box) * 0.35);
  padding: calc(var(--box) * 0.25) calc(var(--box) * 0.4);
  box-shadow: 0 0.3cqw 0 rgba(0, 0, 0, 0.25);
}
.size-big {
  --box: 7.2cqw;
  --line: 3cqw;
  padding: calc(var(--box) * 0.28) calc(var(--box) * 0.45) calc(var(--box) * 0.2);
}
.slot {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: calc(var(--box) * 0.12);
  width: var(--box);
}
/* 光った箱は大きくなるので、場面名との間をあける */
.size-big .slot {
  gap: calc(var(--box) * 0.3);
}
.box {
  width: var(--box);
  height: var(--box);
  border-radius: calc(var(--box) * 0.18);
  display: grid;
  place-items: center;
  font-weight: 900;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
.no {
  font-size: calc(var(--box) * 0.68);
}

/* 先の場面：枠だけ */
.box.is-future {
  border: calc(var(--box) * 0.06) solid #5a5a5a;
  color: #6e6e6e;
}
/* 終わった場面：黄色で塗りつぶし */
.box.is-done {
  background: var(--yellow);
  color: var(--black);
}
/* いまの場面：白く光らせる */
.box.is-current {
  background: var(--white);
  color: var(--black);
  box-shadow:
    0 0 0 calc(var(--box) * 0.07) var(--yellow),
    0 0 calc(var(--box) * 0.45) calc(var(--box) * 0.08) rgba(254, 244, 3, 0.75);
  transform: scale(1.12);
  animation: glow 1.1s ease-in-out infinite alternate;
}

.title {
  font-size: calc(var(--box) * 0.22);
  line-height: 1.2;
  text-align: center;
  white-space: nowrap;
  color: #8a8a8a;
}
.title.is-done {
  color: var(--yellow);
}
.title.is-current {
  color: var(--white);
}

.line {
  flex: none;
  width: var(--line);
  height: calc(var(--box) * 0.1);
  margin-top: calc(var(--box) * 0.45);
  background: #3a3a3a;
  position: relative;
  overflow: hidden;
}
.line.on::after {
  content: "";
  position: absolute;
  inset: 0;
  background: var(--yellow);
}

/* ---- 動き ---- */
@keyframes glow {
  from {
    box-shadow:
      0 0 0 calc(var(--box) * 0.07) var(--yellow),
      0 0 calc(var(--box) * 0.2) 0 rgba(254, 244, 3, 0.5);
  }
  to {
    box-shadow:
      0 0 0 calc(var(--box) * 0.07) var(--yellow),
      0 0 calc(var(--box) * 0.6) calc(var(--box) * 0.12) rgba(254, 244, 3, 0.9);
  }
}
/* intro：前の番号は光った状態から塗りつぶしへ */
@keyframes leave {
  0%,
  30% {
    background: var(--white);
    transform: scale(1.12);
    box-shadow: 0 0 calc(var(--box) * 0.45) calc(var(--box) * 0.08) rgba(254, 244, 3, 0.75);
  }
  100% {
    background: var(--yellow);
    transform: scale(1);
    box-shadow: none;
  }
}
.box.leaving {
  animation: leave 0.5s ease-out both;
}
/* 線が前の番号から伸びる */
@keyframes grow {
  from {
    transform: scaleX(0);
  }
  to {
    transform: scaleX(1);
  }
}
.line.grow::after {
  transform-origin: left center;
  animation: grow 0.3s 0.35s ease-in both;
}
/* いまの番号に光が着く */
@keyframes arrive {
  0%,
  55% {
    background: transparent;
    color: #6e6e6e;
    transform: scale(1);
    box-shadow: inset 0 0 0 calc(var(--box) * 0.06) #5a5a5a;
  }
  /* 灰色を経由しないよう、光は一気に点ける */
  57% {
    background: var(--white);
    color: var(--black);
    transform: scale(1.1);
  }
  78% {
    transform: scale(1.3);
  }
  100% {
    transform: scale(1.12);
  }
}
.box.arriving {
  animation:
    arrive 1.05s ease-out both,
    glow 1.1s 1.05s ease-in-out infinite alternate;
}
/* 正解・時間切れ：いまの番号が塗りつぶされる */
@keyframes clear {
  0% {
    background: var(--white);
    transform: scale(1.12);
  }
  50% {
    transform: scale(1.35);
  }
  100% {
    background: var(--yellow);
    transform: scale(1);
  }
}
.box.clearing {
  animation: clear 0.6s 0.25s ease-out both;
}
/* 戻された：いまの番号が震える */
@keyframes shake {
  0%,
  100% {
    translate: 0 0;
  }
  20%,
  60% {
    translate: calc(var(--box) * -0.12) 0;
  }
  40%,
  80% {
    translate: calc(var(--box) * 0.12) 0;
  }
}
.box.shaking {
  background: var(--red);
  color: var(--white);
  box-shadow: 0 0 0 calc(var(--box) * 0.07) var(--white);
  animation: shake 0.5s 0.2s ease-in-out both;
}
/* ending：順に点く */
@keyframes lit {
  from {
    transform: scale(0.4);
    opacity: 0;
  }
  70% {
    transform: scale(1.2);
    opacity: 1;
  }
  to {
    transform: scale(1);
  }
}
.all-done .box.is-done {
  animation: lit 0.45s ease-out both;
}

@media (prefers-reduced-motion: reduce) {
  .box,
  .line::after {
    animation: none !important;
  }
}
</style>
