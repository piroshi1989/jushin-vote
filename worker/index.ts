// 入り口の Worker。/ws と /api/* だけがここを通る（ほかは静的ファイル）。

import { STAGES } from "./config";

export { Room } from "./room";

/** 部屋は固定の名前で1つだけ（仕様書 20章） */
const ROOM_NAME = "main";
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;

const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...NO_STORE } });
}

function keyMatches(given: string | null, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const a = enc.encode(given);
  const b = enc.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return text("WebSocket で接続してください", 426);

      const role = url.searchParams.get("role");
      const headers = new Headers(request.headers);
      headers.delete("X-Room-Role");
      headers.delete("X-Room-Device");

      if (role === "vote") {
        const device = url.searchParams.get("device");
        if (!device || !DEVICE_RE.test(device)) return text("端末IDが不正です", 400);
        headers.set("X-Room-Device", device);
      } else if (role === "screen" || role === "admin") {
        if (!keyMatches(url.searchParams.get("key"), env.ADMIN_KEY)) return text("鍵が違います", 401);
      } else {
        return text("role が不正です", 400);
      }
      headers.set("X-Room-Role", role);

      const stub = env.ROOM.getByName(ROOM_NAME);
      return stub.fetch(new Request(request.url, { headers }));
    }

    if (url.pathname === "/api/stages") {
      if (!keyMatches(url.searchParams.get("key"), env.ADMIN_KEY)) return text("鍵が違います", 401);
      return Response.json(STAGES, { headers: NO_STORE });
    }

    return text("Not Found", 404);
  },
} satisfies ExportedHandler<Env>;
