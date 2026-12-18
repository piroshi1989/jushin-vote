#!/usr/bin/env bash
# stages.json にある全動画のダミー（色と文字だけ）を media/videos/ に作る（仕様書 7章）。
# 使い方: npm run dummy-videos  （秒数を変えるなら DUR=20 npm run dummy-videos）
set -euo pipefail

cd "$(dirname "$0")/.."
OUT=media/videos
DUR="${DUR:-8}"
FONT="${FONT:-/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc}"
[ -f "$FONT" ] || FONT=/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
mkdir -p "$OUT"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# file<TAB>場面番号<TAB>場面名<TAB>異変か
node -e '
  const fs = require("fs");
  const s = require(fs.existsSync("./stages.prod.json") ? "./stages.prod.json" : "./stages.json");
  for (const st of s.stages) for (const a of st.attempts)
    console.log([a.file, st.no, st.title, a.isAnomaly ? "1" : "0"].join("\t"));
' > "$TMP/list.tsv"

COLORS=(0x1f4e79 0x7a2e2e 0x2e6b3a 0x5b2e7a 0x7a5b2e 0x2e5f7a 0x6b2e5a)

while IFS=$'\t' read -r file no title anomaly; do
  color=${COLORS[$(( (no - 1) % ${#COLORS[@]} ))]}
  printf '%s番 %s' "$no" "$title" > "$TMP/t1.txt"
  printf '%s' "$file" > "$TMP/t2.txt"
  if [ "$anomaly" = "1" ]; then printf '（ダミー：異変あり）' > "$TMP/t3.txt"; else printf '（ダミー：異変なし）' > "$TMP/t3.txt"; fi
  echo "作成: $OUT/$file"
  # -nostdin がないと ffmpeg が一覧（標準入力）を読んでしまう
  ffmpeg -nostdin -v error -y \
    -f lavfi -i "color=c=${color}:s=1920x1080:r=30:d=${DUR}" \
    -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=${DUR}" \
    -vf "drawtext=fontfile=${FONT}:textfile=$TMP/t1.txt:fontsize=180:fontcolor=white:x=(w-tw)/2:y=260,\
drawtext=fontfile=${FONT}:textfile=$TMP/t2.txt:fontsize=90:fontcolor=white@0.85:x=(w-tw)/2:y=520,\
drawtext=fontfile=${FONT}:textfile=$TMP/t3.txt:fontsize=70:fontcolor=white@0.7:x=(w-tw)/2:y=660,\
drawtext=fontfile=${FONT}:text='%{pts\:hms}':fontsize=60:fontcolor=white:x=(w-tw)/2:y=860" \
    -af "volume=0.15" \
    -c:v libx264 -preset veryfast -crf 28 -pix_fmt yuv420p \
    -c:a aac -b:a 96k -shortest -movflags +faststart \
    "$OUT/$file"
done < "$TMP/list.tsv"

echo "完了: $(wc -l < "$TMP/list.tsv") 本"
