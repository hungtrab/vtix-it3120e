#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

echo "==> [1/4] Rendering all PlantUML diagrams..."
mkdir -p diagrams/out
PLANTUML_LIMIT_SIZE=8192 java -Djava.awt.headless=true -jar tools/plantuml.jar -tpng -o out diagrams/*.puml
rm -f diagrams/out/*.cmapx
echo "    Rendered $(ls -1 diagrams/out/*.png | wc -l) PNG diagrams."

echo "==> [2/4] Building report HTML..."
python3 report/build_report.py

echo "==> [3/4] Exporting PDF via headless Chromium..."
BROWSER=""
for candidate in chromium chromium-browser google-chrome; do
  if command -v "$candidate" >/dev/null 2>&1; then
    BROWSER="$candidate"
    break
  fi
done
if [ -z "$BROWSER" ]; then
  echo "ERROR: No chromium/google-chrome found in PATH." >&2
  exit 1
fi

"$BROWSER" --headless --disable-gpu --no-sandbox \
  --print-to-pdf="$ROOT_DIR/report/build/VTix_Report.pdf" \
  --no-pdf-header-footer \
  "file://$ROOT_DIR/report/build/VTix_Report.html" >/dev/null 2>&1

echo "==> [4/4] Verifying PDF page count..."
if command -v pdfinfo >/dev/null 2>&1; then
  PAGES="$(pdfinfo "$ROOT_DIR/report/build/VTix_Report.pdf" | awk '/Pages:/ {print $2}')"
  SIZE="$(du -h "$ROOT_DIR/report/build/VTix_Report.pdf" | awk '{print $1}')"
  echo "    Built report/build/VTix_Report.pdf — ${PAGES} pages (${SIZE})"
else
  ls -lh "$ROOT_DIR/report/build/VTix_Report.pdf"
fi
