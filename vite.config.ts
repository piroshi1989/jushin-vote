import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

/** 本番の答えを書いた設定（git 対象外。仕様書 7章）。無ければダミーの stages.json */
const PROD_STAGES = fileURLToPath(new URL("./stages.prod.json", import.meta.url));
const DUMMY_STAGES = fileURLToPath(new URL("./stages.json", import.meta.url));
const VIRTUAL = "\0jushin-stages";

/**
 * Worker（worker/config.ts）が読む stages.json を、stages.prod.json があればそちらに差し替える。
 * 公開リポジトリに答えを載せずに本番の答えでビルドするため。テスト（vitest）はこの設定を使わないので、ダミーのまま。
 * 開発サーバーは両方のファイルを URL で渡さない（下の fs.deny）ので、ファイルを直接読んで仮想モジュールとして渡す。
 */
function prodStages(): Plugin {
  const file = () => (existsSync(PROD_STAGES) ? PROD_STAGES : DUMMY_STAGES);
  return {
    name: "jushin-prod-stages",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "../stages.json" || !importer?.replace(/\\/g, "/").split("?")[0].endsWith("/worker/config.ts")) return null;
      return VIRTUAL;
    },
    load(id) {
      if (id !== VIRTUAL) return null;
      this.addWatchFile(file());
      return `export default ${readFileSync(file(), "utf8")};`;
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
    // 同じ Wi‑Fi の誰かが /stages.prod.json?raw などで答えを取れないようにする（Worker への組み込みには影響しない）
    fs: { deny: ["stages.json", "stages.prod.json", "**/stages*.json"] },
  },
});
