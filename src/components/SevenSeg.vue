<script setup lang="ts">
// 7セグの数字（/screen の投票中の％）。フォントを読み込まず SVG で描く（回線なしでも同じ形で出る）。
// 棒は角を落とした六角形。消えている棒もうっすら残して電光掲示板らしくし、光る棒だけを SVG のぼかしで光らせる
// （CSS の drop-shadow を全体に掛けると、消えている棒まで光って見えるため）。
// 色は親の CSS の color（currentColor）を使う。桁数は digits（足りない上の桁は全部消えた桁）。
import { computed, useId } from "vue";

const props = withDefaults(defineProps<{ value: number; digits?: number }>(), { digits: 2 });

/** 1桁の大きさ（viewBox の単位）。棒の太さ T、棒どうしのすき間 G */
const W = 100;
const H = 184;
const T = 20;
const G = 3.5;
const PITCH = W + 20; // 桁の間隔

type Pt = [number, number];
const h = T / 2;
// 棒の両端が集まる角の中心
const C = {
  tl: [h, h],
  tr: [W - h, h],
  ml: [h, H / 2],
  mr: [W - h, H / 2],
  bl: [h, H - h],
  br: [W - h, H - h],
} satisfies Record<string, Pt>;

/** 角の中心 p から q への棒。両端をすき間ぶん引っ込め、とがった六角形にする */
function seg(p: Pt, q: Pt): string {
  const horizontal = p[1] === q[1];
  if (horizontal) {
    const y = p[1];
    const x0 = p[0] + G;
    const x1 = q[0] - G;
    return [
      [x0, y],
      [x0 + h, y - h],
      [x1 - h, y - h],
      [x1, y],
      [x1 - h, y + h],
      [x0 + h, y + h],
    ]
      .map((v) => v.join(","))
      .join(" ");
  }
  const x = p[0];
  const y0 = p[1] + G;
  const y1 = q[1] - G;
  return [
    [x, y0],
    [x + h, y0 + h],
    [x + h, y1 - h],
    [x, y1],
    [x - h, y1 - h],
    [x - h, y0 + h],
  ]
    .map((v) => v.join(","))
    .join(" ");
}

// a：上、b：右上、c：右下、d：下、e：左下、f：左上、g：中
const SEGS: Record<string, string> = {
  a: seg(C.tl, C.tr),
  b: seg(C.tr, C.mr),
  c: seg(C.mr, C.br),
  d: seg(C.bl, C.br),
  e: seg(C.ml, C.bl),
  f: seg(C.tl, C.ml),
  g: seg(C.ml, C.mr),
};
const ON: Record<string, string> = {
  "0": "abcdef",
  "1": "bc",
  "2": "abged",
  "3": "abgcd",
  "4": "fgbc",
  "5": "afgcd",
  "6": "afgedc",
  "7": "abc",
  "8": "abcdefg",
  "9": "abcdfg",
  " ": "",
};

const cells = computed(() => {
  const n = Math.max(0, Math.round(props.value));
  const text = String(n).padStart(props.digits, " ").slice(-Math.max(props.digits, String(n).length));
  return [...text].map((ch, i) => ({
    x: i * PITCH,
    segs: Object.entries(SEGS).map(([name, points]) => ({ name, points, on: (ON[ch] ?? "").includes(name) })),
  }));
});
const glowId = `seg-glow-${useId()}`;
// 光のにじみは viewBox の外にはみ出して描く（.seven の overflow: visible）。余白を取ると数字が小さく見えるため
const viewBox = computed(() => `0 0 ${(cells.value.length - 1) * PITCH + W} ${H}`);
</script>

<template>
  <svg class="seven" :viewBox="viewBox" role="img" :aria-label="String(Math.round(value))">
    <defs>
      <filter :id="glowId" x="-40%" y="-40%" width="180%" height="180%">
        <feGaussianBlur in="SourceGraphic" stdDeviation="3" result="near" />
        <feGaussianBlur in="SourceGraphic" stdDeviation="12" result="far" />
        <feMerge>
          <feMergeNode in="far" />
          <feMergeNode in="far" />
          <feMergeNode in="near" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
    </defs>
    <g v-for="(c, i) in cells" :key="i" :transform="`translate(${c.x} 0)`">
      <polygon v-for="s in c.segs.filter((x) => !x.on)" :key="s.name" :points="s.points" class="off" />
      <g :filter="`url(#${glowId})`">
        <polygon v-for="s in c.segs.filter((x) => x.on)" :key="s.name" :points="s.points" class="on" />
      </g>
    </g>
  </svg>
</template>

<style scoped>
.seven {
  display: block;
  height: 100%;
  width: auto;
  overflow: visible;
  /* 少し傾けて、電光掲示板らしく */
  transform: skewX(-7deg);
}
polygon {
  fill: currentColor;
}
.off {
  opacity: 0.06;
}
.on {
  opacity: 1;
}
</style>
