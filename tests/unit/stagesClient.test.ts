import { afterEach, describe, expect, it, vi } from "vitest";
import stages from "../../stages.json";
import { fetchStages, InvalidAdminKeyError } from "../../src/lib/stagesClient";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("設定の取得", () => {
  it("応答しない回線でも5秒で失敗し、保存済み設定へ切り替えられる", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    let settled = false;
    const result = fetchStages("test-key");
    void result.catch(() => { settled = true; });
    const rejected = expect(result).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("取得できた設定を返し、期限のタイマーを残さない", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(stages)));
    await expect(fetchStages("test-key")).resolves.toEqual(stages);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("鍵が違う場合を通信障害と区別し、保存済み設定への迂回を防ぐ", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 401 })));
    await expect(fetchStages("wrong-key")).rejects.toBeInstanceOf(InvalidAdminKeyError);
  });

  it("サーバーのエラーを通信障害として扱う", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 503 })));
    await expect(fetchStages("test-key")).rejects.toThrow("HTTP 503");
  });
});
