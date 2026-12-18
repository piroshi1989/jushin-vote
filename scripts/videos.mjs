// 本番の動画の確認と変換（仕様書 10章）。素材は media/raw/、出力は media/ の中だけに置く（git にもネットにも上げない）。
//
//   npm run videos -- probe      素材を調べる（縦向き・HDR・音声なし）。前後10秒の静止画一覧を media/check/ に作り、
//                                media/cuts.csv がなければひな形を作る
//   npm run videos -- convert    media/cuts.csv のとおりに切り出して media/videos/ に出す
//                                （1本だけなら npm run videos -- convert s1_a.mp4）
//   npm run videos -- check      stages.json の動画がそろっているか、ダミーのままの物がないかを見る
//
// 素材の場所は MEDIA_DIR（既定 media）で変えられる。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEDIA = path.resolve(ROOT, process.env.MEDIA_DIR ?? "media");
const RAW = path.join(MEDIA, "raw");
const OUT = path.join(MEDIA, "videos");
const CHECK = path.join(MEDIA, "check");
const CUTS = path.join(MEDIA, "cuts.csv");
const HEADER = "file,start,end,out";
const VIDEO_RE = /\.(mov|mp4|m4v|avi|mkv|webm|3gp|mts)$/i;
const FONT = [
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
].find((f) => existsSync(f));

