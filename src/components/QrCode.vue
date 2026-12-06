<script setup lang="ts">
// 投票ページの QR コード（仕様書 16章）。SVG で描くので、大きさは親の要素で決める。
import qrcode from "qrcode-generator";
import { computed } from "vue";

const props = withDefaults(defineProps<{ value: string; margin?: number }>(), { margin: 4 });

const qr = computed(() => {
  // 型番は 0（内容に合わせて自動）、誤り訂正は M
  const q = qrcode(0, "M");
  q.addData(props.value);
  q.make();
  const count = q.getModuleCount();
  const m = props.margin;
  // 暗いマスを1つずつ小さな四角にして、1本の path にまとめる
  let d = "";
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (q.isDark(row, col)) d += `M${col + m} ${row + m}h1v1h-1z`;
    }
  }
  return { size: count + m * 2, d };
});
</script>

<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    :viewBox="`0 0 ${qr.size} ${qr.size}`"
    width="100%"
    height="100%"
    shape-rendering="crispEdges"
    role="img"
    aria-label="投票ページのQRコード"
  >
    <rect x="0" y="0" :width="qr.size" :height="qr.size" fill="#ffffff" />
    <path :d="qr.d" fill="#000000" />
  </svg>
</template>
