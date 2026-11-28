// ============================================================================
// PDF Native Writer - Complete XREF Rebuild (Non-Incremental)
// ============================================================================
//
// This module provides fast, native PDF writing with complete XREF table
// rebuilding. Unlike incremental updates, this approach:
// 1. Parses ALL XREF tables (follows /Prev chain to get complete history)
// 2. Extracts all objects (including from ObjStm compressed streams)
// 3. Applies modifications
// 4. Writes a completely new PDF with single rebuilt XREF
//
// Advantages:
// - Cleaner output (no update chains or /Prev)
// - Faster (single XREF lookup)
// - Handles ObjStm properly
// - Better compatibility

"use strict";

class NativePDFWriter {
  constructor(pdfBytes) {
    this.original = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
    this.encoder = new TextEncoder();
    this.decoder = new TextDecoder('latin1');
    this.writer = typeof PDFObjectWriter !== 'undefined' ? new PDFObjectWriter() : null;

    // Parsed data
    this.xrefTable = new Map(); // objNum -> {offset, gen, type: 'free'|'normal'|'compressed', stmNum?, index?}
    this.objects = new Map(); // "num gen" -> {num, gen, dict, stream, raw, dictStr}
    this.trailer = null;
    this.rootNum = null;
    this.infoNum = null;
    this.fileID = null; // trailer /ID array when present
    this.inputPdfVersion = '1.7';
    this.outputPdfVersion = '1.7';
    this.originalXRefOffset = null;

    // Object tracking
    this.deletedObjects = new Set(); // Set of "num gen" keys to delete
    this.nextObjNum = 1;
    this.modifiedObjects = new Set(); // Keys of objects explicitly modified/added
  }

  // Decode the source bytes to a latin1 string ONCE and cache it. extractObject
  // and the xref parsers used to call this.decoder.decode(this.original) on every
  // invocation, which is O(filesize) each time — on a big PDF with thousands of
  // objects that turned object loading into O(objects × filesize) and dominated
  // edit-mode entry. this.original is never mutated after construction, so the
  // decoded text is stable for the lifetime of the writer.
  _originalText() {
    if (this._originalStr === undefined) {
      this._originalStr = this.decoder.decode(this.original);
    }
    return this._originalStr;
  }

  _parseHeaderVersion() {
    // Read only the beginning bytes where the header is expected.
    const prefix = this.decoder.decode(this.original.subarray(0, Math.min(this.original.length, 1024)));
    const m = prefix.match(/%PDF-(\d+\.\d+)/);
    return m ? m[1] : null;
  }

