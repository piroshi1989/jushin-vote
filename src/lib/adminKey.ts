// /screen・/admin の鍵（仕様書 16章）。
// 読み込んだ直後に URL の ?key= を sessionStorage へ移し、アドレスバーから消す。スクリーンに鍵が映らないようにするため。

const KEY = "jushin.adminKey";

// sessionStorage が使えない端末ではメモリに持つ（再読み込みで消えるのは許容）
let memoryKey: string | null = null;

/** URL の ?key= を sessionStorage へ移し、アドレスバーから key だけを消す。URL になければ保存した鍵を返す。なければ null */
export function takeAdminKey(): string | null {
  const url = new URL(location.href);
  const fromUrl = url.searchParams.get("key");
  if (fromUrl !== null) {
    url.searchParams.delete("key");
    // 他のクエリと hash は残す
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    if (fromUrl !== "") {
      memoryKey = fromUrl;
      try {
        sessionStorage.setItem(KEY, fromUrl);
      } catch {
        // プライベートブラウズなどで使えない。メモリの鍵を使う
      }
      return fromUrl;
    }
  }
  try {
    const saved = sessionStorage.getItem(KEY);
    if (saved) return saved;
  } catch {
    // 使えないときはメモリから
  }
  return memoryKey;
}

/** 鍵が違ったときに、保存した鍵を消す */
export function forgetAdminKey(): void {
  memoryKey = null;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // 使えないときはメモリだけ消せばよい
  }
}
