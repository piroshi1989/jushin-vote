// 端末ごとのランダムなID（仕様書 5章）。localStorage に保存し、使えない端末ではメモリに持つ。
// crypto.randomUUID は https でないと使えないので、どこでも使える getRandomValues で作る。

const KEY = "jushin.deviceId";
const VALID = /^[A-Za-z0-9_-]{8,64}$/;

let memoryId: string | null = null;

export function newDeviceId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  // base64url（記号は - と _ だけ）で22文字
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function getDeviceId(): string {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && VALID.test(saved)) return saved;
    const id = newDeviceId();
    localStorage.setItem(KEY, id);
    return id;
  } catch {
    // プライベートブラウズなどで localStorage が使えない。再読み込みで別端末扱いになるのは許容
    memoryId ??= newDeviceId();
    return memoryId;
  }
}
