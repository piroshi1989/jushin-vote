import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

/** 本番の答えを書いた設定（git 対象外。仕様書 7章）。無ければダミーの stages.json */
const PROD_STAGES = fileURLToPath(new URL("./stages.prod.json", import.meta.url));
const DUMMY_STAGES = fileURLToPath(new URL("./stages.json", import.meta.url));
const VIRTUAL = "\0jushin-stages";
/** このリポジトリの場所（fs.deny をこの直下に限るため。node_modules の dist などを止めない） */
const ROOT = fileURLToPath(new URL(".", import.meta.url)).replace(/\\/g, "/").replace(/\/$/, "");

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
    // Worker の側だけ。画面の側（client）で /@id/__x00__jushin-stages を開いても答えを返さない
    applyToEnvironment: (env) => env.config.consumer === "server",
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
    // 同じ Wi‑Fi の誰かが URL で答え・動画・鍵を取れないようにする（/stages.prod.json?raw、/media/…、/dist/… など）。
    // Worker への答えの組み込みは上の仮想モジュールなので、ここで拒否しても影響しない
    fs: {
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.dev.vars*",
        "**/stages*.json",
        `${ROOT}/media/**`,
        `${ROOT}/dist/**`,
        `${ROOT}/.wrangler/**`,
        `${ROOT}/.claude/**`,
        "**/*.{mp4,mov,webm,mp3,m4a,wav,ogg,opus,flac}",
      ],
    },
  },
});
