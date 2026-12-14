#!/usr/bin/env python3
"""
Pure-Python Markdown -> Print-Ready HTML builder for VTix IT3120E Report.
Supports:
  @include relative/path.md
  @fig relative/path.png | Caption text
Zero external pip dependencies!
"""

import html
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPORT_MD = ROOT / "report" / "report.md"
OUT_DIR = ROOT / "report" / "build"
OUT_HTML = OUT_DIR / "VTix_Report.html"


def expand_includes(text: str, base_dir: Path) -> str:
    out_lines = []
    for line in text.splitlines():
        m = re.match(r"^@include\s+(.+)$", line.strip())
        if m:
            inc_path = (base_dir / m.group(1).strip()).resolve()
            content = inc_path.read_text(encoding="utf-8")
            # Strip top-level H1 from included docs so report heading hierarchy stays clean
            lines = content.splitlines()
            if lines and lines[0].startswith("# "):
                lines = lines[1:]
            # Demote headings by 1 level inside included sections
            demoted = []
            for l in lines:
                if re.match(r"^#{1,5}\s", l):
                    demoted.append("#" + l)
                else:
                    demoted.append(l)
            out_lines.append("\n".join(demoted))
        else:
            out_lines.append(line)
    return "\n".join(out_lines)


def inline_md(s: str) -> str:
    s = html.escape(s)
    # Protect inline code spans so asterisks/brackets inside code aren't parsed as bold/italic
    code_spans = []
    def _save_code(m):
        idx = len(code_spans)
        code_spans.append(f"<code>{m.group(1)}</code>")
        return f"\x00CODE{idx}\x00"
    s = re.sub(r"`([^`]+)`", _save_code, s)
    # Links [text](url)
    s = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", r'<a href="\2">\1</a>', s)
    # Bold
    s = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", s)
    # Italic
    s = re.sub(r"\*([^*]+)\*", r"<em>\1</em>", s)
    # Restore code spans
    for idx, span in enumerate(code_spans):
        s = s.replace(f"\x00CODE{idx}\x00", span)
    return s


def md_to_html(md_text: str) -> str:
    lines = md_text.splitlines()
    html_parts = []
    i = 0
    in_ul = False
    in_ol = False

    def close_lists():
        nonlocal in_ul, in_ol
        if in_ul:
            html_parts.append("</ul>")
            in_ul = False
        if in_ol:
            html_parts.append("</ol>")
            in_ol = False

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # Blank line
        if not stripped:
            close_lists()
            i += 1
            continue

        # Horizontal rule
        if stripped == "---":
            close_lists()
            html_parts.append("<hr />")
            i += 1
            continue

        # Figure directive: @fig path | caption
        m_fig = re.match(r"^@fig\s+([^|]+)\|\s*(.+)$", stripped)
        if m_fig:
            close_lists()
            img_rel = m_fig.group(1).strip()
            caption = m_fig.group(2).strip()
            abs_img = (ROOT / img_rel).resolve()
            rel_from_build = os.path.relpath(abs_img, OUT_DIR)
            html_parts.append(
                f'<figure><img src="{html.escape(rel_from_build)}" alt="{html.escape(caption)}" />'
                f"<figcaption>{inline_md(caption)}</figcaption></figure>"
            )
            i += 1
            continue

        # Code block
        if stripped.startswith("```"):
            close_lists()
            code_lines = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            i += 1
            html_parts.append("<pre><code>" + html.escape("\n".join(code_lines)) + "</code></pre>")
            continue

        # Headings
        m_h = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        if m_h:
            close_lists()
            lvl = len(m_h.group(1))
            cls = ' class="chapter-break"' if lvl == 2 and m_h.group(2).startswith("Chapter ") else ""
            html_parts.append(f"<h{lvl}{cls}>{inline_md(m_h.group(2))}</h{lvl}>")
            i += 1
            continue

        # Tables
        if stripped.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:\-|]+\|$", lines[i + 1].strip()):
            close_lists()
            def split_row(row_str):
                return [c.replace("\\|", "|").strip() for c in re.split(r"(?<!\\)\|", row_str.strip().strip("|"))]
            header_cells = split_row(stripped)
            i += 2
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                rows.append(split_row(lines[i]))
                i += 1
            table_html = ["<table><thead><tr>"]
            for h in header_cells:
                table_html.append(f"<th>{inline_md(h)}</th>")
            table_html.append("</tr></thead><tbody>")
            for row in rows:
                table_html.append("<tr>")
                for c in row:
                    table_html.append(f"<td>{inline_md(c)}</td>")
                table_html.append("</tr>")
            table_html.append("</tbody></table>")
            html_parts.append("".join(table_html))
            continue

        # Unordered list (supports 2-space nested items)
        m_ul = re.match(r"^(\s*)[-*]\s+(.+)$", line)
        if m_ul:
            indent = len(m_ul.group(1))
            if in_ol:
                html_parts.append("</ol>")
                in_ol = False
            if not in_ul:
                html_parts.append("<ul>")
                in_ul = True
            cls = ' class="sub-li"' if indent >= 2 else ""
            html_parts.append(f"<li{cls}>{inline_md(m_ul.group(2).strip())}</li>")
            i += 1
            continue

        # Ordered list
        m_ol = re.match(r"^\d+\.\s+(.+)$", stripped)
        if m_ol:
            if in_ul:
                html_parts.append("</ul>")
                in_ul = False
            if not in_ol:
                html_parts.append("<ol>")
                in_ol = True
            html_parts.append(f"<li>{inline_md(m_ol.group(1))}</li>")
            i += 1
            continue

        # Paragraph (preserve explicit markdown hard line breaks ending with two spaces)
        close_lists()
        para = [(line.rstrip(), line.endswith("  "))]
        i += 1
        while (
            i < len(lines)
            and lines[i].strip()
            and not re.match(r"^(#{1,6}\s|[-*]\s|\d+\.\s|\||```|@fig|---)", lines[i].strip())
        ):
            para.append((lines[i].rstrip(), lines[i].endswith("  ")))
            i += 1
        rendered_chunks = []
        for idx, (chunk, hard_br) in enumerate(para):
            rendered_chunks.append(inline_md(chunk.strip()))
            if idx < len(para) - 1:
                rendered_chunks.append("<br />" if hard_br else " ")
        html_parts.append(f"<p>{''.join(rendered_chunks)}</p>")

    close_lists()
    return "\n".join(html_parts)


