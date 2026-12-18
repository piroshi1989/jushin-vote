import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

/** 本番の答えを書いた設定（git 対象外。仕様書 7章） */
const PROD_STAGES = fileURLToPath(new URL("./stages.prod.json", import.meta.url));

/**
 * stages.prod.json があれば、Worker（worker/config.ts）が読む stages.json をそちらに差し替える。
 * 公開リポジトリに答えを載せずに本番の答えでビルドするため。テスト（vitest）はこの設定を使わないので、ダミーのまま。
 */
function prodStages(): Plugin {
  return {
    name: "jushin-prod-stages",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "../stages.json" || !importer?.replace(/\\/g, "/").split("?")[0].endsWith("/worker/config.ts")) return null;
      return existsSync(PROD_STAGES) ? PROD_STAGES : null;
    },
    buildStart() {
      if (existsSync(PROD_STAGES)) console.log("[stages] stages.prod.json（本番の答え）を使います");
    },
  };
}

export default defineConfig({
  plugins: [prodStages(), vue(), cloudflare()],
  server: {
    // WSL2 で起動して Windows の Chrome や同じ Wi‑Fi のスマホから開けるようにする
    host: true,
  },
});
