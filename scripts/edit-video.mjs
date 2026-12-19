// 編集の指示書（media/edits/*.json）から、本番用の動画を書き出す（仕様書 10章）。
// 切り出しをつなぐ・早送り・寄り（ズーム）・静止・テロップ・効果音までを ffmpeg だけで行う。
// 指示書には答えが書かれるので media/ の中に置く（git にもネットにも上げない）。
//
//   npm run edit -- media/edits/s1_a.json [...]   指定した指示書だけ
//   npm run edit -- all                          media/edits/*.json をすべて
//   OUT_DIR=media/edits/out-claude npm run edit -- …   出力先を変える（案の比べっこ用）
//
// 指示書の形：
// {
//   "src": "stage1/IMG_0012.mp4",          // media/raw からの場所
//   "out": "s1_a.mp4",                     // 書き出す名前（stages.json の file）
//   "clips": [                              // 上から順につなぐ。秒は素材の時刻
//     { "from": 2.0, "to": 9.0 },
//     { "from": 9.0, "to": 15.0, "speed": 2, "mute": true },          // 2倍速、音なし
//     { "from": 15.0, "to": 18.0, "zoom": [0.55, 0.40, 2.0] },        // 中心(横,縦 0〜1)と倍率で寄ったまま
//     { "from": 18.0, "to": 21.0, "zoomIn": [0.55, 0.40, 2.0] },      // 等倍からその倍率へ寄っていく
//     { "freeze": 20.5, "dur": 1.2, "zoom": [0.5, 0.4, 1.6] },        // その瞬間で止める（音なし）
//     { "from": 37.5, "to": 58.5, "speed": 6, "dance": { "bpm": 120 } } // 踊っている人の目線：拍に合わせて左右に揺れ、上下に弾む
//   ],
//   "texts": [                              // 秒は書き出した動画の時刻
//     { "at": 0.3, "dur": 2.5, "text": "受付にて", "style": "telop" } // telop | big | red | note | caption
//   ],
//   "images": [                             // 画像を重ねる（秒は書き出した動画の時刻。file は media/ からの場所）
//     { "file": "assets/funamori.png", "at": 13.6, "dur": 2.4, "w": 0.85, "x": 0.5, "y": 0.55, "slide": "up" }
//   ],                                      // w は画面の幅に対する割合、x・y は画像の中心（0〜1）。slide:"up" で下からせり上がる
//   （texts には "y": "60" のように縦位置の式を足せる。画像と重ならないように上へ出すとき）
//   "sfx": [{ "at": 3.0, "type": "pon" }],  // pon | boing | whoosh | ding | don | tick
//   "voices": [{ "file": "assets/kuma.wav", "at": 17.2, "volume": 1.0 }],  // 音声ファイルを重ねる（読み上げの声など。file は media/ からの場所）
//   （texts の style "credit" は右上の小さな文字。読み上げソフトのクレジットなど）
//   "volume": 1.0,                          // 元の音の大きさ（効果音は別）
//   "fadeOut": 0.4
// }

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEDIA = path.resolve(ROOT, process.env.MEDIA_DIR ?? "media");
const RAW = path.join(MEDIA, "raw");
const EDITS = path.join(MEDIA, "edits");
const OUT = path.resolve(ROOT, process.env.OUT_DIR ?? path.join(MEDIA, "videos"));
const CHECK = path.join(MEDIA, "check", "edit");
const FPS = 30;
const FONT = [
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Black.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
].find((f) => existsSync(f));
const TONEMAP =
  "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv";

/**
 * 会場の後ろの席からも読める大きさ（1080p 基準）。
 * 100型（1px ≒ 1.15mm）を約25m から読む想定。和文は「文字の高さ ≒ 視距離 ÷ 250」が目安（国交省のサインの指針）で、
 * 25m なら約100px。画数の多い漢字（診察券など）は80pxだと視力0.7でつぶれたので、字幕とテロップは110px にした（仕様書 10章）
 */
const STYLES = {
  // 下のテロップ：白に太い黒ふち
  telop: { size: 110, color: "white", border: 12, bcolor: "black", y: "h-th-80" },
  // 真ん中に大きく：黄色に黒ふち
  big: { size: 170, color: "0xFFF200", border: 16, bcolor: "black", y: "(h-th)/2" },
  // 真ん中に赤：ツッコミ
  red: { size: 140, color: "0xFF3B30", border: 14, bcolor: "white", y: "(h-th)/2" },
  // 左上の小さな札：早送り・場所など
  note: { size: 84, color: "white", border: 0, box: "black@0.65", x: "60", y: "60" },
  // セリフの字幕：下に黒い帯
  caption: { size: 110, color: "white", border: 0, box: "black@0.7", y: "h-th-70" },
  // 右上の小さな文字：クレジット（読ませるためではなく、表記のため。下は字幕の帯、左上は note と重なる）
  credit: { size: 40, color: "white@0.85", border: 3, bcolor: "black@0.8", x: "w-tw-40", y: "40" },
};

