import { describe, expect, it } from "vitest";
import { BGM_DUCK, bgmGain, bgmTransition, clampVolume, findBgmName } from "../../src/lib/bgm";

describe("BGM", () => {
  it("フォルダから bgm.* の音声だけを選ぶ（大文字小文字は問わない）", () => {
    expect(findBgmName(["s1_normal.mp4", "BGM.M4A", "title.png"])).toBe("BGM.M4A");
    expect(findBgmName(["s1_normal.mp4", "bgm.mp3", "bgm.wav"])).toBe("bgm.mp3");
    expect(findBgmName(["s1_normal.mp4", "bgm.mp4", "bgm_old.mp3"])).toBeNull();
  });

  it("動画の再生中だけ小さくする", () => {
    expect(bgmGain("playing")).toBe(BGM_DUCK);
    for (const p of ["lobby", "rules", "intro", "prompt", "voting", "result", "reveal", "ending"] as const) {
      expect(bgmGain(p)).toBe(1);
    }
    expect(bgmGain(null)).toBe(1);
  });

  it("ロビーから進んだら流し始め、ロビーへ戻ったら止める。最初に見えた状態では何もしない", () => {
    expect(bgmTransition("lobby", "rules")).toBe("start");
    expect(bgmTransition("lobby", "intro")).toBe("start");
    expect(bgmTransition("ending", "lobby")).toBe("stop");
    expect(bgmTransition("voting", "lobby")).toBe("stop");
    expect(bgmTransition(null, "voting")).toBeNull();
    expect(bgmTransition(null, "lobby")).toBeNull();
    expect(bgmTransition("playing", "prompt")).toBeNull();
    expect(bgmTransition("lobby", "lobby")).toBeNull();
    expect(bgmTransition("voting", null)).toBeNull();
  });

  it("音量は0〜1に収め、0.1刻みにそろえる", () => {
    expect(clampVolume(1.3)).toBe(1);
    expect(clampVolume(-0.2)).toBe(0);
    expect(clampVolume(0.6 + 0.1)).toBe(0.7);
  });
});
