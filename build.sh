#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"

echo "==> [1/3] Rendering all PlantUML diagrams..."
mkdir -p diagrams/out report/build
if [ -f tools/plantuml.jar ]; then
  PLANTUML_LIMIT_SIZE=8192 java -Djava.awt.headless=true -jar tools/plantuml.jar -tpng -o out diagrams/*.puml
  rm -f diagrams/out/*.cmapx
  echo "    Rendered $(ls -1 diagrams/out/*.png | wc -l) PNG diagrams."
else
  echo "    tools/plantuml.jar not present; using existing diagrams/out/*.png."
fi

echo "==> [2/3] Compiling basic LaTeX report (pdflatex x2)..."
(
  cd report
  pdflatex -interaction=nonstopmode -output-directory=build VTix_Report.tex >/dev/null
  pdflatex -interaction=nonstopmode -output-directory=build VTix_Report.tex >/dev/null
)

echo "==> [3/3] Verifying PDF page count..."
if command -v pdfinfo >/dev/null 2>&1; then
  PAGES="$(pdfinfo "$ROOT_DIR/report/build/VTix_Report.pdf" | awk '/Pages:/ {print $2}')"
  SIZE="$(du -h "$ROOT_DIR/report/build/VTix_Report.pdf" | awk '{print $1}')"
  echo "    Built report/build/VTix_Report.pdf (${PAGES} pages, ${SIZE})"
else
  ls -lh "$ROOT_DIR/report/build/VTix_Report.pdf"
fi
