<script setup lang="ts">
// /screen の投票の残り秒数（仕様書 4章 voting）。数字を輪で囲み、輪が減っていく。残り5秒からは赤くして1秒ごとに跳ねさせる。
// 大きさは /screen の枠の幅（cqw）で決める。
import { computed } from "vue";

const props = defineProps<{ remaining: number; total: number }>();

const hurry = computed(() => props.remaining <= 5);
/** 輪の残り（0〜1） */
const ratio = computed(() => (props.total > 0 ? Math.min(1, Math.max(0, props.remaining / props.total)) : 0));
</script>

<template>
  <div class="ring" :class="{ hurry }" :style="{ '--p': ratio }" role="timer" :aria-label="`残り${remaining}秒`">
    <!-- key を秒ごとに変えて、数字が変わるたびに動きを付け直す -->
    <span :key="remaining" class="num">{{ remaining }}</span>
  </div>
</template>

<style scoped>
@property --p {
  syntax: "<number>";
  inherits: false;
  initial-value: 1;
}
.ring {
  --size: 17cqw;
  --c: var(--yellow);
  position: relative;
  width: var(--size);
  height: var(--size);
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: conic-gradient(var(--c) calc(var(--p) * 1turn), rgba(255, 255, 255, 0.14) 0);
  /* 1秒ごとに届く残りを、輪はなめらかに減らす */
  transition: --p 1s linear;
}
/* 内側をくり抜いて輪にする */
.ring::before {
  content: "";
  position: absolute;
  inset: calc(var(--size) * 0.075);
  border-radius: 50%;
  background: var(--black);
}
.num {
  position: relative;
  font-size: calc(var(--size) * 0.62);
  font-weight: 900;
  line-height: 1;
  color: var(--c);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.04em;
}
.hurry {
  --c: #ff4a3d;
  animation: alarm 1s ease-out infinite;
}
.hurry .num {
  animation: beat 0.45s cubic-bezier(0.2, 1.6, 0.4, 1) both;
}
@keyframes beat {
  from {
    transform: scale(1.45);
  }
  to {
    transform: scale(1);
  }
}
@keyframes alarm {
  from {
    box-shadow: 0 0 0 0 rgba(255, 74, 61, 0.7);
  }
  to {
    box-shadow: 0 0 0 calc(var(--size) * 0.12) rgba(255, 74, 61, 0);
  }
}
@media (prefers-reduced-motion: reduce) {
  .ring,
  .num {
    animation: none !important;
    transition: none;
  }
}
</style>