// HDR（HLG・PQ）を SDR（BT.709）に直す
const TONEMAP =
  "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv";

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd}: ${r.stderr.trim().split("\n").slice(-3).join(" / ")}`);
  return r.stdout;
}
const ffmpeg = (args) => run("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args]);

function probe(file) {
  const j = JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
  // 表紙の画像も video として並ぶので除く
  const v = j.streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!v) throw new Error("映像が入っていません");
  // スマホの動画は回転の情報だけを持つことがある。再生したときの向きで判定する
  const side = v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation;
  const turned = Math.abs(Number(side ?? v.tags?.rotate ?? 0)) % 180 === 90;
  return {
    width: turned ? v.height : v.width,
    height: turned ? v.width : v.height,
    codec: v.codec_name,
    duration: Number(j.format.duration),
    hdr: ["arib-std-b67", "smpte2084"].includes(v.color_transfer),
    audio: j.streams.some((s) => s.codec_type === "audio"),
  };
}

/** "75.5" も "1:15.5" も秒にする。空なら null、読めなければ NaN */
function seconds(text) {
  const t = text.trim();
  if (t === "") return null;
  if (!/^(\d+:){0,2}\d+(\.\d+)?$/.test(t)) return NaN;
  return t.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

/** 1行を分ける（ファイル名にコンマがあるときの "…" に対応） */
function splitCsv(line) {
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1]?.replaceAll('""', '"') ?? m[2]).trim());
}
const csvField = (s) => (/[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

function readCuts() {
  if (!existsSync(CUTS)) fail(`${rel(CUTS)} がありません。先に npm run videos -- probe でひな形を作ってください`);
  // Excel で保存したときの BOM と CRLF を除く
  const lines = readFileSync(CUTS, "utf8").replace(/^﻿/, "").split(/\r?\n/);
  const rows = [];
  lines.forEach((line, i) => {
    if (line.trim() === "" || line.startsWith("#") || line.replaceAll(" ", "") === HEADER) return;
    const [file = "", start = "", end = "", out = ""] = splitCsv(line);
    rows.push({ line: i + 1, file, start: seconds(start) ?? 0, end: seconds(end), out });
  });
  return rows;
}

const stageFiles = () =>
  JSON.parse(readFileSync(path.join(ROOT, "stages.json"), "utf8")).stages.flatMap((s) =>
    s.attempts.map((a) => ({ no: s.no, file: a.file })),
  );

const rel = (p) => path.relative(process.cwd(), p) || ".";
function fail(message) {
  console.error(`エラー: ${message}`);
  process.exit(1);
}

function listRaw() {
  if (!existsSync(RAW)) return [];
  return readdirSync(RAW, { recursive: true })
    .filter((f) => VIDEO_RE.test(f) && !path.basename(f).startsWith("."))
    .sort((a, b) => a.localeCompare(b, "ja", { numeric: true }));
}

/** from 秒から1秒ごとに最大10枚を、秒数を書き込んで1枚に並べる */
function contactSheet(src, info, from, out) {
  const fit = "scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2";
  const label = FONT
    ? `,drawtext=fontfile=${FONT}:text='%{eif\\:t+${from}\\:d}s':fontsize=40:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=8:x=10:y=10`
    : "";
  const vf = `fps=1:round=up:start_time=0,${info.hdr ? `${TONEMAP},` : ""}${fit},format=yuv420p${label},tile=5x2`;
  ffmpeg(["-ss", String(from), "-t", "10", "-i", src, "-an", "-vf", vf, "-frames:v", "1", "-update", "1", out]);
}

function cmdProbe() {
  const files = listRaw();
  if (files.length === 0) fail(`${rel(RAW)} に動画がありません（stage1/ … stage7/ に分けて入れてください）`);
  mkdirSync(CHECK, { recursive: true });
  const template = [HEADER];
  let portrait = 0;
  let broken = 0;
  for (const f of files) {
    const src = path.join(RAW, f);
    try {
      const i = probe(src);
      const isPortrait = i.height > i.width;
      if (isPortrait) portrait++;
      const notes = [
        isPortrait && "縦向き（撮り直し対象）",
        i.hdr && "HDR（変換時にSDRへ直す）",
        !i.audio && "音声なし",
        Math.min(i.width, i.height) < 720 && "解像度が低い",
      ].filter(Boolean);
      console.log(`${f}  ${i.width}x${i.height} ${i.codec} ${i.duration.toFixed(1)}秒${notes.length ? `  ★${notes.join("、")}` : ""}`);
      const name = f.replace(/[/\\]/g, "_");
      contactSheet(src, i, 0, path.join(CHECK, `${name}.head.jpg`));
      const tail = Math.max(0, Math.floor(i.duration) - 9);
      if (tail > 0) contactSheet(src, i, tail, path.join(CHECK, `${name}.tail.jpg`));
      template.push(`${csvField(f)},0,${i.duration.toFixed(1)},`);
    } catch (e) {
      broken++;
      console.log(`${f}  ★読めません: ${e.message}`);
    }
  }
  console.log(`\n${files.length}本。縦向き ${portrait}本、読めない物 ${broken}本。前後の静止画: ${rel(CHECK)}/`);
  if (existsSync(CUTS)) console.log(`${rel(CUTS)} はすでにあるので変えていません`);
  else {
    writeFileSync(CUTS, `${template.join("\n")}\n`);
    console.log(`ひな形を作りました: ${rel(CUTS)}（start・end の秒数と out の名前を書く）`);
  }
  if (broken) process.exitCode = 1;
}

function cmdConvert(only) {
  let rows = readCuts();
  if (only) {
    rows = rows.filter((r) => r.out === only);
    if (rows.length === 0) fail(`${rel(CUTS)} に out が ${only} の行がありません`);
  }
  const skipped = rows.filter((r) => r.out === "");
  rows = rows.filter((r) => r.out !== "");

  // 変換を始める前に全行を確かめる。1つでも誤りがあれば何も変えない
  const errors = [];
  const seen = new Set();
  for (const r of rows) {
    const at = `${r.line}行目（${r.out}）`;
    if (!/^[A-Za-z0-9_-]+\.mp4$/.test(r.out)) errors.push(`${at}: out は半角英数字の名前.mp4 にしてください`);
    if (seen.has(r.out)) errors.push(`${at}: out が重複しています`);
    seen.add(r.out);
    const src = path.resolve(RAW, r.file);
    if (!src.startsWith(RAW + path.sep) || !existsSync(src)) {
      errors.push(`${at}: 素材がありません: ${r.file}`);
      continue;
    }
    if (Number.isNaN(r.start) || Number.isNaN(r.end)) {
      errors.push(`${at}: 秒数が読めません（例 3.5 か 1:03.5）`);
      continue;
    }
    try {
      r.info = probe(src);
    } catch (e) {
      errors.push(`${at}: ${e.message}`);
      continue;
    }
    r.src = src;
    r.end ??= r.info.duration;
    if (r.end <= r.start) errors.push(`${at}: end が start 以前です`);
    if (r.end > r.info.duration + 0.5) errors.push(`${at}: end（${r.end}秒）が素材の長さ（${r.info.duration.toFixed(1)}秒）を超えています`);
  }
  if (errors.length) fail(`${rel(CUTS)} に誤りがあります。何も変換していません\n- ${errors.join("\n- ")}`);

  mkdirSync(OUT, { recursive: true });
  mkdirSync(CHECK, { recursive: true });
  const portrait = rows.filter((r) => r.info.height > r.info.width);
  const failed = [];
  let done = 0;
  for (const r of rows) {
    if (portrait.includes(r)) continue;
    const dur = r.end - r.start;
    const dst = path.join(OUT, r.out);
    // 途中で止まっても壊れた動画が残らないよう、別名で書き終えてから置き換える
    const tmp = path.join(OUT, `.${r.out}.part.mp4`);
    const vf = [
      "fps=30",
      r.info.hdr && TONEMAP,
      "scale=1920:1080:force_original_aspect_ratio=decrease",
      "pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p",
    ].filter(Boolean).join(",");
    try {
      ffmpeg([
        "-ss", String(r.start), "-t", String(dur), "-i", r.src,
        ...(r.info.audio ? [] : ["-f", "lavfi", "-t", String(dur), "-i", "anullsrc=r=48000:cl=stereo"]),
        "-map", "0:V:0", "-map", r.info.audio ? "0:a:0" : "1:a:0",
        "-vf", vf,
        ...(r.info.audio ? ["-af", "loudnorm=I=-16:TP=-1.5:LRA=11"] : []),
        "-c:v", "libx264", "-crf", "20", "-preset", "medium",
        ...(r.info.hdr ? ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"] : []),
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
        // 撮影場所などの情報を残さない
        "-map_metadata", "-1", "-movflags", "+faststart", tmp,
      ]);
      const got = probe(tmp);
      if (got.width !== 1920 || got.height !== 1080 || Math.abs(got.duration - dur) > 0.5) {
        throw new Error(`できた動画が想定と違います（${got.width}x${got.height} ${got.duration.toFixed(1)}秒）`);
      }
      // 最初・中間・最後
      const n = Math.max(1, Math.round(got.duration * 30));
      const picks = [0, Math.floor(n / 2), Math.max(0, n - 3)].map((k) => `eq(n\\,${k})`).join("+");
      ffmpeg([
        "-i", tmp, "-an", "-vf", `select=${picks},scale=640:360,tile=3x1`,
        "-frames:v", "1", "-vsync", "vfr", "-update", "1", path.join(CHECK, `${r.out}.out.jpg`),
      ]);
      renameSync(tmp, dst);
      done++;
      console.log(`OK   ${r.out}  ${got.duration.toFixed(1)}秒  ← ${r.file}${r.info.hdr ? "（HDR→SDR）" : ""}${r.info.audio ? "" : "（音声なし）"}`);
    } catch (e) {
      rmSync(tmp, { force: true });
      failed.push(r.out);
      console.log(`FAIL ${r.out}  ${e.message}`);
    }
  }
  for (const r of portrait) console.log(`--   ${r.out}  縦向きなので変換していません（撮り直し対象）: ${r.file}`);
  for (const r of skipped) console.log(`--   out が空なので飛ばしました: ${r.file}`);
  console.log(`\n変換 ${done}本、失敗 ${failed.length}本、縦向き ${portrait.length}本。最初・中間・最後の静止画: ${rel(CHECK)}/*.out.jpg`);
  if (failed.length || portrait.length) process.exitCode = 1;
  if (!only) cmdCheck();
}

/** 変換した物か：cuts.csv に行があり、動画が cuts.csv の長さと合うか */
function cmdCheck() {
  const cuts = existsSync(CUTS) ? readCuts().filter((r) => r.out) : [];
  const wanted = stageFiles();
  const names = new Set(wanted.map((w) => w.file));
  console.log("\nstages.json との突き合わせ");
  let bad = 0;
  for (const { no, file } of wanted) {
    const dst = path.join(OUT, file);
    const cut = cuts.find((c) => c.out === file);
    let problem = null;
    const edit = path.join(MEDIA, "edits", file.replace(/\.mp4$/, ".json"));
    if (!existsSync(dst)) problem = "動画がありません";
    else if (existsSync(edit)) problem = statSync(dst).mtimeMs < statSync(edit).mtimeMs ? "編集の指示書より古い（npm run edit で書き出し直す）" : null;
    else if (!cut) problem = "cuts.csv にも media/edits/ にもありません（ダミーのまま）";
    else {
      const got = probe(dst).duration;
      const src = path.join(RAW, cut.file);
      const end = cut.end ?? (existsSync(src) ? probe(src).duration : NaN);
      if (!(Math.abs(got - (end - cut.start)) <= 0.5)) problem = "cuts.csv と長さが違います（まだ変換していない）";
    }
    if (problem) bad++;
    console.log(`${problem ? "★  " : "OK "} ${no}番 ${file}${problem ? `  ${problem}` : ""}`);
  }
  for (const c of cuts) if (!names.has(c.out)) console.log(`★   ${c.out} は stages.json にありません（使われない）`);
  console.log(bad ? `${bad}本がそろっていません` : "すべてそろっています");
  if (bad) process.exitCode = 1;
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "probe") cmdProbe();
else if (cmd === "convert") cmdConvert(arg);
else if (cmd === "check") cmdCheck();
else fail("使い方: npm run videos -- probe | convert [出力名.mp4] | check");