TEMPLATE = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>VTix — IT3120E System Analysis & Design Report</title>
  <style>
    @page {
      size: A4;
      margin: 13mm 13mm 15mm 13mm;
      @bottom-right { content: "Page " counter(page) " / " counter(pages); font-size: 9pt; color: #475569; }
      @bottom-left { content: "VTix — IT3120E System Analysis & Design"; font-size: 9pt; color: #475569; }
    }
    body { font-family: "DejaVu Sans", Arial, sans-serif; font-size: 9pt; line-height: 1.4; color: #0f172a; margin: 0; }
    h1 { font-size: 20pt; color: #0f172a; margin: 0 0 6pt; border-bottom: 2.5pt solid #1d4ed8; padding-bottom: 6pt; }
    h2 { font-size: 13.5pt; color: #1e3a8a; margin: 14pt 0 6pt; border-bottom: 1pt solid #cbd5e1; padding-bottom: 3pt; break-after: avoid; }
    h2.chapter-break { page-break-before: always; break-before: page; }
    h3 { font-size: 11pt; color: #0f172a; margin: 10pt 0 4pt; break-after: avoid; page-break-after: avoid; }
    h4 { font-size: 9.8pt; color: #1e40af; margin: 8pt 0 3pt; break-after: avoid; page-break-after: avoid; }
    p { margin: 0 0 6pt; text-align: justify; }
    ul, ol { margin: 0 0 7pt 16pt; padding: 0; }
    li { margin-bottom: 2.5pt; }
    li.sub-li { margin-left: 14pt; list-style-type: circle; }
    code { font-family: "DejaVu Sans Mono", monospace; font-size: 8.3pt; background: #f1f5f9; padding: 1pt 3pt; border-radius: 3pt; color: #0f172a; }
    pre { background: #f8fafc; border: 1pt solid #cbd5e1; padding: 7pt; border-radius: 4pt; overflow-x: auto; font-size: 8pt; break-inside: avoid; }
    table { width: 100%; border-collapse: collapse; margin: 5pt 0 8pt; font-size: 7.8pt; }
    th, td { border: 0.6pt solid #cbd5e1; padding: 3pt 4.5pt; text-align: left; vertical-align: top; }
    th { background: #eff6ff; color: #1e3a8a; font-weight: 700; }
    tr { break-inside: avoid; }
    figure { margin: 6pt 0 9pt; text-align: center; break-inside: avoid; page-break-inside: avoid; }
    figure img { max-width: 100%; max-height: 128mm; object-fit: contain; border: 0.6pt solid #e2e8f0; border-radius: 4pt; padding: 2pt; background: #fff; }
    figcaption { font-size: 8.3pt; color: #475569; margin-top: 4pt; font-style: italic; }
    hr { border: none; border-top: 0.8pt solid #cbd5e1; margin: 10pt 0; }
    a { color: #1d4ed8; text-decoration: none; }
  </style>
</head>
<body>
__BODY__
</body>
</html>
"""


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    raw = REPORT_MD.read_text(encoding="utf-8")
    expanded = expand_includes(raw, ROOT)
    body = md_to_html(expanded)
    OUT_HTML.write_text(TEMPLATE.replace("__BODY__", body), encoding="utf-8")
    print(f"Built {OUT_HTML} ({OUT_HTML.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
