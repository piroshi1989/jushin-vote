// /screen の BGM（仕様書 17章）。動画と同じフォルダの bgm.mp3 などを流す。音声ファイルはネットに上げない。
// 曲は通しで流し続け、動画の再生中だけ小さくする（セリフが聞こえるように）。
// いつ流し始め・止めるかは純粋関数（bgmGain・bgmTransition）で決め、tests/unit/bgm.test.ts で確かめている。

import type { Phase } from "../../shared/types";

/** 動画の再生中の音量（ふだんの何倍か） */
export const BGM_DUCK = 0.2;
/** 音量を変えるときにかける時間 */
const FADE_MS = 700;
/** 再生位置を保存する間隔（再読み込みしても続きから流すため） */
const SAVE_MS = 2000;
const STORE_KEY = "jushin.bgm";
const VOLUME_KEY = "jushin.bgmVolume";
export const DEFAULT_BGM_VOLUME = 0.6;

/** フォルダの中から BGM のファイル名を選ぶ（bgm.mp3・bgm.m4a など。大文字小文字は問わない） */
export function findBgmName(names: Iterable<string>): string | null {
  const found = [...names].filter((n) => /^bgm\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|webm)$/i.test(n)).sort();
  return found[0] ?? null;
}

/** 場面ごとの音量（ふだんの何倍か）。動画の再生中だけ下げる */
export function bgmGain(phase: Phase | null): number {
  return phase === "playing" ? BGM_DUCK : 1;
}

/**
 * 場面の変化で BGM をどうするか。
 * ロビーから進んだら頭から流し始め（すでに流れていればそのまま）、ロビーへ戻ったら（リセット）止めて頭に戻す。
 * 最初に見えた状態（prev が null）では何もしない。
 */
export function bgmTransition(prev: Phase | null, next: Phase | null): "start" | "stop" | null {
  if (prev === null || next === null || prev === next) return null;
  if (prev === "lobby") return "start";
  if (next === "lobby") return "stop";
  return null;
}

export function clampVolume(v: number): number {
  return Math.round(Math.min(1, Math.max(0, v)) * 10) / 10;
}

interface Saved {
  on: boolean;
  pos: number;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 再生を受け持つ。1ページに1つ */
export class BgmPlayer {
  private audio: HTMLAudioElement | null = null;
  private url: string | null = null;
  private gain = 1;
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  private lastSave = 0;
  base: number;
  /** 表示用（再生中か）が変わったら呼ぶ */
  onChange: (() => void) | null = null;

  constructor() {
    const v = Number(storage()?.getItem(VOLUME_KEY));
    this.base = storage()?.getItem(VOLUME_KEY) != null && Number.isFinite(v) ? clampVolume(v) : DEFAULT_BGM_VOLUME;
  }

  get hasFile(): boolean {
    return this.audio !== null;
  }

  get playing(): boolean {
    return !!this.audio && !this.audio.paused;
  }

  /** いまの再生位置（秒） */
  get position(): number {
    return this.audio?.currentTime ?? 0;
  }

  /** 前回の再読み込み前に流れていたか、とその位置 */
  saved(): Saved | null {
    try {
      const s = JSON.parse(storage()?.getItem(STORE_KEY) ?? "null") as Saved | null;
      return s && typeof s.pos === "number" ? s : null;
    } catch {
      return null;
    }
  }

  private save(on: boolean) {
    if (!this.audio) return;
    try {
      storage()?.setItem(STORE_KEY, JSON.stringify({ on, pos: this.audio.currentTime } satisfies Saved));
    } catch {
      // 保存できなくても再生は続ける
    }
  }

  setFile(file: File | null) {
    this.stop(false);
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.audio = null;
    if (!file) return this.onChange?.();
    this.url = URL.createObjectURL(file);
    const a = new Audio(this.url);
    a.loop = true;
    a.preload = "auto";
    a.volume = this.target();
    a.addEventListener("timeupdate", () => {
      const t = performance.now();
      if (t - this.lastSave < SAVE_MS) return;
      this.lastSave = t;
      this.save(!a.paused);
    });
    a.addEventListener("play", () => this.onChange?.());
    a.addEventListener("pause", () => this.onChange?.());
    this.audio = a;
    this.onChange?.();
  }

  private target(): number {
    return this.base * this.gain;
  }

  /** 流す。from を渡したらその秒から（0 で頭から） */
  async play(from?: number): Promise<boolean> {
    const a = this.audio;
    if (!a) return false;
    if (from !== undefined) a.currentTime = from;
    a.volume = this.target();
    try {
      await a.play();
      this.save(true);
      return true;
    } catch {
      // ページを操作する前は止められる。次の操作で B を押せば流れる
      return false;
    }
  }

  /** 止める。rewind なら頭に戻す */
  stop(rewind: boolean) {
    const a = this.audio;
    if (!a) return;
    a.pause();
    if (rewind) a.currentTime = 0;
    this.save(false);
  }

  /** 場面に合わせて音量を滑らかに変える */
  setGain(gain: number) {
    this.gain = gain;
    this.fadeTo(this.target());
  }

  setBase(v: number) {
    this.base = clampVolume(v);
    try {
      storage()?.setItem(VOLUME_KEY, String(this.base));
    } catch {
      // 保存できなくても音量は変える
    }
    this.fadeTo(this.target());
  }

  private fadeTo(to: number) {
    const a = this.audio;
    if (this.fadeTimer) clearInterval(this.fadeTimer);
    this.fadeTimer = null;
    if (!a) return;
    const from = a.volume;
    const start = performance.now();
    this.fadeTimer = setInterval(() => {
      const k = Math.min(1, (performance.now() - start) / FADE_MS);
      a.volume = Math.min(1, Math.max(0, from + (to - from) * k));
      if (k >= 1 && this.fadeTimer) {
        clearInterval(this.fadeTimer);
        this.fadeTimer = null;
      }
    }, 30);
  }

  dispose() {
    if (this.playing) this.save(true);
    if (this.fadeTimer) clearInterval(this.fadeTimer);
    this.audio?.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.audio = null;
    this.url = null;
  }
}
