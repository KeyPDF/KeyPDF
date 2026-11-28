#!/usr/bin/env python3
import json
import re
import sys

import fitz


def normalize_text(value):
    text = str(value or "")
    text = re.sub(r"\s+", " ", text).strip()
    return text


def collect_block_text(block):
    lines = []
    for line in block.get("lines", []):
      spans = []
      for span in line.get("spans", []):
          text = span.get("text", "")
          if text:
              spans.append(text)
      line_text = "".join(spans).strip()
      if line_text:
          lines.append(line_text)
    return "\n".join(lines).strip()


def rect_to_box(rect, idx, source):
    x0, y0, x1, y1 = rect
    return {
        "id": f"{source}-{idx}",
        "source": source,
        "left": float(x0),
        "top": float(y0),
        "right": float(x1),
        "bottom": float(y1),
        "width": float(max(0, x1 - x0)),
        "height": float(max(0, y1 - y0)),
    }


def detect_textboxes(page):
    boxes = []
    data = page.get_text("dict", sort=False)
    block_idx = 0
    for block in data.get("blocks", []):
        if block.get("type") != 0:
            continue
        text = collect_block_text(block)
        if not text:
            continue
        entry = rect_to_box(block.get("bbox", (0, 0, 0, 0)), block_idx, "block")
        entry["text"] = text
        entry["normalizedText"] = normalize_text(text)
        entry["lineCount"] = len([line for line in text.splitlines() if line.strip()]) or 1
        boxes.append(entry)
        block_idx += 1

    try:
        tables = page.find_tables()
    except Exception:
        tables = None

    if tables and getattr(tables, "tables", None):
        cell_idx = 0
        for table in tables.tables:
            for cell in getattr(table, "cells", []) or []:
                if not cell:
                    continue
                text = page.get_textbox(cell).strip()
                if not text:
                    continue
                entry = rect_to_box(cell, cell_idx, "table-cell")
                entry["text"] = text
                entry["normalizedText"] = normalize_text(text)
                entry["lineCount"] = len([line for line in text.splitlines() if line.strip()]) or 1
                boxes.append(entry)
                cell_idx += 1

    return boxes


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: fitz-textbox-detect.py <pdf> [page_number]")

    pdf_path = sys.argv[1]
    page_number = int(sys.argv[2]) if len(sys.argv) > 2 else 1
    doc = fitz.open(pdf_path)
    page = doc[page_number - 1]

    output = {
        "pdfPath": pdf_path,
        "pageNumber": page_number,
        "pageCount": doc.page_count,
        "pageRect": {
            "left": float(page.rect.x0),
            "top": float(page.rect.y0),
            "right": float(page.rect.x1),
            "bottom": float(page.rect.y1),
            "width": float(page.rect.width),
            "height": float(page.rect.height),
        },
        "textboxes": detect_textboxes(page),
    }
    json.dump(output, sys.stdout, indent=2)


if __name__ == "__main__":
    main()
