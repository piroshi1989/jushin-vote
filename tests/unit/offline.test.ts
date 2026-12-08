import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOfflineCache } from "../../src/lib/offline";

vi.mock("../../src/lib/endingImage", () => ({ endingImageUrl: "/assets/ending-fixture.png" }));

afterEach(() => vi.unstubAllGlobals());

describe("オフライン用のリソース保存", () => {
  it("初回のロビーで、未表示のルール画像と終了画像も保存対象にする", async () => {
    const postMessage = vi.fn();
    const register = vi.fn().mockResolvedValue({});
    vi.stubGlobal("navigator", { serviceWorker: { register, ready: Promise.resolve({ active: { postMessage } }) } });
    vi.stubGlobal("window", { isSecureContext: true });
    vi.stubGlobal("location", new URL("https://example.test/screen"));
    vi.stubGlobal("performance", { getEntriesByType: () => [
      { name: "https://example.test/assets/screen.js" },
      { name: "https://example.test/api/stages?key=secret" },
    ] });
    registerOfflineCache();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    expect(postMessage.mock.calls[0]![0]).toEqual({ type: "cache-urls", urls: [
      "https://example.test/title.png",
      "https://example.test/rules.png",
      "https://example.test/assets/ending-fixture.png",
      "https://example.test/assets/screen.js",
    ] });
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/screen" });
  });
});
