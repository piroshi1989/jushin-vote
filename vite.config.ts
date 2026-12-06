import { cloudflare } from "@cloudflare/vite-plugin";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vue(), cloudflare()],
  server: {
    // WSL2 で起動して Windows の Chrome や同じ Wi‑Fi のスマホから開けるようにする
    host: true,
  },
});
