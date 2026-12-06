<script setup lang="ts">
// パスで画面を切り替える（/screen /admin /vote）。ルーターは使わない
import { defineAsyncComponent } from "vue";

const path = location.pathname.replace(/\/+$/, "");

const VotePage = defineAsyncComponent(() => import("./pages/VotePage.vue"));
const NotReadyPage = defineAsyncComponent(() => import("./pages/NotReadyPage.vue"));

const page = path === "/screen" || path === "/admin" ? NotReadyPage : VotePage;
</script>

<template>
  <component :is="page" />
</template>
