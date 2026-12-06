// サーバーとの WebSocket 接続（仕様書 15章）。切れたら待ち時間を延ばしながら再接続し、
// 画面が前面に戻ったときと回線が戻ったときは、接続が生きているかをすぐ確かめる。

import { type ClientMessage, PING, PONG, type ServerMessage } from "../../shared/protocol";

export type ConnStatus = "connecting" | "open" | "reconnecting" | "full";

/** 再接続までの待ち時間：0.5秒、1秒、2秒、4秒、以後5秒。±30％ばらつかせる */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = [500, 1000, 2000, 4000][attempt] ?? 5000;
  return Math.round(base * (0.7 + random() * 0.6));
}

/** 定期の生存確認の間隔と、応答を待つ時間 */
export const PING_INTERVAL_MS = 30_000;
export const PONG_TIMEOUT_MS = 10_000;
/** 画面復帰・回線復帰・再送のときの生存確認は短く待つ（投票時間は15秒しかない） */
export const PROBE_TIMEOUT_MS = 3_000;
/** これより長く画面が隠れていたら、確かめずにつなぎ直す（iOS は死んだ接続を OPEN のまま見せることがある） */
export const HIDDEN_RECONNECT_MS = 3_000;
/** 接続を始めてから最初のメッセージが届くまでの制限時間。不通の回線ではブラウザが失敗を知らせるまで長く待つことがある */
export const CONNECT_TIMEOUT_MS = 5_000;

export interface ConnectionOptions {
  url: () => string;
  onMessage: (msg: ServerMessage) => void;
  onStatus: (status: ConnStatus) => void;
  /** テスト用に差し替える */
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
}

export class RoomConnection {
  private ws: WebSocket | null = null;
  /** 続けて失敗した回数。サーバーから最初のメッセージが届いたら0に戻す */
  private attempt = 0;
  private stopped = true;
  /** 一度でもつながったか（「接続中」と「再接続中」の出し分け） */
  private everHealthy = false;
  /** いまの接続でサーバーからメッセージを受け取ったか */
  private healthy = false;
  private full = false;
  private hiddenAt: number | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  /** いま待っている pong の期限 */
  private pongDeadline = 0;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly WS: typeof WebSocket;
  private readonly now: () => number;

  constructor(private readonly opts: ConnectionOptions) {
    this.WS = opts.WebSocketImpl ?? WebSocket;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("pageshow", this.onPageShow);
    window.addEventListener("online", this.onOnline);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("pageshow", this.onPageShow);
    window.removeEventListener("online", this.onOnline);
    this.clearTimers();
    this.ws?.close(1000, "bye");
    this.ws = null;
  }

  /** 送れたら true。つながっていなければ false（呼び出し側が再送を受け持つ） */
  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== this.WS.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /**
   * 接続が生きているかを短い待ち時間で確かめる。応答がなければつなぎ直す。
   * 投票の受付確認が来ないときに呼ぶ（Wi‑Fi の瞬断は close が来ないことがある）。
   */
  probe(): void {
    if (this.stopped) return;
    if (this.ws?.readyState === this.WS.OPEN) this.ping(PROBE_TIMEOUT_MS);
    else if (this.ws?.readyState !== this.WS.CONNECTING) this.reconnectNow();
  }

  private connect(): void {
    this.clearTimers();
    this.healthy = false;
    this.emitWaitingStatus();

    let ws: WebSocket;
    try {
      ws = new this.WS(this.opts.url());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let opened = false;
    this.connectTimer = setTimeout(() => {
      // 開かない、または開いたのに何も届かない
      if (ws !== this.ws) return;
      this.ws = null;
      ws.close();
      if (!opened) this.full = false;
      this.scheduleReconnect();
    }, CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (ws !== this.ws) return;
      opened = true;
      // ここではまだ「接続中」のまま。満員の通知だけ来て切られることがあるので、
      // 最初の state が届いてから「つながった」とする
      this.pingTimer = setInterval(() => this.ping(PONG_TIMEOUT_MS), PING_INTERVAL_MS);
    };
    ws.onmessage = (e: MessageEvent) => {
      if (ws !== this.ws || typeof e.data !== "string") return;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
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
      if (!this.healthy) {
        this.healthy = true;
        this.everHealthy = true;
        this.full = false;
        this.attempt = 0;
        this.opts.onStatus("open");
      }
      this.opts.onMessage(msg);
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      // 開く前に失敗したのは回線の問題。満員の表示を続けない
      if (!opened) this.full = false;
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // close が続けて来るので、そちらで扱う
    };
  }

  private emitWaitingStatus(): void {
    this.opts.onStatus(this.full ? "full" : this.everHealthy ? "reconnecting" : "connecting");
  }

  private scheduleReconnect(): void {
    this.clearTimers();
    if (this.stopped) return;
    this.healthy = false;
    this.emitWaitingStatus();
    // 満員のときは、すぐに再接続しても入れないので5秒おきにする
    const delay = this.full ? backoffMs(4) : backoffMs(this.attempt);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /**
   * 生存確認。timeoutMs 以内に pong が来なければ切れたとみなす。
   * すでに確認中なら ping は送り直さず、今回の期限のほうが早ければ期限を前に倒す
   * （定期の10秒待ちの最中に、回線復帰や再送で3秒の確認が来た場合）
   */
  private ping(timeoutMs: number): void {
    if (this.ws?.readyState !== this.WS.OPEN) return;
    const deadline = this.now() + timeoutMs;
    if (this.pongTimer) {
      if (deadline >= this.pongDeadline) return;
      clearTimeout(this.pongTimer);
    } else {
      this.ws.send(PING);
    }
    this.pongDeadline = deadline;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.reconnectNow();
    }, timeoutMs);
  }

  private readonly onVisibility = (): void => {
    if (document.visibilityState === "hidden") {
      this.hiddenAt = this.now();
      return;
    }
    const hiddenFor = this.hiddenAt === null ? 0 : this.now() - this.hiddenAt;
    this.hiddenAt = null;
    if (hiddenFor >= HIDDEN_RECONNECT_MS) this.reconnectNow();
    else this.probe();
  };

  private readonly onPageShow = (e: PageTransitionEvent): void => {
    // 戻る・進むのキャッシュから復元されたページは、接続が死んでいる
    if (e.persisted) this.reconnectNow();
  };

  private readonly onOnline = (): void => {
    if (this.stopped) return;
    // つながっている接続は切らずに確かめるだけにする。
    // 接続を試している最中のものは不通の回線で始めたものなので、作り直す
    if (this.ws?.readyState === this.WS.OPEN) this.probe();
    else this.reconnectNow();
  };

  private reconnectNow(): void {
    if (this.stopped) return;
    const old = this.ws;
    this.ws = null;
    old?.close();
    this.attempt = 0;
    this.connect();
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.retryTimer = this.pingTimer = this.pongTimer = this.connectTimer = null;
  }
}

/** ws:// か wss:// の URL を、開いているページのホストから作る */
export function wsUrl(query: Record<string, string>): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws?${new URLSearchParams(query).toString()}`;
}
