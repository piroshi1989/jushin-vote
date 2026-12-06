<script setup lang="ts">
// パスで画面を切り替える（/screen /admin /vote）。ルーターは使わない
import { defineAsyncComponent } from "vue";
// 観客のスマホ用は混んだ Wi‑Fi でも確実に出るよう、分割せず最初の読み込みに含める
import VotePage from "./pages/VotePage.vue";
import { takeAdminKey } from "./lib/adminKey";

const path = location.pathname.replace(/\/+$/, "");

// 鍵をすぐアドレスバーから消す（画面の読み込みを待つ間も映さないように）。画面側でもう一度呼んで受け取る
if (path === "/screen" || path === "/admin") takeAdminKey();

const ScreenPage = defineAsyncComponent(() => import("./pages/ScreenPage.vue"));
const NotReadyPage = defineAsyncComponent(() => import("./pages/NotReadyPage.vue"));

const page = path === "/screen" ? ScreenPage : path === "/admin" ? NotReadyPage : VotePage;
</script>

<template>
  <component :is="page" />
</template>
