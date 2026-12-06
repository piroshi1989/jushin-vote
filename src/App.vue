<script setup lang="ts">
// パスで画面を切り替える（/screen /admin /vote）。ルーターは使わない
import { defineAsyncComponent } from "vue";
// 観客のスマホ用は混んだ Wi‑Fi でも確実に出るよう、分割せず最初の読み込みに含める
import VotePage from "./pages/VotePage.vue";

const path = location.pathname.replace(/\/+$/, "");

const NotReadyPage = defineAsyncComponent(() => import("./pages/NotReadyPage.vue"));

const page = path === "/screen" || path === "/admin" ? NotReadyPage : VotePage;
</script>

<template>
  <component :is="page" />
</template>
