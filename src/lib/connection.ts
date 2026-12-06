// サーバーとの WebSocket 接続（仕様書 15章）。切れたら待ち時間を延ばしながら再接続し、
// 画面が前面に戻ったときと回線が戻ったときは待たずにつなぎ直す。

import { type ClientMessage, PING, PONG, type ServerMessage } from "../../shared/protocol";

export type ConnStatus = "connecting" | "open" | "reconnecting" | "full";

/** 再接続までの待ち時間：0.5秒、1秒、2秒、4秒、以後5秒。±30％ばらつかせる */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = [500, 1000, 2000, 4000][attempt] ?? 5000;
  return Math.round(base * (0.7 + random() * 0.6));
}

const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;

export interface ConnectionOptions {
  url: () => string;
  onMessage: (msg: ServerMessage) => void;
  onStatus: (status: ConnStatus) => void;
}

export class RoomConnection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = true;
  private full = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: ConnectionOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("online", this.reconnectNow);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("online", this.reconnectNow);
    this.clearTimers();
    this.ws?.close(1000, "bye");
    this.ws = null;
  }

  /** 送れたら true。つながっていなければ false（呼び出し側が再送を受け持つ） */
  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private connect(): void {
    this.clearTimers();
    this.opts.onStatus(this.attempt === 0 && !this.full ? "connecting" : this.full ? "full" : "reconnecting");

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.attempt = 0;
      this.opts.onStatus("open");
      this.pingTimer = setInterval(() => this.ping(), PING_INTERVAL_MS);
    };
    ws.onmessage = (e: MessageEvent) => {
      if (ws !== this.ws || typeof e.data !== "string") return;
      if (e.data === PONG) {
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = null;
        return;
      }
      let msg: ServerMessage;
      try {
        msg = JSON.parse(e.data) as ServerMessage;
      } catch {
        return;
      }
      if (msg.t === "full") {
        this.full = true;
        this.opts.onStatus("full");
        return;
      }
      this.full = false;
      this.opts.onMessage(msg);
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // close が続けて来るので、そちらで扱う
    };
  }

  private scheduleReconnect(): void {
    this.clearTimers();
    if (this.stopped) return;
    this.opts.onStatus(this.full ? "full" : "reconnecting");
    // 満員のときは、すぐに再接続しても入れないので5秒おきにする
    const delay = this.full ? backoffMs(4) : backoffMs(this.attempt);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /** 生存確認。PONG_TIMEOUT_MS 以内に pong が来なければ切れたとみなす */
  private ping(): void {
    if (this.ws?.readyState !== WebSocket.OPEN || this.pongTimer) return;
    this.ws.send(PING);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.reconnectNow();
    }, PONG_TIMEOUT_MS);
  }

  private readonly onVisible = (): void => {
    if (document.visibilityState !== "visible") return;
    // スマホは画面が消えている間に接続が死んでいることがある。生きていれば確かめ、死んでいればすぐつなぎ直す
    if (this.ws?.readyState === WebSocket.OPEN) this.ping();
    else this.reconnectNow();
  };

  private readonly reconnectNow = (): void => {
    if (this.stopped) return;
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.attempt = 0;
    this.connect();
  };

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.retryTimer = this.pingTimer = this.pongTimer = null;
  }
}

/** ws:// か wss:// の URL を、開いているページのホストから作る */
export function wsUrl(query: Record<string, string>): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws?${new URLSearchParams(query).toString()}`;
}