/** 効果音（合成。音声ファイルは使わない） */
const SFX = {
  pon: { d: 0.3, e: "0.7*sin(2*PI*988*t)*exp(-22*t)" },
  boing: { d: 0.7, e: "0.7*sin(2*PI*t*(180+520*exp(-7*t)))*exp(-4*t)" },
  ding: { d: 1.2, e: "0.45*sin(2*PI*1319*t)*exp(-5*t)+0.3*sin(2*PI*1976*t)*exp(-7*t)" },
  don: { d: 0.8, e: "0.95*sin(2*PI*t*(55+140*exp(-28*t)))*exp(-6*t)" },
  tick: { d: 0.08, e: "0.6*sin(2*PI*2200*t)*exp(-60*t)" },
  whoosh: { d: 0.5, noise: true },
};

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr.trim().split("\n").slice(-4).join(" / ")}`);
  return r.stdout;
}

function probe(file) {
  const j = JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
  const v = j.streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  return {
    duration: Number(j.format.duration),
    hdr: ["arib-std-b67", "smpte2084"].includes(v?.color_transfer),
    audio: j.streams.some((s) => s.codec_type === "audio"),
  };
}

const num = (x) => Number(x).toFixed(4);

/** 寄りの中心と倍率から、切り出す範囲（左上と大きさ。元の幅・高さに対する割合） */
function cropBox([cx, cy, scale]) {
  const s = Math.max(1, scale);
  const w = 1 / s;
  const h = 1 / s;
  const x = Math.min(1 - w, Math.max(0, cx - w / 2));
  const y = Math.min(1 - h, Math.max(0, cy - h / 2));
  return { x, y, w, h };
}

function atempo(speed) {
  const parts = [];
  let s = speed;
  while (s > 2) {
    parts.push("atempo=2");
    s /= 2;
  }
  while (s < 0.5) {
    parts.push("atempo=0.5");
    s /= 0.5;
  }
  parts.push(`atempo=${num(s)}`);
  return parts.join(",");
}

function validate(e, info, file) {
  const errs = [];
  if (!e.src || !e.out) errs.push("src と out が要ります");
  if (!/^[A-Za-z0-9_-]+\.mp4$/.test(e.out ?? "")) errs.push("out は半角英数字の名前.mp4");
  if (!Array.isArray(e.clips) || e.clips.length === 0) errs.push("clips が空です");
  for (const [i, c] of (e.clips ?? []).entries()) {
    const at = `clips[${i}]`;
    if (c.freeze !== undefined) {
      if (!(c.freeze >= 0 && c.freeze < info.duration)) errs.push(`${at}.freeze が素材の外です`);
      if (!(c.dur > 0)) errs.push(`${at}.dur は正の秒数`);
    } else {
      if (!(c.from >= 0 && c.to > c.from)) errs.push(`${at}: from < to にしてください`);
      if (c.to > info.duration + 0.05) errs.push(`${at}.to（${c.to}）が素材の長さ（${info.duration.toFixed(2)}）を超えています`);
      if (c.speed !== undefined && !(c.speed >= 0.25 && c.speed <= 8)) errs.push(`${at}.speed は 0.25〜8`);
    }
    for (const k of ["zoom", "zoomIn"]) {
      if (c[k] !== undefined && !(Array.isArray(c[k]) && c[k].length === 3 && c[k][2] >= 1)) {
        errs.push(`${at}.${k} は [中心の横, 中心の縦, 倍率(1以上)]`);
      }
    }
  }
  for (const [i, c] of e.clips.entries()) {
    if (!c.dance) continue;
    const d = c.dance === true ? {} : c.dance;
    if (!((d.angle ?? 0.1) <= 0.12 && (d.amp ?? 70) <= 80 && (d.bpm ?? 120) > 0)) errs.push(`clips[${i}].dance は angle 0.12・amp 80 まで、bpm は正の数`);
  }
  for (const [i, t] of (e.texts ?? []).entries()) {
    if (!STYLES[t.style ?? "telop"]) errs.push(`texts[${i}].style が不明: ${t.style}`);
    if (!(t.at >= 0 && t.dur > 0) || typeof t.text !== "string") errs.push(`texts[${i}] は at・dur・text が要ります`);
    // 横幅の見積もり（全角は文字サイズ、半角は半分）。画面からはみ出しそうなら知らせる
    const st = STYLES[t.style ?? "telop"];
    if (st && typeof t.text === "string") {
      const w = [...t.text].reduce((n, ch) => n + (ch.charCodeAt(0) < 0x2000 ? 0.55 : 1), 0) * st.size + 2 * (st.border ?? 0) + 60;
      if (w > 1880) console.warn(`警告: ${e.out} texts[${i}]「${t.text}」は約${Math.round(w)}px で画面の幅を超えそう（短くする）`);
    }
  }
  for (const [i, s] of (e.sfx ?? []).entries()) {
    if (!SFX[s.type]) errs.push(`sfx[${i}].type が不明: ${s.type}`);
  }
  for (const [i, im] of (e.images ?? []).entries()) {
    const p = path.resolve(MEDIA, im.file ?? "");
    if (!p.startsWith(MEDIA + path.sep) || !existsSync(p)) errs.push(`images[${i}].file が media/ の中にありません: ${im.file}`);
    if (!(im.at >= 0 && im.dur > 0)) errs.push(`images[${i}] は at・dur が要ります`);
    if (im.w !== undefined && !(im.w > 0 && im.w <= 1.5)) errs.push(`images[${i}].w は 0〜1.5`);
  }
  for (const [i, v] of (e.voices ?? []).entries()) {
    const p = path.resolve(MEDIA, v.file ?? "");
    if (!p.startsWith(MEDIA + path.sep) || !existsSync(p)) errs.push(`voices[${i}].file が media/ の中にありません: ${v.file}`);
    if (!(v.at >= 0)) errs.push(`voices[${i}] は at が要ります`);
  }
  if (errs.length) throw new Error(`${path.relative(ROOT, file)}\n- ${errs.join("\n- ")}`);
}

function render(file) {
  const e = JSON.parse(readFileSync(file, "utf8"));
  const src = path.resolve(RAW, e.src ?? "");
  if (!src.startsWith(RAW + path.sep) || !existsSync(src)) throw new Error(`素材がありません: ${e.src}`);
  const info = probe(src);
  validate(e, info, file);

  const tmpDir = path.join(os.tmpdir(), `edit-${process.pid}-${path.basename(file, ".json")}`);
  mkdirSync(tmpDir, { recursive: true });
  const n = e.clips.length;
  const f = [];
  // 元の映像を 1080p・30fps・SDR にそろえてから分ける
  f.push(
    `[0:v]fps=${FPS},${info.hdr ? `${TONEMAP},` : ""}scale=1920:1080:force_original_aspect_ratio=decrease,` +
      `pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,split=${n}${e.clips.map((_, i) => `[v${i}]`).join("")}`,
  );
  if (info.audio) {
    f.push(`[0:a]aresample=48000,aformat=channel_layouts=stereo,asplit=${n}${e.clips.map((_, i) => `[a${i}]`).join("")}`);
  }
  let total = 0;
  const parts = [];
  for (const [i, c] of e.clips.entries()) {
    const vf = [];
    let dur;
    if (c.freeze !== undefined) {
      dur = c.dur;
      const frames = Math.max(1, Math.round(dur * FPS));
      vf.push(`trim=start=${num(c.freeze)}:duration=${num(1 / FPS)}`, "setpts=PTS-STARTPTS", `loop=loop=${frames - 1}:size=1:start=0`, `setpts=N/${FPS}/TB`);
    } else {
      const speed = c.speed ?? 1;
      dur = (c.to - c.from) / speed;
      vf.push(`trim=start=${num(c.from)}:end=${num(c.to)}`, `setpts=(PTS-STARTPTS)/${num(speed)}`);
      if (speed !== 1) vf.push(`fps=${FPS}`);
    }
    if (c.zoom) {
      const b = cropBox(c.zoom);
      vf.push(`crop=w=iw*${num(b.w)}:h=ih*${num(b.h)}:x=iw*${num(b.x)}:y=ih*${num(b.y)}`, "scale=1920:1080:flags=lanczos");
    } else if (c.zoomIn) {
      // 等倍から倍率まで、なめらかに寄る（最初の6割で寄りきる）。ガタつかないよう一度4Kに広げてから
      const [cx, cy, s] = c.zoomIn;
      const frames = Math.max(2, Math.round(dur * FPS * 0.6));
      const z = `1+${num(s - 1)}*(1-pow(1-min(1,on/${frames}),3))`;
      vf.push(
        "scale=3840:2160",
        `zoompan=z='${z}':x='max(0,min(iw-iw/zoom,${num(cx)}*iw-iw/zoom/2))':y='max(0,min(ih-ih/zoom,${num(cy)}*ih-ih/zoom/2))':d=1:s=1920x1080:fps=${FPS}`,
      );
    }
    if (c.dance) {
      // 踊っている人の目線。2拍で左右に1往復揺れ（傾き＋横ずれ）、1拍ごとに上下に弾む。
      // 1.4倍に広げてから回して切り出すので、黒い縁は出ない（傾き0.12・ずれ80px まで）
      const d = c.dance === true ? {} : c.dance;
      const beat = (d.bpm ?? 120) / 60;
      const ang = d.angle ?? 0.1;
      const amp = d.amp ?? 70;
      const sway = `sin(PI*${num(beat)}*t)`;
      vf.push(
        "scale=2688:1512",
        `rotate=a='${num(ang)}*${sway}':ow=iw:oh=ih:c=black`,
        `crop=w=1920:h=1080:x='384+${num(amp)}*${sway}':y='216+${num(amp / 2)}-${num(amp)}*abs(${sway})'`,
      );
    }
    vf.push("setsar=1", "format=yuv420p");
    f.push(`[v${i}]${vf.join(",")}[cv${i}]`);

    const silent = `anullsrc=r=48000:cl=stereo,atrim=duration=${num(dur)}`;
    if (!info.audio || c.freeze !== undefined) {
      if (info.audio) f.push(`[a${i}]anullsink`);
      f.push(`${silent}[ca${i}]`);
    } else {
      const af = [`atrim=start=${num(c.from)}:end=${num(c.to)}`, "asetpts=PTS-STARTPTS"];
      if ((c.speed ?? 1) !== 1) af.push(atempo(c.speed));
      if (c.mute) af.push("volume=0");
      f.push(`[a${i}]${af.join(",")}[ca${i}]`);
    }
    parts.push(`[cv${i}][ca${i}]`);
    total += dur;
  }
  f.push(`${parts.join("")}concat=n=${n}:v=1:a=1[vc][ac]`);

  // 画像を重ねる（テロップより下）
  let vLabel = "vc";
  for (const [j, im] of (e.images ?? []).entries()) {
    const W = Math.round(1920 * (im.w ?? 0.8) / 2) * 2;
    const a = im.at;
    const b = im.at + im.dur;
    const fd = Math.min(0.15, im.dur / 4);
    f.push(
      `[${j + 1}:v]format=rgba,scale=${W}:-2,fade=t=in:st=${num(a)}:d=${num(fd)}:alpha=1,` +
        `fade=t=out:st=${num(b - fd)}:d=${num(fd)}:alpha=1[img${j}]`,
    );
    const x = `${num(im.x ?? 0.5)}*W-w/2`;
    const y0 = `${num(im.y ?? 0.5)}*H-h/2`;
    // せり上がり：0.25秒で画面の下から定位置へ
    const y = im.slide === "up" ? `${y0}+H*max(0,1-(t-${num(a)})/0.25)` : y0;
    f.push(`[${vLabel}][img${j}]overlay=x='${x}':y='${y}':eval=frame:enable='between(t,${num(a)},${num(b)})'[vi${j}]`);
    vLabel = `vi${j}`;
  }

  // テロップ
  const draws = [];
  for (const [i, t] of (e.texts ?? []).entries()) {
    const st = STYLES[t.style ?? "telop"];
    const tf = path.join(tmpDir, `t${i}.txt`);
    writeFileSync(tf, t.text);
    const a = t.at;
    const b = t.at + t.dur;
    const fade = Math.min(0.15, t.dur / 4);
    const alpha = `if(lt(t,${num(a + fade)}),(t-${num(a)})/${num(fade)},if(gt(t,${num(b - fade)}),(${num(b)}-t)/${num(fade)},1))`;
    const opts = [
      `fontfile=${FONT}`,
      `textfile=${tf}`,
      `fontsize=${st.size}`,
      `fontcolor=${st.color}`,
      `line_spacing=${Math.round(st.size * 0.15)}`,
      `x=${st.x ?? "(w-tw)/2"}`,
      `y=${t.y ?? st.y}`,
      `alpha='${alpha}'`,
      `enable='between(t,${num(a)},${num(b)})'`,
    ];
    if (st.border) opts.push(`borderw=${st.border}`, `bordercolor=${st.bcolor}`);
    if (st.box) opts.push("box=1", `boxcolor=${st.box}`, `boxborderw=${Math.round(st.size * 0.3)}`);
    draws.push(`drawtext=${opts.join(":")}`);
  }
  const fadeOut = e.fadeOut ?? 0.3;
  const vEnd = [...draws, fadeOut > 0 ? `fade=t=out:st=${num(total - fadeOut)}:d=${num(fadeOut)}` : null].filter(Boolean);
  f.push(`[${vLabel}]${vEnd.length ? vEnd.join(",") : "null"}[vout]`);

  // 効果音を重ねる
  const mix = [`[ac]volume=${num(e.volume ?? 1)}[base]`];
  const sfxLabels = [];
  for (const [i, s] of (e.sfx ?? []).entries()) {
    const def = SFX[s.type];
    const delay = Math.round(s.at * 1000);
    const gen = def.noise
      ? `anoisesrc=d=${def.d}:c=pink:a=0.6:r=48000,highpass=f=700,afade=t=in:d=${def.d / 2},afade=t=out:st=${def.d / 2}:d=${def.d / 2}`
      : `aevalsrc='${def.e}':s=48000:d=${def.d}`;
    mix.push(`${gen},aformat=channel_layouts=stereo,volume=${num(s.volume ?? 1)},adelay=${delay}|${delay}[s${i}]`);
    sfxLabels.push(`[s${i}]`);
  }
  // 音声ファイル（入力は 素材・画像のあと）
  const voiceBase = 1 + (e.images ?? []).length;
  for (const [i, v] of (e.voices ?? []).entries()) {
    const delay = Math.round(v.at * 1000);
    mix.push(
      `[${voiceBase + i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${num(v.volume ?? 1)},adelay=${delay}|${delay}[vo${i}]`,
    );
    sfxLabels.push(`[vo${i}]`);
  }
  f.push(...mix);
  const k = 1 + sfxLabels.length;
  f.push(
    k > 1
      ? `[base]${sfxLabels.join("")}amix=inputs=${k}:duration=first:dropout_transition=0,volume=${k},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[aout0]`
      : "[base]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[aout0]",
  );
  f.push(`[aout0]atrim=duration=${num(total)}${fadeOut > 0 ? `,afade=t=out:st=${num(total - fadeOut)}:d=${num(fadeOut)}` : ""}[aout]`);

  mkdirSync(OUT, { recursive: true });
  const dst = path.join(OUT, e.out);
  const tmp = path.join(OUT, `.${e.out}.part.mp4`);
  const graph = path.join(tmpDir, "graph.txt");
  writeFileSync(graph, f.join(";\n"));
  try {
    run("ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-i", src,
      ...(e.images ?? []).flatMap((im) => ["-loop", "1", "-framerate", String(FPS), "-t", num(total), "-i", path.resolve(MEDIA, im.file)]),
      ...(e.voices ?? []).flatMap((v) => ["-i", path.resolve(MEDIA, v.file)]),
      "-filter_complex_script", graph, "-map", "[vout]", "-map", "[aout]",
      "-c:v", "libx264", "-crf", "20", "-preset", "medium", "-r", String(FPS),
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
      "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
      "-map_metadata", "-1", "-movflags", "+faststart", "-t", num(total), tmp,
    ]);
    renameSync(tmp, dst);
  } finally {
    rmSync(tmp, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
  }
  // 確認用：0.5秒ごとの静止画一覧
  mkdirSync(CHECK, { recursive: true });
  const outName = path.basename(OUT) === "videos" ? e.out : `${path.basename(OUT)}_${e.out}`;
  const per = Math.max(0.5, Math.ceil((total / 40) * 2) / 2);
  run("ffmpeg", [
    "-nostdin", "-v", "error", "-y", "-i", dst, "-an",
    "-vf", `fps=1/${per},scale=480:270,drawtext=fontfile=${FONT}:text='%{pts\\:hms}':fontsize=26:fontcolor=white:box=1:boxcolor=black@0.7:x=6:y=6,tile=8x5`,
    "-frames:v", "1", "-update", "1", path.join(CHECK, `${outName}.jpg`),
  ]);
  return { out: dst, total };
}

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("使い方: npm run edit -- media/edits/s1_a.json [...] | all");
  process.exit(1);
}
const files =
  args[0] === "all"
    ? readdirSync(EDITS).filter((x) => x.endsWith(".json")).sort().map((x) => path.join(EDITS, x))
    : args.map((a) => path.resolve(a));
let failed = 0;
for (const file of files) {
  try {
    const t0 = Date.now();
    const r = render(file);
    console.log(`OK   ${path.relative(ROOT, r.out)}  ${r.total.toFixed(1)}秒  (${((Date.now() - t0) / 1000).toFixed(0)}秒で書き出し)`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${path.relative(ROOT, file)}  ${err.message}`);
  }
}
process.exitCode = failed ? 1 : 0;
