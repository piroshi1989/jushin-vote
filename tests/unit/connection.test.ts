// RoomConnection（src/lib/connection.ts）の再接続・生存確認・画面復帰の動き。
// WebSocket は偽物、document と window は EventTarget に差し替え、タイマーは偽物で進める。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PING, PONG, type ServerMessage } from "../../shared/protocol";
import {
  CONNECT_TIMEOUT_MS,
  type ConnStatus,
  HIDDEN_RECONNECT_MS,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  RoomConnection,
} from "../../src/lib/connection";

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  closedByClient = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closedByClient = true;
    this.readyState = FakeSocket.CLOSED;
  }
  // ↓ テストからサーバー側・回線側の出来事を起こす
  open(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(data: unknown): void {
    const raw = typeof data === "string" || data instanceof ArrayBuffer ? data : JSON.stringify(data);
    this.onmessage?.({ data: raw });
  }
  drop(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

const STATE = { t: "state", view: { rev: 1 } };

let doc: EventTarget & { visibilityState: DocumentVisibilityState };
let win: EventTarget;
let statuses: ConnStatus[];
let messages: ServerMessage[];
let conn: RoomConnection;

const sockets = () => FakeSocket.all;
const last = () => {
  const s = FakeSocket.all.at(-1);
  if (!s) throw new Error("socket がない");
  return s;
};
const lastStatus = () => statuses.at(-1);

function setVisibility(v: DocumentVisibilityState): void {
  doc.visibilityState = v;
  doc.dispatchEvent(new Event("visibilitychange"));
}

/** 最初の state まで受け取った、つながった状態にする */
function connected(): FakeSocket {
  conn.start();
  const ws = last();
  ws.open();
  ws.receive(STATE);
  return ws;
}

beforeEach(() => {
  vi.useFakeTimers();
  // 待ち時間のばらつきをなくす（backoffMs は基準の値ちょうどになる）
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  FakeSocket.all = [];
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  win = new EventTarget();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  statuses = [];
  messages = [];
  conn = new RoomConnection({
    url: () => "ws://test/ws",
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
  });
});

afterEach(() => {
  conn.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("接続の状態", () => {
  it("開いただけでは「接続中」のまま。最初のメッセージで「つながった」になる", () => {
    conn.start();
    expect(lastStatus()).toBe("connecting");
    last().open();
    expect(lastStatus()).toBe("connecting");
    last().receive(STATE);
    expect(lastStatus()).toBe("open");
    expect(messages).toEqual([STATE]);
  });

  it("一度つながったあとに切れたら「再接続中」で、0.5秒後につなぎ直す", () => {
    connected().drop();
    expect(lastStatus()).toBe("reconnecting");
    vi.advanceTimersByTime(499);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);
  });

  it("続けて失敗すると待ち時間が 0.5→1→2→4→5秒 と延びる", () => {
    conn.start();
    const waits = [500, 1000, 2000, 4000, 5000, 5000];
    for (const [i, ms] of waits.entries()) {
      last().drop();
      vi.advanceTimersByTime(ms - 1);
      expect(sockets()).toHaveLength(i + 1);
      vi.advanceTimersByTime(1);
      expect(sockets()).toHaveLength(i + 2);
    }
    // 一度もつながっていないので「接続中」のまま
    expect(statuses).not.toContain("reconnecting");
  });

  it("つながったら待ち時間が最初に戻る", () => {
    conn.start();
    last().drop();
    vi.advanceTimersByTime(500);
    last().drop();
    vi.advanceTimersByTime(1000);
    last().open();
    last().receive(STATE);
    last().drop();
    vi.advanceTimersByTime(500);
    expect(sockets()).toHaveLength(4);
  });

  it("満員なら「満員」を出し、5秒おきに試す", () => {
    conn.start();
    last().open();
    last().receive({ t: "full" });
    expect(lastStatus()).toBe("full");
    last().drop();
    expect(lastStatus()).toBe("full");
    vi.advanceTimersByTime(4999);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);
    expect(lastStatus()).toBe("full");
    // 入れたら「つながった」
    last().open();
    last().receive(STATE);
    expect(lastStatus()).toBe("open");
    expect(messages).toEqual([STATE]); // full は onMessage に渡さない
  });

  it("満員のあと、開く前に失敗したら回線の問題なので「満員」の表示をやめる", () => {
    conn.start();
    last().open();
    last().receive({ t: "full" });
    last().drop();
    vi.advanceTimersByTime(5000);
    last().drop(); // 開く前に失敗
    expect(lastStatus()).toBe("connecting");
  });

  it("古い接続から届いたメッセージ・読めないメッセージは無視する", () => {
    const old = connected();
    conn.probe(); // ping を送って応答待ちにする
    vi.advanceTimersByTime(PROBE_TIMEOUT_MS); // 応答がないのでつなぎ直す
    expect(sockets()).toHaveLength(2);
    old.receive({ t: "presence", count: 9 });
    last().open();
    last().receive("{こわれた");
    last().receive(new ArrayBuffer(1));
    expect(messages).toEqual([STATE]);
  });

  it("接続が5秒開かなければ切って、待ち時間をおいてつなぎ直す", () => {
    conn.start();
    const first = last();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
    expect(first.closedByClient).toBe(false);
    vi.advanceTimersByTime(1);
    expect(first.closedByClient).toBe(true);
    expect(lastStatus()).toBe("connecting");
    vi.advanceTimersByTime(500);
    expect(sockets()).toHaveLength(2);
  });

  it("開いても5秒何も届かなければ切ってつなぎ直す。届けば切らない", () => {
    conn.start();
    last().open();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(sockets()[0]?.closedByClient).toBe(true);
    vi.advanceTimersByTime(500);
    last().open();
    last().receive(STATE);
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS * 2);
    expect(sockets()).toHaveLength(2);
    expect(lastStatus()).toBe("open");
  });

  it("send はつながっているときだけ送り、そうでなければ false を返す", () => {
    conn.start();
    expect(conn.send({ t: "vote", roundId: "r1", choice: "anomaly" })).toBe(false);
    last().open();
    expect(conn.send({ t: "vote", roundId: "r1", choice: "anomaly" })).toBe(true);
    expect(last().sent).toEqual([JSON.stringify({ t: "vote", roundId: "r1", choice: "anomaly" })]);
  });

  it("stop のあとは切れてもつなぎ直さず、画面復帰にも反応しない", () => {
    const ws = connected();
    conn.stop();
    expect(ws.closedByClient).toBe(true);
    ws.drop();
    setVisibility("visible");
    win.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(60_000);
    expect(sockets()).toHaveLength(1);
  });
});

describe("生存確認", () => {
  it("30秒ごとに ping を送り、pong が来れば何もしない", () => {
    const ws = connected();
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(ws.sent).toEqual([PING]);
    ws.receive(PONG);
    vi.advanceTimersByTime(PONG_TIMEOUT_MS);
    expect(sockets()).toHaveLength(1);
    expect(messages).toEqual([STATE]); // pong は onMessage に渡さない
  });

  it("pong が10秒来なければ、待たずにつなぎ直す", () => {
    const ws = connected();
    vi.advanceTimersByTime(PING_INTERVAL_MS + PONG_TIMEOUT_MS - 1);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(ws.closedByClient).toBe(true);
    expect(sockets()).toHaveLength(2);
    expect(lastStatus()).toBe("reconnecting");
  });

  it("probe：開いていれば3秒だけ pong を待つ", () => {
    const ws = connected();
    conn.probe();
    conn.probe(); // 確認中は重ねて送らない
    expect(ws.sent).toEqual([PING]);
    vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);
  });

  it("probe：pong が来れば切らない", () => {
    const ws = connected();
    conn.probe();
    ws.receive(PONG);
    vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
    expect(sockets()).toHaveLength(1);
  });

  it("probe：定期の確認（10秒待ち）の最中でも、3秒で見切る", () => {
    const ws = connected();
    vi.advanceTimersByTime(PING_INTERVAL_MS); // 定期の ping を送って10秒待ち
    conn.probe();
    expect(ws.sent).toEqual([PING]); // ping は重ねて送らない
    vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);
  });

  it("probe の3秒待ちの最中に定期の確認が来ても、期限を延ばさない", () => {
    const ws = connected();
    vi.advanceTimersByTime(PING_INTERVAL_MS - 1000);
    conn.probe(); // 期限は 1秒後の定期の ping から数えて2秒後
    vi.advanceTimersByTime(1000); // 定期の ping（10秒待ち）
    expect(ws.sent).toEqual([PING]);
    vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1000 - 1);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(2);
  });

  it("probe：再接続を待っている間なら、待たずにつなぎ直す", () => {
    connected().drop();
    expect(sockets()).toHaveLength(1);
    conn.probe();
    expect(sockets()).toHaveLength(2);
    // 予定していた再接続は取り消されている（接続の制限時間の手前まで見る）
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS - 1);
    expect(sockets()).toHaveLength(2);
  });

  it("probe：接続を試している最中なら何もしない", () => {
    conn.start();
    conn.probe();
    expect(sockets()).toHaveLength(1);
  });
});

