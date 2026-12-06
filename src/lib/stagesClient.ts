// /screen と /admin が取得する、鍵付きの設定。キャッシュへの切り替えは呼び出し側が行う。
import type { StagesConfig } from "../../shared/types";

/** 認証の失敗は通信障害と分け、保存済み設定で迂回しない */
export class InvalidAdminKeyError extends Error {
  constructor() {
    super("鍵が違います");
    this.name = "InvalidAdminKeyError";
  }
}

export async function fetchStages(key: string): Promise<StagesConfig> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`/api/stages?key=${encodeURIComponent(key)}`, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (res.status === 401) throw new InvalidAdminKeyError();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // ヘッダーだけ届いて本文が止まった場合も、同じ期限で打ち切る。
    return (await res.json()) as StagesConfig;
  } finally {
    clearTimeout(timer);
  }
}
