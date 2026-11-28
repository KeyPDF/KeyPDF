#!/usr/bin/env python3
import json
import re
import sys

import pdfplumber


def normalize_text(value):
    return re.sub(r"\s+", " ", str(value or "")).strip()


def rect_to_box(rect, idx, source):
    x0, top, x1, bottom = rect
    return {
        "id": f"{source}-{idx}",
        "source": source,
        "left": float(x0),
        "top": float(top),
        "right": float(x1),
        "bottom": float(bottom),
        "width": float(max(0, x1 - x0)),
        "height": float(max(0, bottom - top)),
    }


def line_to_box(line, idx):
    entry = rect_to_box(
        (
            line.get("x0", 0),
            line.get("top", 0),
            line.get("x1", 0),
            line.get("bottom", 0),
        ),
        idx,
        "line",
    )
    text = str(line.get("text", "")).strip()
    entry["text"] = text
    entry["normalizedText"] = normalize_text(text)
    entry["lineCount"] = 1
    return entry


def compute_iou(a, b):
    left = max(float(a[0]), float(b[0]))
    top = max(float(a[1]), float(b[1]))
    right = min(float(a[2]), float(b[2]))
    bottom = min(float(a[3]), float(b[3]))
    if right <= left or bottom <= top:
        return 0.0
    intersection = (right - left) * (bottom - top)
    a_area = max(0.0, (float(a[2]) - float(a[0])) * (float(a[3]) - float(a[1])))
    b_area = max(0.0, (float(b[2]) - float(b[0])) * (float(b[3]) - float(b[1])))
    union = a_area + b_area - intersection
    return intersection / union if union > 0 else 0.0


def line_bbox(line):
    return (
        float(line.get("x0", 0)),
        float(line.get("top", 0)),
        float(line.get("x1", 0)),
        float(line.get("bottom", 0)),
    )


def merge_paragraph_lines(lines):
    paragraphs = []
    for line in sorted(lines, key=lambda item: (float(item.get("top", 0)), float(item.get("x0", 0)))):
        text = str(line.get("text", "")).strip()
        if not text:
            continue
        bbox = line_bbox(line)
        height = max(0.0, bbox[3] - bbox[1])
        candidate = None
        for paragraph in reversed(paragraphs):
            v_gap = bbox[1] - paragraph["bottom"]
            if v_gap < -1 or v_gap > max(6.0, paragraph["median_height"] * 0.6):
                continue
            if abs(bbox[0] - paragraph["left_anchor"]) > max(18.0, paragraph["median_height"] * 1.6):
                continue
            candidate = paragraph
            break
        if candidate is None:
            paragraphs.append({
                "left": bbox[0],
                "top": bbox[1],
                "right": bbox[2],
                "bottom": bbox[3],
                "left_anchor": bbox[0],
                "median_height": height or 12.0,
                "heights": [height or 12.0],
                "texts": [text],
            })
            continue
        candidate["left"] = min(candidate["left"], bbox[0])
        candidate["top"] = min(candidate["top"], bbox[1])
        candidate["right"] = max(candidate["right"], bbox[2])
        candidate["bottom"] = max(candidate["bottom"], bbox[3])
        candidate["texts"].append(text)
        candidate["heights"].append(height or candidate["median_height"])
        sorted_heights = sorted(candidate["heights"])
        candidate["median_height"] = sorted_heights[len(sorted_heights) // 2]

    boxes = []
    for idx, paragraph in enumerate(paragraphs):
        text = "\n".join(paragraph["texts"]).strip()
        if not text:
            continue
        entry = rect_to_box(
            (paragraph["left"], paragraph["top"], paragraph["right"], paragraph["bottom"]),
            idx,
            "paragraph",
        )
        entry["text"] = text
        entry["normalizedText"] = normalize_text(text)
        entry["lineCount"] = len([part for part in paragraph["texts"] if str(part).strip()]) or 1
        boxes.append(entry)
    return boxes


def extract_cell_text(page, cell):
    crop = page.crop(cell)
    lines = crop.extract_text_lines(strip=True, return_chars=False) or []
    text = "\n".join(str(line.get("text", "")).strip() for line in lines if str(line.get("text", "")).strip())
    return text.strip()


def detect_textboxes(page):
    boxes = []
    non_empty_cells = []

    cell_idx = 0
    for table in page.find_tables() or []:
        for cell in table.cells or []:
            if not cell:
                continue
            text = extract_cell_text(page, cell)
            if not text:
                continue
            entry = rect_to_box(cell, cell_idx, "table-cell")
            entry["text"] = text
            entry["normalizedText"] = normalize_text(text)
            entry["lineCount"] = len([part for part in text.splitlines() if part.strip()]) or 1
            boxes.append(entry)
            non_empty_cells.append(cell)
            cell_idx += 1

    remaining_lines = []
    for line in page.extract_text_lines(strip=True, return_chars=False) or []:
        text = str(line.get("text", "")).strip()
        if not text:
            continue
        bbox = line_bbox(line)
        overlaps_table_text = any(compute_iou(bbox, cell) >= 0.55 for cell in non_empty_cells)
        if overlaps_table_text:
            continue
        remaining_lines.append(line)

    for entry in merge_paragraph_lines(remaining_lines):
        boxes.append(entry)

    return boxes


def main():
    if len(sys.argv) < 2:
        raise SystemExit("Usage: pdfplumber-textbox-detect.py <pdf> [page_number]")

    pdf_path = sys.argv[1]
    page_number = int(sys.argv[2]) if len(sys.argv) > 2 else 1

    with pdfplumber.open(pdf_path) as pdf:
        page = pdf.pages[page_number - 1]
        width = float(page.width)
        height = float(page.height)
        output = {
            "pdfPath": pdf_path,
            "pageNumber": page_number,
            "pageCount": len(pdf.pages),
            "pageRect": {
                "left": 0.0,
                "top": 0.0,
                "right": width,
                "bottom": height,
                "width": width,
                "height": height,
            },
            "textboxes": detect_textboxes(page),
        }
        json.dump(output, sys.stdout, indent=2)


if __name__ == "__main__":
    main()
