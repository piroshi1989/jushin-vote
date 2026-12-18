// 使う stages.json の場所（仕様書 7章）。本番の答えを書いた stages.prod.json（git 対象外）があればそちらを使う。
// Worker への組み込みは vite.config.ts が同じ規則で切り替える。
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PROD = fileURLToPath(new URL("../stages.prod.json", import.meta.url));
export const STAGES_FILE = existsSync(PROD) ? PROD : fileURLToPath(new URL("../stages.json", import.meta.url));
export const loadStages = () => JSON.parse(readFileSync(STAGES_FILE, "utf8"));
