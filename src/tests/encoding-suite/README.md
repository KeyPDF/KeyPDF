# PDF Text Encoding Test Suite

A corpus of **27** small, single-page PDFs, each exercising a **different PDF
text encoding / font type**, for testing PDF text editing/extraction. Every case
is generated from scratch (no PDF library) so the bytes are fully controlled and
inspectable.

```
tests/encoding-suite/
├── generate.js      # regenerate the whole corpus
├── pdfbuild.js      # low-level PDF writer (objects, xref, string escaping)
├── ttf.js           # minimal TrueType/OpenType reader (cmap/hmtx) for embedding
├── pfb.js           # PFB -> Type1 /FontFile (Length1/2/3) converter
├── encodings.js     # WinAnsi/MacRoman/Standard/Symbol/ZapfDingbats code tables
├── fonts/           # NimbusSans-Regular.otf (CFF), Lato-Regular.pfb (Type1)
├── pdfs/            # the 27 generated test PDFs
├── manifest.json    # machine-readable description of every case
└── README.md
```

## Regenerate

```bash
node tests/encoding-suite/generate.js
```

Embedded-font cases reuse `basettffonts/LiberationSans/LiberationSans-Regular.ttf`
(TrueType), `fonts/NimbusSans-Regular.otf` (CFF/OpenType), and
`fonts/Lato-Regular.pfb` (Type1).

## Coverage

| # | File | Font / encoding | Notable |
|---|------|-----------------|---------|
| 01 | `01-type1-helvetica-winansi` | Type1 base-14, **WinAnsiEncoding** | CP1252 high code points |
| 02 | `02-type1-helvetica-macroman` | Type1 base-14, **MacRomanEncoding** | same glyphs, different bytes |
| 03 | `03-type1-helvetica-standard` | Type1 base-14, **StandardEncoding** | ligatures fi/fl, curly quotes |
| 04 | `04-type1-helvetica-no-encoding` | Type1, **no /Encoding** | font built-in encoding |
| 05 | `05-type1-differences-remap` | WinAnsi + **/Differences** | codes A–E remapped to •é©™— |
| 06 | `06-symbol-builtin` | **Symbol** built-in | ASCII → Greek/math |
| 07 | `07-zapfdingbats-builtin` | **ZapfDingbats** built-in | dingbat glyphs (extraction unreliable) |
| 08 | `08-base14-multifont` | 3 base-14 fonts | per-run font switching |
| 09 | `09-literal-octal-escapes` | `(...)` literal string | octal escapes + escaped `\( \) \\` |
| 10 | `10-hex-string` | `<...>` hex string | hex-encoded text |
| 11 | `11-tj-kerning-array` | **TJ** array | numeric kerning ≠ characters |
| 12 | `12-type3-font` | **Type3** user glyphs | CharProcs + ToUnicode → ABC |
| 13 | `13-flate-content-stream` | WinAnsi, **FlateDecode** content | stream-decode path |
| 14 | `14-truetype-embedded-winansi` | **embedded TrueType**, WinAnsi | FontFile2 + computed Widths |
| 15 | `15-truetype-embedded-macroman` | embedded TrueType, MacRoman | embedded + Mac code points |
| 16 | `16-type0-identity-h` | **Type0 / CIDFontType2, Identity-H** | 2-byte CIDs + ToUnicode |
| 17 | `17-type0-identity-h-no-tounicode` | Type0 Identity-H, **no ToUnicode** | extraction-failure case |
| 18 | `18-type0-identity-v-vertical` | **Identity-V** (vertical) | vertical metrics / DW2 |
| 19 | `19-mixed-encodings-page` | **mixed** on one page | base-14 + Symbol + TrueType + Type0 |
| 20 | `20-opentype-cff-simple` | **CFF/OpenType** simple, FontFile3/OpenType | PostScript outlines, single-byte |
| 21 | `21-opentype-cff-type0` | **Type0 / CIDFontType0 (CFF)** | CFF branch of composite fonts |
| 22 | `22-type1-embedded-pfb` | **embedded Type1** /FontFile (PFB) | Length1/2/3 eexec program |
| 23 | `23-truetype-symbolic-no-encoding` | **symbolic TrueType**, no /Encoding | code → font cmap directly |
| 24 | `24-macexpert-encoding` | **MacExpertEncoding** | expert-set slots (no plain text) |
| 25 | `25-cjk-unigb-ucs2-h` | **UniGB-UCS2-H** (Adobe-GB1) | Simplified Chinese predefined CMap |
| 26 | `26-cjk-unijis-ucs2-h` | **UniJIS-UCS2-H** (Adobe-Japan1) | Japanese predefined CMap |
| 27 | `27-cjk-uniks-ucs2-h` | **UniKS-UCS2-H** (Adobe-Korea1) | Korean predefined CMap |

## Not covered (remaining gaps)

These need fonts/tooling not available in this environment. Honest boundaries:

- **Embedded CJK glyph outlines.** Cases 25–27 use *non-embedded* predefined
  CMaps (the encoding-decode path, which is what text editing cares about);
  rendering falls back to a substitute font. True embedded CJK needs extracting a
  single font from the Noto CJK `.ttc` collection + CID-keyed CFF handling
  (requires `fontTools` or a standalone CJK OTF).
- **Variable-width / mixed-byte CJK CMaps** — `90ms-RKSJ-H` (Shift-JIS),
  `GBK-EUC-H`, `B5pc-H` (Big5), `KSCms-UHC-H`. Covered the UCS-2 family only.
- **True symbolic `(3,0)` cmap font** (codes `0xF0xx`). Case 23 uses the symbolic
  flag + `(1,0)` Mac cmap instead — no `(3,0)` font was available.
- **CIDToGIDMap as a stream** (non-Identity GID remapping from a real subsetter).
- **Real subsetting** — embedded fonts here are full, not subset.
- **RTL/complex shaping** (Arabic/Hebrew/Indic), combining marks.

## Manifest schema

`manifest.json` lists every case with the fields an editing test cares about:

```jsonc
{
  "file": "16-type0-identity-h.pdf",
  "category": "composite-cid",
  "fontType": "Type0 / CIDFontType2 (embedded)",
  "subtype": "Type0",
  "baseFont": "AAAAAA+LiberationSans",
  "encoding": "Identity-H (2-byte CID)",
  "embedded": true,
  "hasToUnicode": true,
  "extractable": true,        // false => text cannot be recovered (e.g. case 17)
  "expectedText": "...",      // the text an editor should read back (\n = line break)
  "notes": "...",
  "bytes": 213268
}
```

Drive your own edit/extract tests off `expectedText`. The cases with
`"extractable": false` (07 ZapfDingbats, 17 Type0-no-ToUnicode, 24 MacExpert) are
intentional hard/negative cases — a correct editor either recovers nothing or
relies on the embedded glyph data, and should not crash on them.

## Quick sanity check (optional, no editor involved)

```bash
for f in pdfs/*.pdf; do echo "== $f =="; pdffonts "$f" | tail -n +3; pdftotext "$f" -; done
```