  _normalizeVersionToken(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value.toFixed(1);
    }
    let s = String(value).trim();
    if (!s) return null;
    if (s.startsWith('/')) s = s.slice(1);
    const m = s.match(/^(\d+\.\d+)$/);
    return m ? m[1] : null;
  }

  _compareVersions(a, b) {
    const pa = String(a || '').split('.').map(n => parseInt(n, 10));
    const pb = String(b || '').split('.').map(n => parseInt(n, 10));
    const amaj = Number.isFinite(pa[0]) ? pa[0] : 0;
    const amin = Number.isFinite(pa[1]) ? pa[1] : 0;
    const bmaj = Number.isFinite(pb[0]) ? pb[0] : 0;
    const bmin = Number.isFinite(pb[1]) ? pb[1] : 0;
    if (amaj !== bmaj) return amaj - bmaj;
    return amin - bmin;
  }

  _withCanonicalStreamEntries(dict, entries) {
    if (!dict || typeof dict === 'string') return { ...entries };
    const normalized = { ...dict };
    for (const key of Object.keys(entries || {})) {
      const bare = String(key).replace(/^\//, '');
      delete normalized[bare];
      delete normalized[`/${bare}`];
    }
    return { ...normalized, ...entries };
  }

  _resolveOutputVersion() {
    let effective = this.inputPdfVersion || '1.7';
    if (this.rootNum) {
      const catalogKey = `${this.rootNum} 0`;
      const catalog = this.objects.get(catalogKey);
      const catalogVersionRaw = this._dictGet(catalog?.dict, 'Version');
      const catalogVersion = this._normalizeVersionToken(catalogVersionRaw);
      if (catalogVersion && this._compareVersions(catalogVersion, effective) > 0) {
        effective = catalogVersion;
      }
    }
    this.outputPdfVersion = effective;
  }

  /**
   * Find a balanced PDF dictionary starting at the first '<<' in `s`.
   * Returns { dictStr, endIndex } where endIndex is index AFTER the matching '>>'.
   */
  _extractBalancedDict(s, startIdx = 0) {
    const start = s.indexOf('<<', startIdx);
    if (start < 0) return null;

    let i = start;
    let depth = 0;

    // Fixed: loop until length (not length-1) to handle dicts at end of string
    while (i < s.length) {
      const ch = s[i];

      // Skip over PDF literal strings: (...) with \-escapes and balanced nested parens.
      // Crucial for dicts whose values embed JS or arbitrary text containing << / >>.
      if (ch === '(') {
        let pdepth = 1;
        i++;
        while (i < s.length && pdepth > 0) {
          const c = s[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '(') pdepth++;
          else if (c === ')') pdepth--;
          i++;
        }
        continue;
      }

      // Skip line comments: % to end-of-line
      if (ch === '%') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
        continue;
      }

      if (i < s.length - 1) {
        const b = s[i + 1];
        if (ch === '<' && b === '<') { depth++; i += 2; continue; }
        if (ch === '>' && b === '>') {
          depth--;
          i += 2;
          if (depth === 0) break;
          continue;
        }
      }

      i++;
    }

    if (depth !== 0) return null;

    // i is positioned AFTER the final '>>', substring end is exclusive, so this includes the >>
    const endIndex = i;
    const dictStr = s.substring(start, endIndex).trim();

    // Debug: verify dict ends with >>
    if (!dictStr.endsWith('>>')) {
      console.warn('[NativePDFWriter] Dictionary does not end with >>', dictStr.slice(-10));
    }

    return { dictStr, endIndex };
  }

  /**
   * Parse int from dict values that may be stored as '/Key' or 'Key'
   */
  _dictGet(dict, key) {
    return dict?.[key] ?? dict?.[`/${key}`];
  }

  /**
   * Initialize: parse XREF and load all objects
   */
  async init() {
    console.log('[NativePDFWriter] Initializing...');
    this.inputPdfVersion = this._parseHeaderVersion() || '1.7';
    this.outputPdfVersion = this.inputPdfVersion;

    // Find startxref
    const startxrefOffset = this.findStartXRef();
    if (!startxrefOffset) {
      throw new Error('Could not find startxref in PDF');
    }
    this.originalXRefOffset = startxrefOffset;

    console.log('[NativePDFWriter] Found startxref at', startxrefOffset);

    // Parse XREF table/stream
    this._xrefUnreliable = false;
    try {
      await this.parseXRef(startxrefOffset);
    } catch (e) {
      // A broken xref (e.g. startxref pointing into the middle of an object so it
      // is mis-read as an xref stream) must not abort the whole load — fall back
      // to reconstructing the object table by scanning the file below.
      console.warn('[NativePDFWriter] xref parse failed; reconstructing from object scan:', e && e.message ? e.message : e);
      this._xrefUnreliable = true;
    }

    console.log('[NativePDFWriter] Parsed XREF with', this.xrefTable.size, 'entries');
    console.log('[NativePDFWriter] Root:', this.rootNum, 'Info:', this.infoNum);

    // Load all objects from the PDF
    await this.loadAllObjects();

    // When the xref could not be trusted (broken startxref / conflicting tables),
    // reconstruct the object table by scanning the file for every "N G obj" and
    // keeping the LATEST (highest-offset) definition of each — the same way a
    // robust viewer resolves objects. This makes edit mode agree with the canvas
    // viewer on malformed PDFs (e.g. a deleted/orphaned layer must not resurface).
    if (this._xrefUnreliable) {
      await this.reconstructObjectsFromScan();
    }

    console.log('[NativePDFWriter] Loaded', this.objects.size, 'objects');
    this._resolveOutputVersion();
    console.log('[NativePDFWriter] PDF version in/out:', this.inputPdfVersion, '->', this.outputPdfVersion);

    // New object numbers must clear EVERY object that exists — not just what the
    // xref table lists. When the xref is broken and objects were recovered by
    // raw scan, xrefTable can be EMPTY (max=null → nextObjNum=1) while dozens of
    // objects are live: addObject() then wrote a Helvetica font as object 2,
    // clobbering the CATALOG, and qpdf reported "unable to find page tree".
    // Take the max across the xref table, the loaded objects map, and a raw
    // "N 0 obj" scan of the source bytes (objects the loader skipped still
    // occupy their numbers in the output file).
    let maxObjNum = this._maxOf(this.xrefTable.keys()) || 0;
    for (const key of this.objects.keys()) {
      const n = parseInt(String(key).split(' ')[0], 10);
      if (Number.isFinite(n) && n > maxObjNum) maxObjNum = n;
    }
    try {
      const src = this._originalText();
      const re = /(?:^|[^0-9])(\d+)\s+\d+\s+obj\b/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxObjNum) maxObjNum = n;
      }
    } catch (_) { /* raw scan is best-effort */ }
    this.nextObjNum = maxObjNum + 1;

    return this;
  }

  /**
   * Find startxref offset at end of PDF
   */
  findStartXRef() {
    const str = this._originalText();
    const re = /startxref\s+(\d+)/g;
    let m = null;
    let last = null;
    while ((m = re.exec(str)) !== null) {
      last = m;
    }
    return last ? parseInt(last[1], 10) : null;
  }

  /**
   * Parse XREF table or stream (follows /Prev chain in REVERSE to get oldest first)
   */
  async parseXRef(offset, isInitial = true) {
    if (!this._xrefSeenOffsets) this._xrefSeenOffsets = new Set();
    if (this._xrefSeenOffsets.has(offset)) return;
    this._xrefSeenOffsets.add(offset);
    const str = this._originalText();

    // Check if it's a traditional xref table or xref stream
    let xrefKeyword = str.substring(offset, offset + 4);

    // Tolerate a malformed/misaligned startxref offset. Some writers emit a
    // startxref value that is off by a few bytes (e.g. pointing slightly into
    // the preceding stream) — other viewers reconstruct the table, so match
    // them instead of bailing to legacy editing. If the offset is not exactly a
    // traditional table or an "N N obj" xref-stream header, look for a nearby
    // "xref" keyword and realign to it.
    if (xrefKeyword !== 'xref' && !/^\d+\s+\d+\s+obj/.test(str.substring(offset, offset + 32))) {
      const probe = str.substring(Math.max(0, offset - 4), offset + 128);
      const rel = probe.search(/xref[\s\r\n]+\d/);
      if (rel >= 0) {
        const corrected = Math.max(0, offset - 4) + rel;
        console.warn('[NativePDFWriter] startxref offset', offset, 'misaligned; realigned to xref at', corrected);
        offset = corrected;
        xrefKeyword = str.substring(offset, offset + 4);
      } else {
        // Local window missed (offset is far off). Recover by scanning the whole
        // file for traditional `xref` tables and using the LAST one (the most
        // recent cross-reference section). Without this, a startxref pointing
        // into the middle of an object (mid-stream/object garbage) would be
        // mis-read as an xref stream and throw — breaking edit mode on otherwise
        // renderable PDFs whose startxref value is wrong.
        const tableRe = /(^|[^t])\bxref[\s\r\n]+\d+\s+\d+/g;
        let tm, lastXref = -1;
        while ((tm = tableRe.exec(str))) {
          // position of the "xref" keyword itself
          lastXref = tm.index + tm[0].indexOf('xref');
        }
        if (lastXref >= 0 && lastXref !== offset) {
          console.warn('[NativePDFWriter] startxref offset', offset, 'invalid; recovered last xref table at', lastXref);
          offset = lastXref;
          xrefKeyword = str.substring(offset, offset + 4);
          // The startxref was badly wrong and there may be conflicting xref
          // tables — don't trust the table alone; trigger object-scan recovery.
          this._xrefUnreliable = true;
        } else {
          this._xrefUnreliable = true;
        }
      }
    }

    // Parse trailer first to check for /Prev
    let localTrailer = null;
    const trailerMatch = str.substring(offset).match(/trailer\s*<<([^>]|>[^>])*>>/);
    if (trailerMatch) {
      localTrailer = trailerMatch[0];
    }

    // Check for /Prev BEFORE parsing current xref
    if (localTrailer) {
      const prevMatch = localTrailer.match(/\/Prev\s+(\d+)/);
      if (prevMatch) {
        const prevOffset = parseInt(prevMatch[1]);
        console.log('[NativePDFWriter] Found /Prev, parsing previous xref at', prevOffset, 'FIRST');
        // Parse OLDER xref first (recursively)
        await this.parseXRef(prevOffset, false);
      }
    }

    // NOW parse current xref (will overwrite older entries)
    if (xrefKeyword === 'xref') {
      // Traditional xref table
      this.parseXRefTable(offset);
    } else {
      // Xref stream (PDF 1.5+)
      await this.parseXRefStream(offset);
    }

    // Store trailer from LATEST xref only
    if (isInitial) {
      if (localTrailer) {
        this.trailer = localTrailer;
      }

      // Extract Root and Info from final trailer
      const rootMatch = (this.trailer || '').match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
      if (rootMatch) {
        this.rootNum = parseInt(rootMatch[1]);
      }

      const infoMatch = (this.trailer || '').match(/\/Info\s+(\d+)\s+(\d+)\s+R/);
      if (infoMatch) {
        this.infoNum = parseInt(infoMatch[1]);
      }

      const idMatch = (this.trailer || '').match(/\/ID\s*\[\s*([^\s\]]+)\s+([^\s\]]+)\s*\]/);
      if (idMatch) {
        this.fileID = [idMatch[1], idMatch[2]];
      }

      console.log('[NativePDFWriter] Finished parsing all xref sections');
    }
  }

  /**
   * Parse traditional xref table using raw bytes to avoid string-split encoding issues.
   */
  parseXRefTable(offset) {
    const bytes = this.original;
    const len = bytes.length;
    let pos = offset;

    // Read one line of ASCII text from pos, advance pos past the line ending.
    const readLine = () => {
      let start = pos;
      while (pos < len && bytes[pos] !== 0x0D && bytes[pos] !== 0x0A) pos++;
      // Decode ASCII line directly from bytes (safe for xref ASCII content)
      let line = '';
      for (let k = start; k < pos; k++) line += String.fromCharCode(bytes[k]);
      if (pos < len && bytes[pos] === 0x0D) pos++; // \r
      if (pos < len && bytes[pos] === 0x0A) pos++; // \n
      return line;
    };

    // Skip "xref" line
    readLine();
    let entriesAdded = 0;

    while (pos < len) {
      const line = readLine().trim();
      if (!line || line === 'trailer' || line.startsWith('trailer')) break;

      // Subsection header: "startObj count"
      const headerMatch = line.match(/^(\d+)\s+(\d+)$/);
      if (headerMatch) {
        const startObj = parseInt(headerMatch[1]);
        const count = parseInt(headerMatch[2]);
        console.log('[NativePDFWriter] XRef subsection: start =', startObj, 'count =', count);

        for (let j = 0; j < count; j++) {
          const entryLine = readLine();
          if (!entryLine || entryLine.length < 18) {
            console.warn('[NativePDFWriter] Invalid XRef entry line:', entryLine);
            continue;
          }
          const entryOffset = parseInt(entryLine.substring(0, 10));
          const gen = parseInt(entryLine.substring(11, 16));
          const type = entryLine.charAt(17); // 'n' or 'f'
          const objNum = startObj + j;
          if (type === 'n') {
            this.xrefTable.set(objNum, {offset: entryOffset, gen, type: 'normal'});
            entriesAdded++;
          } else if (type === 'f') {
            this.xrefTable.set(objNum, {offset: entryOffset, gen, type: 'free'});
          }
        }
      }
    }

    console.log('[NativePDFWriter] parseXRefTable: Added', entriesAdded, 'normal entries,', this.xrefTable.size, 'total');
  }

  /**
   * Parse xref stream (PDF 1.5+)
   */
  async parseXRefStream(offset) {
    // Find object at offset
    const str = this._originalText();
    const objMatch = str.substring(offset).match(/^(\d+)\s+(\d+)\s+obj/);
    if (!objMatch) {
      throw new Error('Invalid xref stream at offset ' + offset);
    }

    const objNum = parseInt(objMatch[1]);
    const gen = parseInt(objMatch[2]);

    // Extract and parse the xref stream object
    const obj = await this.extractObject(offset);
    if (!obj || !obj.stream) {
      throw new Error('Xref stream object has no stream');
    }

    // Parse xref stream dictionary for /W, /Index, /Size directly from the
    // dict string. parseDict() keys carry the leading slash and its values
    // are raw strings ("[1 3 1]"), so dict.W / dict.Size / dict.Index were
    // always undefined here — xref-stream PDFs ended up with an empty table.
    const dictStr = obj.dictStr || '';
    const readNums = (name, fallback) => {
      const arrMatch = new RegExp('\\/' + name + '\\s*\\[([^\\]]*)\\]').exec(dictStr);
      if (arrMatch) {
        const nums = arrMatch[1].match(/-?\d+/g);
        if (nums && nums.length) return nums.map(Number);
      }
      const numMatch = new RegExp('\\/' + name + '\\s+(-?\\d+)').exec(dictStr);
      if (numMatch) return [parseInt(numMatch[1], 10)];
      return fallback;
    };
    const W = readNums('W', [1, 2, 1]);
    const Size = readNums('Size', [0])[0];
    const Index = readNums('Index', [0, Size]);

    // Xref streams keep /Prev in their own dict (no "trailer" keyword), so
    // the classic-trailer /Prev handling in parseXRef never sees it. Parse
    // the older section FIRST so newer entries overwrite older ones.
    const Prev = readNums('Prev', null);
    if (Prev && Number.isFinite(Prev[0]) && Prev[0] >= 0) {
      await this.parseXRef(Prev[0], false);
    }

    // Decode stream
    const decodedStream = await this.decodeStream(obj);
    if (!decodedStream) {
      throw new Error('Could not decode xref stream');
    }

    // Parse entries
    let byteIndex = 0;
    for (let i = 0; i < Index.length; i += 2) {
      const startObj = Index[i];
      const count = Index[i + 1];

      for (let j = 0; j < count; j++) {
        const objNum = startObj + j;
        const entry = this.readXRefStreamEntry(decodedStream, byteIndex, W);
        byteIndex += W[0] + W[1] + W[2];

        if (entry.type === 0) {
          // Free object
          this.xrefTable.set(objNum, {offset: entry.field2, gen: entry.field3, type: 'free'});
        } else if (entry.type === 1) {
          // Normal object
          this.xrefTable.set(objNum, {offset: entry.field2, gen: entry.field3, type: 'normal'});
        } else if (entry.type === 2) {
          // Compressed object in ObjStm
          this.xrefTable.set(objNum, {
            type: 'compressed',
            stmNum: entry.field2,
            index: entry.field3,
            gen: 0
          });
        }
      }
    }

    // Store trailer from xref stream dict
    this.trailer = obj.dictStr || '';
  }

  /**
   * Read single xref stream entry
   */
  readXRefStreamEntry(stream, offset, W) {
    const readField = (bytes, width) => {
      if (width === 0) return 0;
      let value = 0;
      for (let i = 0; i < width; i++) {
        value = (value << 8) | bytes[offset++];
      }
      return value;
    };

    let idx = offset;
    const type = W[0] > 0 ? this.readBytes(stream, idx, W[0]) : 1;
    idx += W[0];
    const field2 = this.readBytes(stream, idx, W[1]);
    idx += W[1];
    const field3 = this.readBytes(stream, idx, W[2]);

    return {type, field2, field3};
  }

  readBytes(stream, offset, width) {
    let value = 0;
    for (let i = 0; i < width; i++) {
      value = (value << 8) | (stream[offset + i] || 0);
    }
    return value;
  }

  /**
   * Encode/compress stream with zlib deflate
   */
  encodeStream(bytes) {
    if (!bytes) bytes = new Uint8Array(0);

    // Valid empty zlib stream (starts with 0x78)
    const EMPTY_ZLIB = new Uint8Array([0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);

    if (bytes.length === 0) return EMPTY_ZLIB;

    if (typeof fflate === 'undefined') {
      throw new Error('[NativePDFWriter] fflate not available');
    }

    // PDF FlateDecode requires zlib-wrapped compression (not raw DEFLATE)
    // Use zlibSync for proper zlib wrapper, or deflateSync with level option
    let out;
    if (fflate.zlibSync) {
      // Preferred: use zlibSync which adds proper zlib wrapper
      out = fflate.zlibSync(bytes, {level: 6});
    } else if (fflate.deflateSync) {
      // Fallback: deflateSync with level option also adds zlib wrapper
      out = fflate.deflateSync(bytes, {level: 6});
    } else {
      throw new Error('[NativePDFWriter] fflate compression functions not available');
    }

    // Verify zlib header
    if (out[0] !== 0x78) {
      console.error('[NativePDFWriter] Compression failed - not zlib-wrapped. First bytes:',
                    Array.from(out.slice(0, 4)).map(b => '0x' + b.toString(16)).join(' '));
      throw new Error('Compression produced invalid zlib stream');
    }

    return out;
  }

  /**
   * Load all objects from PDF (gets LATEST version from update chain)
   */
  async loadAllObjects() {
    const objStmCache = new Map(); // Cache decompressed ObjStm objects

    // Build a map of all object locations, keeping only the LATEST one
    const latestEntries = new Map(); // objNum -> entry (latest version)

    for (const [objNum, entry] of this.xrefTable.entries()) {
      if (entry.type === 'free') continue;

      // Always use the latest entry (xrefTable already has latest due to /Prev following)
      latestEntries.set(objNum, entry);
    }

    console.log('[NativePDFWriter] Loading', latestEntries.size, 'objects...');

    for (const [objNum, entry] of latestEntries.entries()) {
      const key = `${objNum} ${entry.gen || 0}`;

      if (entry.type === 'compressed') {
        // Object is in ObjStm - extract from compressed stream
        if (!objStmCache.has(entry.stmNum)) {
          const stmEntry = latestEntries.get(entry.stmNum) || this.xrefTable.get(entry.stmNum);
          if (stmEntry && stmEntry.type === 'normal') {
            const stmObj = await this.extractObject(stmEntry.offset);
            if (stmObj && stmObj.stream) {
              const decoded = await this.decodeStream(stmObj);
              objStmCache.set(entry.stmNum, {obj: stmObj, decoded});
            }
          }
        }

        const cached = objStmCache.get(entry.stmNum);
        if (cached) {
          const extracted = this.extractFromObjStm(cached.decoded, entry.index, cached.obj);
          if (extracted) {
            this.objects.set(key, {
              num: objNum,
              gen: entry.gen || 0,
              dict: extracted.dict,
              stream: extracted.stream || null,
              raw: extracted.raw,
              dictStr: extracted.dictStr || null
            });
          }
        }
      } else if (entry.type === 'normal') {
        // Normal object - extract directly
        const obj = await this.extractObject(entry.offset);
        if (obj) {
          this.objects.set(key, {
            num: objNum,
            gen: entry.gen || 0,
            dict: obj.dict,
            stream: obj.stream,
            raw: obj.raw,
            dictStr: obj.dictStr
          });
        }
      }
    }

    console.log('[NativePDFWriter] Loaded', this.objects.size, 'objects');
  }

  /**
   * Reconstruct the object table by scanning the whole file for "N G obj"
   * definitions, keeping the LATEST (highest file offset) of each object number.
   * Used only when the xref is untrusted (broken startxref / conflicting tables)
   * so edit mode resolves the same live objects a robust viewer would — a
   * deleted/orphaned earlier definition must not win over a later one. Objects
   * inside compressed object streams (ObjStm) aren't visible to this scan and are
   * left as already loaded from the xref.
   */
  async reconstructObjectsFromScan() {
    const str = this._originalText();
    const re = /(\d{1,9})\s+(\d{1,5})\s+obj\b/g;
    const directDefs = [];
    let m;
    while ((m = re.exec(str))) {
      const prev = m.index > 0 ? str.charCodeAt(m.index - 1) : 10;
      if (prev >= 48 && prev <= 57) continue; // part of a longer number — skip
      const num = parseInt(m[1], 10);
      const gen = parseInt(m[2], 10);
      if (!Number.isFinite(num) || num <= 0) continue;
      directDefs.push({ num, gen, offset: m.index });
    }

    // Build a flat list of definitions, each tagged with a "recency" (the file
    // offset of its defining bytes). Both directly-written objects AND objects
    // packed inside a compressed object stream (ObjStm — invisible to the regex
    // above) are included; an ObjStm-packed object inherits its container's
    // offset as its recency. Modern PDFs (xref streams) keep most objects —
    // often the Catalog/Pages themselves — inside ObjStm, so recovering them is
    // essential for a broken xref-stream file (not just classic-xref ones).
    const directCache = new Map();  // offset -> extracted object
    const objStmCache = new Map();  // offset -> { obj, decoded }
    const defs = [];
    for (const d of directDefs) {
      defs.push({ num: d.num, gen: d.gen, recency: d.offset, kind: 'direct', offset: d.offset });
      let obj;
      try { obj = await this.extractObject(d.offset); } catch (_) { continue; }
      if (!obj) continue;
      directCache.set(d.offset, obj);
      if (obj.dictStr && /\/Type\s*\/ObjStm/.test(obj.dictStr)) {
        let decoded;
        try { decoded = await this.decodeStream(obj); } catch (_) { continue; }
        if (!decoded) continue;
        objStmCache.set(d.offset, { obj, decoded });
        for (const e of this._objStmEntries(decoded, obj)) {
          defs.push({ num: e.objNum, gen: 0, recency: d.offset, kind: 'objstm', stmOffset: d.offset, index: e.index });
        }
      }
    }

    // Materialize earliest-first so a later (higher-offset) definition of the
    // same object number overwrites an earlier/deleted one — matching how a
    // robust reader follows the incremental-update chain.
    defs.sort((a, b) => a.recency - b.recency);
    let count = 0;
    for (const def of defs) {
      try {
        if (def.kind === 'direct') {
          const obj = directCache.get(def.offset) || await this.extractObject(def.offset);
          if (obj && (obj.dict || obj.stream || obj.raw != null || obj.dictStr)) {
            this.objects.set(`${def.num} ${def.gen}`, {
              num: def.num, gen: def.gen, dict: obj.dict, stream: obj.stream, raw: obj.raw, dictStr: obj.dictStr
            });
            count++;
          }
        } else {
          const cached = objStmCache.get(def.stmOffset);
          if (!cached) continue;
          const ex = this.extractFromObjStm(cached.decoded, def.index, cached.obj);
          if (ex) {
            this.objects.set(`${def.num} 0`, {
              num: def.num, gen: 0, dict: ex.dict, stream: ex.stream || null, raw: ex.raw, dictStr: ex.dictStr || null
            });
            count++;
          }
        }
      } catch (_) { /* skip an unreadable definition */ }
    }
    console.log('[NativePDFWriter] reconstructed', count, 'objects from file scan (incl. ObjStm)');
    this._ensureValidRoot();
  }

  // Read an ObjStm's index header (the "N pairs of <objNum offset>" before
  // /First) into [{ objNum, index }]. Mirrors extractFromObjStm's header parse.
  _objStmEntries(decodedStream, stmObj) {
    const dict = stmObj.dictStr || stmObj.dict || '';
    const NMatch = dict.match(/\/N\s+(\d+)/);
    const FirstMatch = dict.match(/\/First\s+(\d+)/);
    if (!NMatch || !FirstMatch) return [];
    const N = parseInt(NMatch[1], 10);
    const First = parseInt(FirstMatch[1], 10);
    if (!Number.isFinite(N) || N <= 0 || !Number.isFinite(First)) return [];
    const headerPart = this.decoder.decode(decodedStream).substring(0, First).trim();
    const nums = headerPart.split(/\s+/).map((n) => parseInt(n, 10));
    const out = [];
    for (let i = 0; i < N; i++) {
      const objNum = nums[i * 2];
      if (Number.isFinite(objNum) && objNum > 0) out.push({ objNum, index: i });
    }
    return out;
  }

  // After reconstruction the trailer's /Root may point at a stale/non-catalog
  // object; locate the actual /Type /Catalog if so.
  _ensureValidRoot() {
    const isCatalog = (o) => o && typeof o.dictStr === 'string' && /\/Type\s*\/Catalog/.test(o.dictStr);
    if (this.rootNum != null) {
      for (const [, o] of this.objects.entries()) {
        if (o && o.num === this.rootNum && isCatalog(o)) return; // current Root is fine
      }
    }
    for (const [, o] of this.objects.entries()) {
      if (isCatalog(o)) {
        if (o.num !== this.rootNum) console.warn('[NativePDFWriter] re-resolved Root from', this.rootNum, 'to', o.num);
        this.rootNum = o.num;
        return;
      }
    }
  }

  /**
   * Extract object from ObjStm
   */
  extractFromObjStm(decodedStream, index, stmObj) {
    // ObjStm format: N pairs of (objNum offset) followed by N objects
    const str = this.decoder.decode(decodedStream);

    // Parse /N and /First from ObjStm dict
    const dict = stmObj.dictStr || stmObj.dict || '';
    const NMatch = dict.match(/\/N\s+(\d+)/);
    const FirstMatch = dict.match(/\/First\s+(\d+)/);

    if (!NMatch || !FirstMatch) {
      console.warn('[NativePDFWriter] ObjStm missing /N or /First');
      return null;
    }

    const N = parseInt(NMatch[1]);
    const First = parseInt(FirstMatch[1]);

    // Parse object number/offset pairs
    const pairs = [];
    const headerPart = str.substring(0, First).trim();
    const nums = headerPart.split(/\s+/).map(n => parseInt(n));

    for (let i = 0; i < N * 2; i += 2) {
      pairs.push({objNum: nums[i], offset: nums[i + 1]});
    }

    // Extract object at index
    if (index >= pairs.length) {
      console.warn('[NativePDFWriter] Invalid index in ObjStm');
      return null;
    }

    const startOffset = First + pairs[index].offset;
    const endOffset = index + 1 < pairs.length ?
      First + pairs[index + 1].offset :
      str.length;

    const objectBytes = decodedStream.slice(startOffset, endOffset);
    const objectStr = this.decoder.decode(objectBytes).trim();

    // Handle stream objects embedded in ObjStm (e.g. ToUnicode CMap streams).
    const streamMatch = objectStr.match(/(^|\r?\n)stream\r?\n/);
    if (streamMatch) {
      const dictInfo = this._extractBalancedDict(objectStr, 0);
      if (!dictInfo) {
        return { dict: null, dictStr: null, stream: null, raw: objectStr };
      }

      const dictStr = dictInfo.dictStr;
      const dict = this.parseDict(dictStr);

      const streamMarkerIndex = objectStr.indexOf('stream', dictInfo.endIndex);
      const streamLineEnd = objectStr.indexOf('\n', streamMarkerIndex);
      const streamStart = streamLineEnd >= 0 ? streamLineEnd + 1 : streamMarkerIndex + 6;
      const endstreamIndex = objectStr.indexOf('endstream', streamStart);
      const streamText = endstreamIndex > streamStart
        ? objectStr.substring(streamStart, endstreamIndex)
        : '';

      return {
        dict,
        dictStr,
        stream: this.encoder.encode(streamText),
        raw: objectStr
      };
    }

    return {
      dict: objectStr.startsWith('<<') ? this.parseDict(objectStr) : null,
      dictStr: objectStr.startsWith('<<') ? (this._extractBalancedDict(objectStr, 0)?.dictStr || null) : null,
      stream: null,
      raw: objectStr
    };
  }

  /**
   * Extract object at byte offset
   */
  async extractObject(offset) {
    const str = this._originalText();
    let substring = str.substring(offset);

    // Match: "num gen obj"
    let objMatch = substring.match(/^(\d+)\s+(\d+)\s+obj\b/);
    if (!objMatch) {
      // Real-world xref offsets are frequently off by a byte or two — many
      // generators point at the EOL preceding the object. Acrobat tolerates
      // this; so do we: first skip leading whitespace, then search a small
      // window around the recorded offset.
      const wsMatch = substring.match(/^\s+/);
      if (wsMatch) {
        const adjusted = offset + wsMatch[0].length;
        const candidate = str.substring(adjusted);
        const m = candidate.match(/^(\d+)\s+(\d+)\s+obj\b/);
        if (m) {
          offset = adjusted;
          substring = candidate;
          objMatch = m;
        }
      }
    }
    if (!objMatch) {
      const windowStart = Math.max(0, offset - 24);
      const windowText = str.substring(windowStart, offset + 64);
      const m = /(\d+)\s+(\d+)\s+obj\b/.exec(windowText);
      if (m) {
        offset = windowStart + m.index;
        substring = str.substring(offset);
        objMatch = substring.match(/^(\d+)\s+(\d+)\s+obj\b/);
      }
    }
    if (!objMatch) return null;

    const num = parseInt(objMatch[1]);
    const gen = parseInt(objMatch[2]);
    const objStart = objMatch[0].length;

    // Find endobj
    const endobjIndex = substring.indexOf('endobj');
    if (endobjIndex < 0) return null;

    const objContent = substring.substring(objStart, endobjIndex);

    // Does this object contain a stream?
    // Support both:
    //   >>\nstream\n
    //   >> stream\n
    // A comment between the object header and the dict can itself end with the
    // word "stream" ("19 0 obj % Page 1 Content stream\r\n<<...") — searching
    // the whole object text first matched THAT, dict extraction then failed and
    // the object silently didn't load. Locate the balanced dict FIRST
    // (_extractBalancedDict skips comments), then look for the stream keyword
    // after it.
    const streamHeaderRe = /\bstream\b\s*\r?\n/;
    const dictFirst = this._extractBalancedDict(objContent, 0);
    let streamHeaderMatch = null;
    let streamPos = -1;
    if (dictFirst) {
      const m = streamHeaderRe.exec(objContent.substring(dictFirst.endIndex));
      if (m) { streamHeaderMatch = m; streamPos = dictFirst.endIndex + m.index; }
    } else {
      streamHeaderMatch = streamHeaderRe.exec(objContent);
      if (streamHeaderMatch) streamPos = streamHeaderMatch.index;
    }
    if (streamHeaderMatch) {
      // Extract BALANCED dict before "stream"
      const dictInfo = dictFirst || this._extractBalancedDict(objContent.substring(0, streamPos), 0);
      if (!dictInfo) return null;

      const dictStr = dictInfo.dictStr;
      const dict = this.parseDict(dictStr);

      // Locate the actual stream bytes start (after "stream" line break)
      const streamStart = offset + objStart + streamPos + streamHeaderMatch[0].length;
      const afterHeaderRel = streamPos + streamHeaderMatch[0].length;
      const endstreamRel = objContent.indexOf('endstream', afterHeaderRel);

      let streamEnd = null;

      // An INLINE numeric /Length is byte-exact per spec — trust it when it fits
      // before the endstream marker. The marker-with-EOL-strip heuristic below
      // truncates by one byte whenever the compressed data's LAST byte happens
      // to be 0x0D and a lone "\n" separates it from "endstream": the stripper
      // removed both, fflate then failed with "unexpected EOF", and whole pages
      // reported "no editable text". (Indirect "/Length 12 0 R" stays on the
      // marker path — parseInt would misread it as 12.)
      const lengthRawInline = this._dictGet(dict, 'Length');
      const inlineLength = (typeof lengthRawInline === 'string' && /^\d+$/.test(lengthRawInline.trim()))
        ? parseInt(lengthRawInline, 10)
        : (typeof lengthRawInline === 'number' ? lengthRawInline : NaN);
      const markerAbs = endstreamRel >= 0 ? offset + objStart + endstreamRel : -1;
      if (Number.isFinite(inlineLength) && inlineLength > 0 &&
          (markerAbs < 0 || streamStart + inlineLength <= markerAbs)) {
        streamEnd = streamStart + inlineLength;
      } else if (markerAbs >= 0) {
        streamEnd = markerAbs;

        // EOL immediately before 'endstream' is not part of stream bytes.
        if (streamEnd > streamStart && this.original[streamEnd - 1] === 0x0A) {
          streamEnd -= 1;
          if (streamEnd > streamStart && this.original[streamEnd - 1] === 0x0D) {
            streamEnd -= 1;
          }
        } else if (streamEnd > streamStart && this.original[streamEnd - 1] === 0x0D) {
          streamEnd -= 1;
        }
      } else {
        streamEnd = streamStart + (Number.isFinite(inlineLength) && inlineLength > 0 ? inlineLength : 0);
      }

      const streamBytes = this.original.slice(streamStart, Math.max(streamStart, streamEnd));

      return { num, gen, dict, dictStr, stream: streamBytes, raw: objContent.trim() };
    }

    // Non-stream object: extract FULL balanced dict (not regex!)
    const dictInfo = this._extractBalancedDict(objContent, 0);
    const dictStr = dictInfo ? dictInfo.dictStr : null;

    return {
      num,
      gen,
      dict: dictStr ? this.parseDict(dictStr) : null,
      dictStr,
      stream: null,
      raw: objContent.trim()
    };
  }

  /**
   * Parse dictionary string into object
   */
  parseDict(dictStr) {
    const result = {};

    // Extract key-value pairs
    const content = dictStr.replace(/^<<\s*/, '').replace(/\s*>>$/, '');
    // PDF names may contain punctuation such as underscores, periods, pluses,
    // and hyphens. Restricting names to /[A-Za-z0-9]+ truncates resource names
    // like /T1_0 to /T1, which makes form XObject font dictionaries unusable.
    const tokens = content.match(/\/[^\s<>\[\]\(\)\/]+|<<[\s\S]*?>>|\[[\s\S]*?\]|\d+\s+\d+\s+R|[^\s<>\[\]\/]+/g) || [];

    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].startsWith('/')) {
        const key = tokens[i];
        const value = tokens[i + 1];
        result[key] = value;
        i++;
      }
    }

    return result;
  }

  /**
   * Decode stream (handle filters)
   */
  // ASCII85Decode (ISO 32000 §7.4.3). Whitespace is ignored, 'z' is a 4-zero
  // group, '~>' terminates. Returns null on malformed input so the caller can
  // fall back to the raw bytes.
  _ascii85Decode(bytes) {
    try {
      const out = [];
      let tuple = 0, count = 0;
      for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i];
        if (c === 0x7E) break;                                 // '~' begins EOD
        if (c === 0x20 || c === 0x0A || c === 0x0D || c === 0x09 || c === 0x0C || c === 0x00) continue;
        if (c === 0x7A) {                                      // 'z' = 4 zero bytes
          if (count !== 0) return null;
          out.push(0, 0, 0, 0);
          continue;
        }
        if (c < 0x21 || c > 0x75) return null;
        tuple = tuple * 85 + (c - 0x21);
        count++;
        if (count === 5) {
          out.push((tuple >>> 24) & 0xFF, (tuple >>> 16) & 0xFF, (tuple >>> 8) & 0xFF, tuple & 0xFF);
          tuple = 0; count = 0;
        }
      }
      if (count > 0) {                                          // partial final group
        if (count === 1) return null;
        for (let p = count; p < 5; p++) tuple = tuple * 85 + 84; // pad with 'u'
        const full = [(tuple >>> 24) & 0xFF, (tuple >>> 16) & 0xFF, (tuple >>> 8) & 0xFF, tuple & 0xFF];
        for (let k = 0; k < count - 1; k++) out.push(full[k]);
      }
      return new Uint8Array(out);
    } catch (_) { return null; }
  }

  // ASCIIHexDecode (ISO 32000 §7.4.2). '>' terminates; odd final digit is
  // padded with 0.
  _asciiHexDecode(bytes) {
    try {
      const out = [];
      let hi = -1;
      for (let i = 0; i < bytes.length; i++) {
        const c = bytes[i];
        if (c === 0x3E) break;                                  // '>'
        let v = -1;
        if (c >= 0x30 && c <= 0x39) v = c - 0x30;
        else if (c >= 0x41 && c <= 0x46) v = c - 0x41 + 10;
        else if (c >= 0x61 && c <= 0x66) v = c - 0x61 + 10;
        else if (c === 0x20 || c === 0x0A || c === 0x0D || c === 0x09 || c === 0x0C || c === 0x00) continue;
        else return null;
        if (hi < 0) hi = v;
        else { out.push((hi << 4) | v); hi = -1; }
      }
      if (hi >= 0) out.push(hi << 4);
      return new Uint8Array(out);
    } catch (_) { return null; }
  }

  async decodeStream(obj) {
    if (!obj.stream) return null;

    const filter = obj.dict?.['/Filter'] || obj.dict?.Filter;
    const filterText = (() => {
      if (!filter) return '';
      if (Array.isArray(filter)) return filter.map(v => String(v || '')).join(' ');
      return String(filter);
    })();
    const hasFlateFilter = /\/?FlateDecode\b/.test(filterText);

    // ASCII pre-filters run BEFORE Flate in a chain like
    // [/ASCII85Decode /FlateDecode]. Without this the zlib inflate was fed
    // ASCII85 text ("Gau0..."), failed, and the converter saw garbage — whole
    // documents reported "no editable text" although the viewer rendered fine.
    let stream = obj.stream;
    if (/\/?(ASCII85Decode|A85)\b/.test(filterText)) {
      const a85 = this._ascii85Decode(stream);
      if (a85) stream = a85;
      else console.warn('[NativePDFWriter] ASCII85 decode failed for object', obj.num);
    } else if (/\/?(ASCIIHexDecode|AHx)\b/.test(filterText)) {
      const ahx = this._asciiHexDecode(stream);
      if (ahx) stream = ahx;
      else console.warn('[NativePDFWriter] ASCIIHex decode failed for object', obj.num);
    }
    if (stream !== obj.stream && !hasFlateFilter) {
      return this._applyPredictor(stream, obj);
    }
    obj = stream === obj.stream ? obj : Object.assign(Object.create(Object.getPrototypeOf(obj)), obj, { stream });

    if (hasFlateFilter) {
      // Decompress with flate (zlib-wrapped)
      if (typeof fflate !== 'undefined') {
        // PDF FlateDecode data is zlib-wrapped, which unzlibSync handles.
        // inflateSync expects RAW deflate — fed zlib data it misreads the
        // 2-byte header and on large streams can return garbage WITHOUT
        // throwing, so it must only ever be the fallback for the rare
        // raw-deflate stream.
        let inflated = null;
        if (fflate.unzlibSync) {
          try { inflated = fflate.unzlibSync(obj.stream); } catch (e) { /* try raw deflate */ }
        }
        if (!inflated && fflate.inflateSync) {
          try { inflated = fflate.inflateSync(obj.stream); } catch (e) { /* fall through */ }
        }
        if (!inflated) {
          console.warn('[NativePDFWriter] Flate decode failed for object', obj.num);
          console.warn('[NativePDFWriter] Stream first bytes:', obj.stream ? Array.from(obj.stream.slice(0, 4)).map(b => '0x' + b.toString(16)).join(' ') : 'null');
          return obj.stream;
        }
        return this._applyPredictor(inflated, obj);
      }
    }

    // No filter or unsupported filter: return raw bytes.
    return obj.stream;
  }

  /**
   * Reverse PNG predictors declared in /DecodeParms. Without this, xref
   * streams (which almost always use Predictor 12) decode to garbage entry
   * offsets and no object in the file can be loaded.
   */
  _applyPredictor(bytes, obj) {
    const dictStr = typeof obj.dictStr === 'string' ? obj.dictStr : '';
    const predictorMatch = /\/Predictor\s+(\d+)/.exec(dictStr);
    if (!predictorMatch) return bytes;
    const predictor = parseInt(predictorMatch[1], 10);
    if (!(predictor >= 10)) return bytes; // only PNG predictors handled
    const columns = parseInt((/\/Columns\s+(\d+)/.exec(dictStr) || [])[1], 10) || 1;
    const colors = parseInt((/\/Colors\s+(\d+)/.exec(dictStr) || [])[1], 10) || 1;
    const bpc = parseInt((/\/BitsPerComponent\s+(\d+)/.exec(dictStr) || [])[1], 10) || 8;
    const bpp = Math.max(1, Math.ceil(colors * bpc / 8));
    const rowLen = Math.ceil(columns * colors * bpc / 8);
    const stride = rowLen + 1;
    const rows = Math.floor(bytes.length / stride);
    if (rows <= 0) return bytes;
    const out = new Uint8Array(rows * rowLen);
    let prev = new Uint8Array(rowLen);
    for (let r = 0; r < rows; r++) {
      const filterType = bytes[r * stride];
      const src = bytes.subarray(r * stride + 1, r * stride + 1 + rowLen);
      const dst = out.subarray(r * rowLen, (r + 1) * rowLen);
      switch (filterType) {
        case 0:
          dst.set(src);
          break;
        case 1:
          for (let i = 0; i < rowLen; i++) {
            dst[i] = (src[i] + (i >= bpp ? dst[i - bpp] : 0)) & 255;
          }
          break;
        case 2:
          for (let i = 0; i < rowLen; i++) {
            dst[i] = (src[i] + prev[i]) & 255;
          }
          break;
        case 3:
          for (let i = 0; i < rowLen; i++) {
            const left = i >= bpp ? dst[i - bpp] : 0;
            dst[i] = (src[i] + ((left + prev[i]) >> 1)) & 255;
          }
          break;
        case 4:
          for (let i = 0; i < rowLen; i++) {
            const a = i >= bpp ? dst[i - bpp] : 0;
            const b = prev[i];
            const c = i >= bpp ? prev[i - bpp] : 0;
            const p = a + b - c;
            const pa = Math.abs(p - a);
            const pb = Math.abs(p - b);
            const pc = Math.abs(p - c);
            dst[i] = (src[i] + (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c))) & 255;
          }
          break;
        default:
          dst.set(src);
      }
      prev = dst;
    }
    return out;
  }

  /**
   * Modify an existing object (replaces it in the objects map directly)
   */
  modifyObject(objNum, gen, newDict, newStream = null) {
    const key = `${objNum} ${gen}`;

    // Get the existing object to preserve raw/dictStr if needed
    const existing = this.objects.get(key);

    // Directly update the object in the objects map (no separate modifications map)
    this.objects.set(key, {
      num: objNum,
      gen,
      dict: newDict,
      stream: newStream,
      // Don't preserve raw/dictStr since we're modifying
      raw: null,
      dictStr: null
    });
    this.modifiedObjects.add(key);

    console.log('[NativePDFWriter] Modified object', objNum, gen);
  }

  /**
   * Add a new object (directly to objects map)
   */
  addObject(dict, stream = null) {
    const objNum = this.nextObjNum++;
    const gen = 0;
    const key = `${objNum} ${gen}`;

    // Add directly to objects map
    this.objects.set(key, {
      num: objNum,
      gen,
      dict,
      stream,
      raw: null,
      dictStr: null
    });
    this.modifiedObjects.add(key);

    console.log('[NativePDFWriter] Added new object', objNum, gen);
    return {objNum, gen};
  }

  _shouldPreserveObjectStreams() {
    if (!Number.isFinite(this.originalXRefOffset) || this.originalXRefOffset < 0) {
      return false;
    }
    for (const entry of this.xrefTable.values()) {
      if (entry && entry.type === 'compressed') {
        return true;
      }
    }
    try {
      return /\/ObjStm\b/.test(this._originalText());
    } catch (_) {
      return false;
    }
  }

  _writeObjectBody(chunks, obj) {
    const objKey = `${obj.num} ${obj.gen || 0}`;

    if (obj.stream) {
      if (!this.modifiedObjects.has(objKey) && typeof obj.dictStr === 'string' && obj.stream instanceof Uint8Array) {
        chunks.push(this.encoder.encode(obj.dictStr));
        chunks.push(this.encoder.encode('\nstream\n'));
        chunks.push(obj.stream);
        chunks.push(this.encoder.encode('\nendstream\n'));
        return;
      }

      const rawStream = obj.stream instanceof Uint8Array ? obj.stream : this.encoder.encode(obj.stream);
      let dict = obj.dict || {};
      const existingFilter = dict?.['/Filter'] || dict?.Filter;
      const isAlreadyFlate =
        existingFilter === '/FlateDecode' ||
        existingFilter === 'FlateDecode';
      const hasNoFilter = !existingFilter;
      let streamToWrite;

      if (isAlreadyFlate) {
        const firstByte = rawStream[0];
        if (rawStream.length > 0 && firstByte !== 0x78) {
          streamToWrite = this.encodeStream(rawStream);
        } else {
          streamToWrite = rawStream;
        }
        if (typeof dict === 'string') {
          dict = { '/Filter': '/FlateDecode', '/Length': streamToWrite.length };
        } else {
          dict = this._withCanonicalStreamEntries(dict, { '/Filter': '/FlateDecode', '/Length': streamToWrite.length });
        }
      } else if (hasNoFilter) {
        const compressedStream = this.encodeStream(rawStream);
        if (typeof dict === 'string') {
          dict = { '/Filter': '/FlateDecode', '/Length': compressedStream.length };
        } else {
          dict = this._withCanonicalStreamEntries(dict, { '/Filter': '/FlateDecode', '/Length': compressedStream.length });
        }
        streamToWrite = compressedStream;
      } else {
        if (typeof dict !== 'string') {
          dict = this._withCanonicalStreamEntries(dict, { '/Length': rawStream.length });
        }
        streamToWrite = rawStream;
      }

      chunks.push(this.encoder.encode(this.writer.serializeDictionary(dict)));
      chunks.push(this.encoder.encode('\nstream\n'));
      chunks.push(streamToWrite);
      chunks.push(this.encoder.encode('\nendstream\n'));
      return;
    }

    if (obj.dictStr && typeof obj.dictStr === 'string') {
      chunks.push(this.encoder.encode(obj.dictStr));
      chunks.push(this.encoder.encode('\n'));
      return;
    }
    if (obj.dict && typeof obj.dict === 'object') {
      chunks.push(this.encoder.encode(this.writer.serializeDictionary(obj.dict)));
      chunks.push(this.encoder.encode('\n'));
      return;
    }
    if (obj.raw) {
      chunks.push(this.encoder.encode(obj.raw));
      chunks.push(this.encoder.encode('\n'));
    }
  }

  buildIncremental() {
    console.log('[NativePDFWriter] Building incremental update to preserve original object streams...');

    const chunks = [this.original, this.encoder.encode('\n')];
    const updatedEntries = [];
    const updatedObjects = Array.from(this.modifiedObjects)
      .map(key => this.objects.get(key))
      .filter(obj => obj && !this.deletedObjects.has(`${obj.num} ${obj.gen || 0}`))
      .sort((a, b) => a.num - b.num);

    if (updatedObjects.length === 0) {
      return this.original;
    }

    // Running offset (see build() — avoid O(objects²) re-summing of all chunks).
    let runningOffset = this.calculateOffset(chunks);
    for (const obj of updatedObjects) {
      updatedEntries.push({ objNum: obj.num, gen: obj.gen || 0, offset: runningOffset });
      const headerChunk = this.encoder.encode(`${obj.num} ${obj.gen || 0} obj\n`);
      chunks.push(headerChunk);
      runningOffset += headerChunk.length;
      const bodyStart = chunks.length;
      this._writeObjectBody(chunks, obj);
      for (let ci = bodyStart; ci < chunks.length; ci++) runningOffset += chunks[ci].length;
      const endChunk = this.encoder.encode('endobj\n');
      chunks.push(endChunk);
      runningOffset += endChunk.length;
    }

    const xrefOffset = runningOffset;
    chunks.push(this.encoder.encode(this.buildIncrementalXRefTable(updatedEntries)));

    const maxExistingObj = this.xrefTable.size ? this._maxOf(this.xrefTable.keys()) : 0;
    const maxUpdatedObj = updatedEntries.length ? this._maxOf(updatedEntries.map(entry => entry.objNum)) : 0;
    const trailerDict = {
      Size: Math.max(maxExistingObj, maxUpdatedObj, this.nextObjNum - 1) + 1,
      Root: { ref: this.rootNum, gen: 0 },
      Prev: this.originalXRefOffset
    };
    if (this.infoNum) {
      trailerDict.Info = { ref: this.infoNum, gen: 0 };
    }
    if (Array.isArray(this.fileID) && this.fileID.length === 2) {
      trailerDict.ID = [this.fileID[0], this.fileID[1]];
    }

    chunks.push(this.encoder.encode('trailer\n'));
    chunks.push(this.encoder.encode(this.writer.serializeDictionary(trailerDict)));
    chunks.push(this.encoder.encode('\n'));
    chunks.push(this.encoder.encode(`startxref\n${xrefOffset}\n%%EOF\n`));

    return this.combineChunks(chunks);
  }

  buildIncrementalXRefTable(entries) {
    if (!entries.length) {
      return '';
    }
    const lines = ['xref'];
    const sorted = [...entries].sort((a, b) => a.objNum - b.objNum);
    let subsection = null;
    const subsections = [];
    for (const entry of sorted) {
      if (!subsection || entry.objNum !== subsection.start + subsection.entries.length) {
        subsection = { start: entry.objNum, entries: [] };
        subsections.push(subsection);
      }
      subsection.entries.push(entry);
    }
    for (const group of subsections) {
      lines.push(`${group.start} ${group.entries.length}`);
      for (const entry of group.entries) {
        lines.push(`${String(entry.offset).padStart(10, '0')} ${String(entry.gen).padStart(5, '0')} n `);
      }
    }
    return lines.join('\n') + '\n';
  }

  /**
   * Build complete new PDF with rebuilt XREF (NO INCREMENTAL UPDATES)
   */
  // Collect every indirect-object number reachable from the trailer
  // (Root/Info/Encrypt), following references in object dictionaries. Returns a
  // Set of object numbers, or null if the root is unknown (then GC is skipped).
  collectReachableObjectNums() {
    if (!this.rootNum) return null;
    // Index objects by number (prefer the copy we'd actually write).
    const byNum = new Map();
    for (const obj of this.objects.values()) {
      if (this.deletedObjects.has(`${obj.num} ${obj.gen || 0}`)) continue;
      if (!byNum.has(obj.num)) byNum.set(obj.num, obj);
    }
    const reachable = new Set();
    const stack = [];
    const push = (n) => {
      n = Number(n);
      if (Number.isFinite(n) && n > 0 && !reachable.has(n)) { reachable.add(n); stack.push(n); }
    };
    push(this.rootNum);
    if (this.infoNum) push(this.infoNum);
    const encMatch = String(this.trailer || '').match(/\/Encrypt\s+(\d+)\s+\d+\s+R/);
    if (encMatch) push(encMatch[1]);

    const REF_RE = /(\d+)\s+(\d+)\s+R(?![A-Za-z0-9])/g;
    while (stack.length) {
      const obj = byNum.get(stack.pop());
      if (!obj) continue;
      let text = '';
      if (obj.dictStr) text += obj.dictStr;
      if (obj.raw && typeof obj.raw === 'string') text += '\n' + obj.raw;
      if (obj.dict && typeof obj.dict === 'object') {
        try { text += '\n' + this.writer.serializeDictionary(obj.dict); } catch (_) { /* ignore */ }
      }
      let m;
      REF_RE.lastIndex = 0;
      while ((m = REF_RE.exec(text)) !== null) push(m[1]);
    }
    return reachable;
  }

  async build() {
    console.log('[NativePDFWriter] Building clean PDF (full rewrite, rebuilt xref)...');

    const chunks = [];
    const offsets = new Map(); // objNum -> {offset, gen}

    // PDF header (use raw bytes for binary marker)
    const pdfVersion = this.outputPdfVersion || this.inputPdfVersion || '1.7';
    const headerPrefix = this.encoder.encode(`%PDF-${pdfVersion}\n`);
    const header = new Uint8Array(headerPrefix.length + 7);
    header.set(headerPrefix, 0);
    // Binary marker comment: %âãÏÓ\n\n
    header.set([0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A, 0x0A], headerPrefix.length);
    chunks.push(header);

    // Use objects map directly (already contains all modifications and new objects)
    console.log('[NativePDFWriter] Writing', this.objects.size, 'objects...');

    // Garbage-collect: keep only objects reachable from the trailer Root/Info/
    // Encrypt. Editing (e.g. switching a font) leaves the previous font and
    // content-stream objects in this.objects with nothing pointing at them;
    // without this sweep every save re-emits them and the file grows on each
    // edit cycle.
    const reachable = this.collectReachableObjectNums();

    // Sort objects by number for clean output
    let sortedObjects = Array.from(this.objects.values())
      .filter(obj => !this.deletedObjects.has(`${obj.num} ${obj.gen}`))
      .sort((a, b) => a.num - b.num);
    if (reachable) {
      const before = sortedObjects.length;
      const swept = sortedObjects.filter(obj => reachable.has(obj.num));
      // Safety net: never sweep away everything (e.g. if ref-scanning missed a
      // seed) — only apply the GC when it kept the Root and most of the graph.
      if (swept.length && reachable.has(this.rootNum) && swept.length >= 2) {
        if (before !== swept.length) {
          console.log('[NativePDFWriter] GC dropped', before - swept.length, 'unreferenced object(s)');
        }
        sortedObjects = swept;
      }
    }

    // Write each object. Track a RUNNING byte offset instead of re-summing every
    // chunk per object: calculateOffset(chunks) is O(chunks), and calling it once
    // per object made build() O(objects²) — a 1826-page / 23MB document has tens
    // of thousands of objects, so a one-page edit took ~10 minutes to save. The
    // running counter makes it O(objects).
    let runningOffset = this.calculateOffset(chunks);
    for (const obj of sortedObjects) {
      offsets.set(obj.num, {offset: runningOffset, gen: obj.gen || 0});
      // Object header
      const headerChunk = this.encoder.encode(`${obj.num} ${obj.gen || 0} obj\n`);
      chunks.push(headerChunk);
      runningOffset += headerChunk.length;
      const bodyStart = chunks.length;
      this._writeObjectBody(chunks, obj);
      for (let ci = bodyStart; ci < chunks.length; ci++) runningOffset += chunks[ci].length;

      const endChunk = this.encoder.encode('endobj\n\n');
      chunks.push(endChunk);
      runningOffset += endChunk.length;
    }

    // Build XREF table
    const xrefOffset = runningOffset;

    console.log('[NativePDFWriter] Building XRef table with', offsets.size, 'entries');
    console.log('[NativePDFWriter] XRef offset:', xrefOffset);

    const xrefTable = this.buildXRefTable(offsets);
    chunks.push(this.encoder.encode(xrefTable));

    // Trailer (NO /Prev reference!)
    const maxObj = this._maxOf(offsets.keys());
    const trailer = this.buildTrailer(maxObj + 1);
    chunks.push(this.encoder.encode(trailer));
    chunks.push(this.encoder.encode(`startxref\n${xrefOffset}\n%%EOF\n`));

    const result = this.combineChunks(chunks);
    console.log('[NativePDFWriter] Built clean PDF:', result.length, 'bytes,', offsets.size, 'objects');
    console.log('[NativePDFWriter] Root object:', this.rootNum, 'Info:', this.infoNum);

    return result;
  }

  /**
   * Build XREF table
   */
  buildXRefTable(offsets) {
    const maxObj = this._maxOf(offsets.keys());

    const lines = ['xref'];
    lines.push(`0 ${maxObj + 1}`);

    // object 0: free head
    lines.push('0000000000 65535 f ');

    for (let objNum = 1; objNum <= maxObj; objNum++) {
      const entry = offsets.get(objNum);
      if (!entry) {
        // gap -> free entry
        lines.push('0000000000 00000 f ');
      } else {
        const { offset, gen } = entry;
        lines.push(`${String(offset).padStart(10, '0')} ${String(gen).padStart(5, '0')} n `);
      }
    }

    return lines.join('\n') + '\n';
  }

  /**
   * Build trailer dictionary
   */
  buildTrailer(size) {
    // size should be maxObj + 1, not offsets.size + 1
    const trailerDict = {
      Size: size,
      Root: {ref: this.rootNum, gen: 0}
    };

    if (this.infoNum) {
      trailerDict.Info = {ref: this.infoNum, gen: 0};
    }

    if (Array.isArray(this.fileID) && this.fileID.length === 2) {
      trailerDict.ID = [this.fileID[0], this.fileID[1]];
    }

    return 'trailer\n' + this.writer.serializeDictionary(trailerDict) + '\n';
  }

  calculateOffset(chunks) {
    return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  // Largest numeric value in an iterable, without spreading it as function
  // arguments. `Math.max(...Array.from(map.keys()))` overflows the call stack on
  // large documents (a 1826-page PDF has ~140k objects — far past the ~65–125k
  // argument-count limit), which made init()/save throw "Maximum call stack size
  // exceeded" and never even reach the build.
  _maxOf(iterable, seed = 0) {
    let max = seed;
    for (const v of iterable) { const n = Number(v); if (n > max) max = n; }
    return max;
  }

  combineChunks(chunks) {
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(totalLength);

    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }

    return result;
  }
}

// Export
if (typeof window !== 'undefined') {
  window.NativePDFWriter = NativePDFWriter;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {NativePDFWriter};
}
