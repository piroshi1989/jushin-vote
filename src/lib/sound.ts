// /screen の効果音を Web Audio で合成して鳴らす（仕様書 17章）。音声ファイルは使わない。
// どの場面でどの音を鳴らすかは soundCues.ts で決める。ここは音を作って鳴らすだけ。
//
// ブラウザは、ページを操作する前に音を出すことを止めている。最初のクリック・キー操作で unlockAudio() を呼び、
// AudioContext を作る（止まっていれば再開する）。それより前に鳴らそうとした音は捨てる。

import type { Cue } from "./soundCues";

type Wave = OscillatorType;

/** 1音。at は音の並びの頭からの秒 */
interface Note {
  at: number;
  freq: number;
  /** 終わりの周波数（指定したら滑らせる） */
  toFreq?: number;
  dur: number;
  wave: Wave;
  /** 音の大きさ（0〜1。全体の音量を掛ける前） */
  gain: number;
  /** 少しずらした音を重ねて厚くする（セント） */
  detune?: number;
}

/**
 * 音の設計。既存ゲームの音に寄らないよう、短い電子音の組み合わせにしている。
 * 周波数は Hz、長さは秒。
 */
const CUES: Record<Cue, Note[]> = {
  // 投票開始：低→高の2音を素早く上げ、最後に高い音を短く足す（「どうぞ」の合図）
  votingStart: [
    { at: 0, freq: 587, dur: 0.09, wave: "square", gain: 0.18 },
    { at: 0.1, freq: 880, dur: 0.09, wave: "square", gain: 0.18 },
    { at: 0.2, freq: 1175, dur: 0.22, wave: "triangle", gain: 0.35 },
  ],
  // 残り秒の刻み：短いクリック風の1音
  tick: [{ at: 0, freq: 1320, dur: 0.05, wave: "sine", gain: 0.45 }],
  // 締め切り：上から下へ滑る「ストン」
  close: [
    { at: 0, freq: 740, toFreq: 185, dur: 0.28, wave: "triangle", gain: 0.5 },
    { at: 0, freq: 370, toFreq: 92, dur: 0.28, wave: "square", gain: 0.08 },
  ],
  // 正解：4音で上がり、最後を伸ばす
  correct: [
    { at: 0, freq: 659, dur: 0.08, wave: "triangle", gain: 0.4 },
    { at: 0.08, freq: 831, dur: 0.08, wave: "triangle", gain: 0.4 },
    { at: 0.16, freq: 988, dur: 0.08, wave: "triangle", gain: 0.4 },
    { at: 0.24, freq: 1319, dur: 0.38, wave: "triangle", gain: 0.45, detune: 8 },
  ],
  // 戻された（時間切れも同じ）：にごった音で3段下がる
  wrong: [
    { at: 0, freq: 415, dur: 0.16, wave: "sawtooth", gain: 0.12, detune: 18 },
    { at: 0.18, freq: 349, dur: 0.16, wave: "sawtooth", gain: 0.12, detune: 18 },
    { at: 0.36, freq: 277, toFreq: 262, dur: 0.45, wave: "sawtooth", gain: 0.13, detune: 22 },
  ],
  // 全ステージクリア：上がる分散和音のあと、3音の和音を伸ばす
  clear: [
    { at: 0, freq: 523, dur: 0.1, wave: "triangle", gain: 0.35 },
    { at: 0.1, freq: 659, dur: 0.1, wave: "triangle", gain: 0.35 },
    { at: 0.2, freq: 784, dur: 0.1, wave: "triangle", gain: 0.35 },
    { at: 0.3, freq: 1047, dur: 0.1, wave: "triangle", gain: 0.35 },
    { at: 0.45, freq: 1047, dur: 0.9, wave: "triangle", gain: 0.25, detune: 6 },
    { at: 0.45, freq: 1319, dur: 0.9, wave: "triangle", gain: 0.2, detune: 6 },
    { at: 0.45, freq: 1568, dur: 0.9, wave: "sine", gain: 0.2 },
  ],
};