describe("画面復帰・回線復帰", () => {
  it("3秒以上隠れていたら、確かめずにつなぎ直す", () => {
    const ws = connected();
    setVisibility("hidden");
    vi.advanceTimersByTime(HIDDEN_RECONNECT_MS);
    setVisibility("visible");
    expect(ws.closedByClient).toBe(true);
    expect(ws.sent).toEqual([]);
    expect(sockets()).toHaveLength(2);
  });

  it("短く隠れただけなら、ping で確かめる", () => {
    const ws = connected();
    setVisibility("hidden");
    vi.advanceTimersByTime(HIDDEN_RECONNECT_MS - 1);
    setVisibility("visible");
    expect(ws.sent).toEqual([PING]);
    expect(sockets()).toHaveLength(1);
  });

  it("戻る・進むのキャッシュから復元されたらつなぎ直す", () => {
    const ws = connected();
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(sockets()).toHaveLength(1);
    win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(ws.closedByClient).toBe(true);
    expect(sockets()).toHaveLength(2);
  });

  it("回線が戻ったとき、接続を試している最中のものは作り直す", () => {
    conn.start();
    const first = last();
    win.dispatchEvent(new Event("online"));
    expect(first.closedByClient).toBe(true);
    expect(sockets()).toHaveLength(2);
    // 古いほうが遅れて閉じても、新しい接続には影響しない
    first.drop();
    vi.advanceTimersByTime(1000);
    expect(sockets()).toHaveLength(2);
  });

  it("回線が戻ったら、つながっている接続は切らずに ping で確かめる", () => {
    const ws = connected();
    win.dispatchEvent(new Event("online"));
    expect(ws.sent).toEqual([PING]);
    expect(ws.closedByClient).toBe(false);
  });
});