/** 続けて鳴らすとき、前の音の終わりから次の音までの間 */
const CUE_GAP_SEC = 0.12;

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
/** 0〜1（stages.json の sound.volume） */
let volume = 0.6;
let muted = false;

function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

function applyGain() {
  if (!ctx || !master) return;
  // 鳴っている途中の音もすぐ消えるよう、全体の音量でまとめて絞る
  master.gain.setValueAtTime(muted ? 0 : volume, ctx.currentTime);
}

/** 最初のクリック・キー操作で呼ぶ。何度呼んでもよい */
export function unlockAudio(): void {
  try {
    if (!ctx) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      ctx = new Ctor();
      master = ctx.createGain();
      master.connect(ctx.destination);
      applyGain();
    }
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  } catch {
    // 音が出せなくても進行は止めない
    ctx = null;
    master = null;
  }
}

/** ページのどこかを押したら音の準備をする（「フォルダを選ぶ」より先に別の所を押した場合の保険）。外すための関数を返す */
export function installAudioUnlock(): () => void {
  const on = () => unlockAudio();
  window.addEventListener("pointerdown", on, true);
  window.addEventListener("keydown", on, true);
  return () => {
    window.removeEventListener("pointerdown", on, true);
    window.removeEventListener("keydown", on, true);
  };
}

export function setSoundVolume(v: number): void {
  volume = clamp01(v);
  applyGain();
}

export function setSoundMuted(m: boolean): void {
  muted = m;
  applyGain();
}

function cueLength(cue: Cue): number {
  return Math.max(...CUES[cue].map((n) => n.at + n.dur));
}

function scheduleNote(c: AudioContext, out: AudioNode, n: Note, start: number) {
  const t0 = start + n.at;
  const t1 = t0 + n.dur;
  const env = c.createGain();
  // 立ち上がり5ms、なめらかに減衰（プツッという音を防ぐ）
  env.gain.setValueAtTime(0.0001, t0);
  env.gain.exponentialRampToValueAtTime(n.gain, t0 + 0.005);
  env.gain.exponentialRampToValueAtTime(0.0001, t1);
  env.connect(out);
  const voices = n.detune ? [-n.detune, n.detune] : [0];
  for (const d of voices) {
    const osc = c.createOscillator();
    osc.type = n.wave;
    osc.frequency.setValueAtTime(n.freq, t0);
    if (n.toFreq) osc.frequency.exponentialRampToValueAtTime(n.toFreq, t1);
    osc.detune.value = d;
    osc.connect(env);
    osc.start(t0);
    osc.stop(t1 + 0.02);
    osc.onended = () => {
      osc.disconnect();
      if (d === voices[voices.length - 1]) env.disconnect();
    };
  }
}

/** 音を順に鳴らす。音の準備ができていない（まだ何も操作していない）ときは鳴らさない */
export function playCues(cues: readonly Cue[]): void {
  if (!ctx || !master || cues.length === 0 || ctx.state === "closed") return;
  // 再開を待っている間に入れた音は、再開した時点から鳴る
  if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  let at = ctx.currentTime + 0.02;
  for (const cue of cues) {
    for (const n of CUES[cue]) scheduleNote(ctx, master, n, at);
    at += cueLength(cue) + CUE_GAP_SEC;
  }
}

/**
 * 音テスト用：選んだ動画の冒頭を sec 秒だけ鳴らす。画面には出さない（ファイル名も映さない）。
 * 止めるための関数を返す。終わったら（止めたら）onDone を呼ぶ
 */
export function playVideoSample(file: File, sec: number, onDone: () => void): () => void {
  const el = document.createElement("video");
  const url = URL.createObjectURL(file);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    el.pause();
    el.removeAttribute("src");
    el.load();
    URL.revokeObjectURL(url);
    onDone();
  };
  el.src = url;
  el.preload = "auto";
  el.playsInline = true;
  el.addEventListener("error", stop);
  el.addEventListener("ended", stop);
  el.play().then(
    () => (timer = setTimeout(stop, sec * 1000)),
    () => stop(),
  );
  return stop;
}
