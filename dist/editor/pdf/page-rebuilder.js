"use strict";

// ============================================================================
// PageRebuilder — produce a clean replacement content-stream byte buffer
// ============================================================================
//
// Input
//   originalBytes  Uint8Array  — raw decompressed content stream (latin1 binary)
//   modifiedLines  Array       — line objects from container.__pdfTextLines that
//                                carry .operatorGroups[] (original) and
//                                .rebuiltOperatorGroups[] (post-edit).
//
// Output
//   Uint8Array — new content-stream bytes for the edited page.
//
// The public unified rebuild deliberately avoids editing the old stream's PDF
// dialect. It writes one standardized page stream, matching writer.html's save
// model: white page background plus regenerated text operators. The legacy
// token-match rebuilder remains below for diagnostics/fallback reference.

(function () {

  // ── Lexer ─────────────────────────────────────────────────────────────────

  // PDF whitespace bytes (Table 1, ISO 32000)
  const WS_BYTES = new Uint8Array(256);
  WS_BYTES[0x00] = 1;
  WS_BYTES[0x09] = 1;
  WS_BYTES[0x0A] = 1;
  WS_BYTES[0x0C] = 1;
  WS_BYTES[0x0D] = 1;
  WS_BYTES[0x20] = 1;

  // PDF delimiter bytes
  const DELIM_BYTES = new Uint8Array(256);
  for (const c of [0x28, 0x29, 0x3C, 0x3E, 0x5B, 0x5D, 0x7B, 0x7D, 0x2F, 0x25]) {
    DELIM_BYTES[c] = 1;
  }

  function isWS(b)      { return WS_BYTES[b] === 1; }
  function isDelim(b)   { return DELIM_BYTES[b] === 1; }
  function isRegular(b) { return b !== undefined && WS_BYTES[b] !== 1 && DELIM_BYTES[b] !== 1; }

  function ascii(bytes, start, end) {
    let s = '';
    const lim = Math.min(end, bytes.length);
    for (let i = start; i < lim; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  // Tokenize a content-stream byte buffer into atomic tokens.
  // Each token: { kind, value, start, end }
  //   kind: 'str' | 'hex' | 'array_open' | 'array_close' |
  //         'dict_open' | 'dict_close' | 'name' | 'num' |
  //         'bool' | 'null' | 'op' | 'comment'
  //   value: the raw lexeme as a latin1 JS string
  //   start, end: byte offsets in the input buffer (end exclusive)
  function tokenize(bytes) {
    const tokens = [];
    const n = bytes.length;
    let i = 0;

    while (i < n) {
      const b = bytes[i];

      if (isWS(b)) { i++; continue; }

      // Comment %... up to EOL
      if (b === 0x25) {
        const start = i++;
        while (i < n && bytes[i] !== 0x0A && bytes[i] !== 0x0D) i++;
        tokens.push({ kind: 'comment', value: ascii(bytes, start, i), start, end: i });
        continue;
      }

      // Literal string ( ... ) — balanced parens, backslash escapes
      if (b === 0x28) {
        const start = i++;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = bytes[i];
          if (c === 0x5C) {                 // backslash — skip the escape pair
            i += 2;
            continue;
          }
          if (c === 0x28) { depth++; i++; continue; }
          if (c === 0x29) {
            depth--;
            i++;
            if (depth === 0) break;
            continue;
          }
          i++;
        }
        tokens.push({ kind: 'str', value: ascii(bytes, start, i), start, end: i });
        continue;
      }

      // <  or  <<
      if (b === 0x3C) {
        if (bytes[i + 1] === 0x3C) {
          tokens.push({ kind: 'dict_open', value: '<<', start: i, end: i + 2 });
          i += 2;
          continue;
        }
        const start = i++;
        while (i < n && bytes[i] !== 0x3E) i++;
        if (i < n) i++;                     // consume '>'
        tokens.push({ kind: 'hex', value: ascii(bytes, start, i), start, end: i });
        continue;
      }

      // >  or  >>
      if (b === 0x3E) {
        if (bytes[i + 1] === 0x3E) {
          tokens.push({ kind: 'dict_close', value: '>>', start: i, end: i + 2 });
          i += 2;
          continue;
        }
        i++;                                // stray '>' — skip
        continue;
      }

      if (b === 0x5B) { tokens.push({ kind: 'array_open',  value: '[', start: i, end: i + 1 }); i++; continue; }
      if (b === 0x5D) { tokens.push({ kind: 'array_close', value: ']', start: i, end: i + 1 }); i++; continue; }

      // Name /Foo
      if (b === 0x2F) {
        const start = i++;
        while (i < n && isRegular(bytes[i])) i++;
        tokens.push({ kind: 'name', value: ascii(bytes, start, i), start, end: i });
        continue;
      }

      // Regular run: number, keyword, or operator
      const start = i;
      while (i < n && isRegular(bytes[i])) i++;
      const text = ascii(bytes, start, i);
      let kind;
      if (/^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/.test(text)) kind = 'num';
      else if (text === 'true' || text === 'false')    kind = 'bool';
      else if (text === 'null')                        kind = 'null';
      else                                             kind = 'op';
      tokens.push({ kind, value: text, start, end: i });
    }

    return tokens;
  }

  // ── Operator grouping ─────────────────────────────────────────────────────

  // Group atomic tokens into operator groups (operands then one operator).
  //   group = { opName, byteStart, byteEnd, atoms, isInlineImage }
  //   atoms = [{ k, v, decoded? }, ...]   used for equality matching
  // Inline images (BI ... ID <bytes> EI) become a single opaque group whose
  // atoms is null and isInlineImage is true.
  function groupOperators(bytes, tokens) {
    const groups = [];
    let pending = [];
    let depthArr = 0;
    let depthDict = 0;

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];

      if (t.kind === 'comment') continue;

      if (t.kind === 'array_open')  { depthArr++;   pending.push(t); continue; }
      if (t.kind === 'array_close') { depthArr = Math.max(0, depthArr - 1);   pending.push(t); continue; }
      if (t.kind === 'dict_open')   { depthDict++;  pending.push(t); continue; }
      if (t.kind === 'dict_close')  { depthDict = Math.max(0, depthDict - 1); pending.push(t); continue; }

      if (t.kind !== 'op' || depthArr > 0 || depthDict > 0) {
        pending.push(t);
        continue;
      }

      // Inline image: collapse BI…EI into one group, skip binary payload.
      if (t.value === 'BI') {
        const groupStart = pending.length ? pending[0].start : t.start;
        // Find ID operator
        let j = i + 1;
        let idEndOff = -1;
        while (j < tokens.length) {
          if (tokens[j].kind === 'op' && tokens[j].value === 'ID') {
            idEndOff = tokens[j].end;
            break;
          }
          j++;
        }
        if (idEndOff < 0) {
          // Malformed — fall back to plain BI operator group.
          groups.push(makeGroup(pending, t));
          pending = [];
          continue;
        }
        // After ID, skip exactly one whitespace byte then scan for "EI"
        // delimited by whitespace on both sides.
        let scan = idEndOff + 1;
        let eiAt = -1;
        const lim = bytes.length;
        while (scan + 2 < lim) {
          if (isWS(bytes[scan]) &&
              bytes[scan + 1] === 0x45 /*E*/ &&
              bytes[scan + 2] === 0x49 /*I*/ &&
              (scan + 3 >= lim || isWS(bytes[scan + 3]))) {
            eiAt = scan + 1;
            break;
          }
          scan++;
        }
        if (eiAt < 0) {
          // No EI found; bail — treat BI as plain op (corrupt PDF).
          groups.push(makeGroup(pending, t));
          pending = [];
          continue;
        }
        const eiEnd = eiAt + 2;
        groups.push({
          opName: 'EI',
          isInlineImage: true,
          byteStart: groupStart,
          byteEnd: eiEnd,
          atoms: null
        });
        pending = [];
        // Advance i past every token that fell inside [BI..EI]
        let k = j + 1;
        while (k < tokens.length && tokens[k].start < eiEnd) k++;
        i = k - 1;                          // for loop increments
        continue;
      }

      // Plain operator: emit a group.
      groups.push(makeGroup(pending, t));
      pending = [];
    }

    return groups;
  }

  function makeGroup(operandTokens, opTok) {
    const start = operandTokens.length ? operandTokens[0].start : opTok.start;
    return {
      opName: opTok.value,
      isInlineImage: false,
      byteStart: start,
      byteEnd: opTok.end,
      atoms: makeAtoms(operandTokens, opTok)
    };
  }

  function makeAtoms(operandTokens, opTok) {
    const atoms = [];
    for (const t of operandTokens) atoms.push(atomFromToken(t));
    atoms.push({ k: 'op', v: opTok.value });
    return atoms;
  }

  function atomFromToken(t) {
    if (t.kind === 'str')  return { k: 'str', v: t.value, decoded: decodeLiteralString(t.value) };
    if (t.kind === 'hex')  return { k: 'str', v: t.value, decoded: decodeHexString(t.value) };
    if (t.kind === 'num')  return { k: 'num', v: t.value };
    return { k: t.kind, v: t.value };
  }

  // ── PDF string decoding (for byte-level string equality) ─────────────────

  function decodeLiteralString(s) {
    if (typeof s !== 'string' || s.length < 2) return null;
    if (s.charCodeAt(0) !== 0x28 || s.charCodeAt(s.length - 1) !== 0x29) return null;
    const out = [];
    let i = 1;
    const end = s.length - 1;
    while (i < end) {
      const ch = s.charCodeAt(i);
      if (ch !== 0x5C) { out.push(ch); i++; continue; }
      const next = s.charCodeAt(i + 1);
      if (Number.isNaN(next)) { i++; break; }
      // line continuation
      if (next === 0x0A) { i += 2; continue; }
      if (next === 0x0D) {
        i += 2;
        if (s.charCodeAt(i) === 0x0A) i++;
        continue;
      }
      // octal 1-3 digits
      if (next >= 0x30 && next <= 0x37) {
        let oct = String.fromCharCode(next);
        let j = i + 2;
        while (j < end && oct.length < 3) {
          const c = s.charCodeAt(j);
          if (c < 0x30 || c > 0x37) break;
          oct += String.fromCharCode(c);
          j++;
        }
        out.push(parseInt(oct, 8) & 0xFF);
        i = j;
        continue;
      }
      switch (next) {
        case 0x6E: out.push(0x0A); break;   // \n
        case 0x72: out.push(0x0D); break;   // \r
        case 0x74: out.push(0x09); break;   // \t
        case 0x62: out.push(0x08); break;   // \b
        case 0x66: out.push(0x0C); break;   // \f
        case 0x28: out.push(0x28); break;   // \(
        case 0x29: out.push(0x29); break;   // \)
        case 0x5C: out.push(0x5C); break;   // \\
        default:   out.push(next);          // ignore reverse solidus
      }
      i += 2;
    }
    return out;
  }

  function decodeHexString(s) {
    if (typeof s !== 'string' || s.length < 2) return null;
    if (s.charCodeAt(0) !== 0x3C || s.charCodeAt(s.length - 1) !== 0x3E) return null;
    let hex = '';
    for (let i = 1; i < s.length - 1; i++) {
      const c = s.charCodeAt(i);
      if (WS_BYTES[c]) continue;
      hex += String.fromCharCode(c);
    }
    if (hex.length % 2) hex += '0';
    const out = [];
    for (let i = 0; i < hex.length; i += 2) {
      const v = parseInt(hex.substr(i, 2), 16);
      out.push(Number.isFinite(v) ? (v & 0xFF) : 0);
    }
    return out;
  }

  function bytesEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // ── Atom signature equality ───────────────────────────────────────────────

  function atomsEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i], y = b[i];
      if (x.k !== y.k) return false;
      if (x.k === 'num') {
        // Tolerant numeric compare.
        const fx = parseFloat(x.v);
        const fy = parseFloat(y.v);
        if (!Number.isFinite(fx) || !Number.isFinite(fy)) {
          if (x.v !== y.v) return false;
        } else if (Math.abs(fx - fy) > 1e-9) {
          return false;
        }
      } else if (x.k === 'str') {
        if (!bytesEqual(x.decoded, y.decoded)) return false;
      } else if (x.v !== y.v) {
        return false;
      }
    }
    return true;
  }

  // ── Atomize a serialized operator-group string ───────────────────────────

  function atomsFromGroupString(groupStr) {
    if (typeof groupStr !== 'string' || !groupStr.length) return null;
    const buf = encodeLatin1(groupStr);
    const toks = tokenize(buf);
    let lastOpIdx = -1;
    let depthArr = 0, depthDict = 0;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t.kind === 'array_open')       depthArr++;
      else if (t.kind === 'array_close') depthArr = Math.max(0, depthArr - 1);
      else if (t.kind === 'dict_open')   depthDict++;
      else if (t.kind === 'dict_close')  depthDict = Math.max(0, depthDict - 1);
      else if (t.kind === 'op' && depthArr === 0 && depthDict === 0) lastOpIdx = i;
    }
    if (lastOpIdx < 0) return null;
    const operands = [];
    for (let i = 0; i < lastOpIdx; i++) if (toks[i].kind !== 'comment') operands.push(toks[i]);
    return makeAtoms(operands, toks[lastOpIdx]);
  }

  function encodeLatin1(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xFF;
    return out;
  }

  function decodeLatin1(bytes) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    let out = '';
    for (let i = 0; i < src.length; i++) out += String.fromCharCode(src[i]);
    return out;
  }

  // ── Show-op detection ─────────────────────────────────────────────────────

  function isShowOpName(op) {
    return op === 'Tj' || op === 'TJ' || op === "'" || op === '"';
  }
  function isShowOpGroupString(s) {
    if (typeof s !== 'string') return false;
    const m = s.match(/(Tj|TJ|'|")\s*$/);
    return !!m;
  }

  // Extract the positioning+show operator core from a line's operatorGroups.
  // line.operatorGroups is always ['BT', ...ops, 'ET'] — when a sibling edit
  // already claimed BT, the fallback match tries just the Td/Tm+Tj sub-sequence.
  function coreOpsFromOrigGroups(origGroupsForMatch) {
    const firstShowIdx = origGroupsForMatch.findIndex(op => isShowOpGroupString(String(op || '')));
    if (firstShowIdx < 0) return [];
    let posIdx = -1;
    for (let i = firstShowIdx - 1; i >= 0; i--) {
      if (/(?:Td|Tm|TD|T\*)\s*$/.test(String(origGroupsForMatch[i] || '').trim())) {
        posIdx = i;
        break;
      }
    }
    return origGroupsForMatch.slice(posIdx >= 0 ? posIdx : firstShowIdx);
  }

  function findBestMatchingGroupRange(groups, origGroups, cursor, claimed) {
    const sigs = [];
    for (const group of origGroups) {
      const sig = atomsFromGroupString(group);
      if (sig) sigs.push(sig);
    }
    if (!sigs.length) return null;

    let best = null;
    const firstSig = sigs[0];
    for (let start = cursor; start < groups.length; start++) {
      if (claimed.has(start)) continue;
      const firstGroup = groups[start];
      if (!firstGroup || firstGroup.isInlineImage || !atomsEqual(firstGroup.atoms, firstSig)) continue;

      let walk = start + 1;
      let last = start;
      let ok = true;
      for (let si = 1; si < sigs.length; si++) {
        let found = -1;
        for (let gi = walk; gi < groups.length; gi++) {
          if (claimed.has(gi)) continue;
          const g = groups[gi];
          if (!g || g.isInlineImage) continue;
          if (atomsEqual(g.atoms, sigs[si])) { found = gi; break; }
        }
        if (found < 0) {
          ok = false;
          break;
        }
        last = found;
        walk = found + 1;
      }
      if (!ok) continue;

      const byteStart = groups[start].byteStart;
      const byteEnd = groups[last].byteEnd;
      const span = byteEnd - byteStart;
      const candidate = { firstMatched: start, lastMatched: last, walk, span };
      if (!best || candidate.span < best.span || (candidate.span === best.span && candidate.firstMatched > best.firstMatched)) {
        best = candidate;
      }
    }
    return best;
  }

  function groupSource(bytes, group) {
    if (!bytes || !group) return '';
    return ascii(bytes, group.byteStart, group.byteEnd);
  }

  function decodedBytesToText(bytes, codec) {
    if (!Array.isArray(bytes)) return '';
    if (codec && codec.forward && Number(codec.bytesPerChar) > 0) {
      const step = Math.max(1, Number(codec.bytesPerChar) || 1);
      let mapped = '';
      for (let i = 0; i < bytes.length; i += step) {
        let code = 0;
        for (let j = 0; j < step && i + j < bytes.length; j++) {
          code = (code << 8) | (Number(bytes[i + j]) & 0xFF);
        }
        if (codec.forward[code] != null) mapped += String(codec.forward[code]);
        else mapped += String.fromCharCode(code & 0xFF);
      }
      return mapped;
    }
    let out = '';
    for (const b of bytes) out += String.fromCharCode(Number(b) & 0xFF);
    return out;
  }

  function visibleTextFromShowGroup(group, codec) {
    if (!group || !isShowOpName(group.opName) || !Array.isArray(group.atoms)) return '';
    let out = '';
    for (const atom of group.atoms) {
      if (!atom || atom.k !== 'str') continue;
      out += decodedBytesToText(atom.decoded, codec);
    }
    return out;
  }

  function fontNameFromTfGroup(group) {
    if (!group || group.opName !== 'Tf' || !Array.isArray(group.atoms)) return '';
    const atom = group.atoms.find(atom => atom && atom.k === 'name' && typeof atom.v === 'string');
    return atom ? atom.v.replace(/^\//, '') : '';
  }

  function normalizeVisibleText(value) {
    return String(value || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim();
  }

  function originalVisibleTextForLine(line) {
    if (!line) return '';
    if (typeof line.__originalTextForRebuild === 'string') return line.__originalTextForRebuild;
    if (Array.isArray(line.__originalRunsForRebuild) && line.__originalRunsForRebuild.length) {
      return line.__originalRunsForRebuild.map(run => String(run && run.text || '')).join('');
    }
    return String(line.text || line.rebuiltText || '');
  }

  function findTextObjectRangeByLineText(groups, line, cursor, claimed, options) {
    const target = normalizeVisibleText(originalVisibleTextForLine(line));
    if (!target) return null;
    const fontCodecs = options && options.fontCodecs;

    let bt = -1;
    let sequenceStart = -1;
    let text = '';
    let activeFontName = '';
    for (let gi = Math.max(0, cursor || 0); gi < groups.length; gi++) {
      if (claimed && claimed.has(gi)) continue;
      const group = groups[gi];
      if (!group || group.isInlineImage) continue;
      if (group.opName === 'BT') {
        bt = gi;
        if (sequenceStart < 0) sequenceStart = gi;
        activeFontName = '';
        continue;
      }
      if (bt < 0) continue;
      if (group.opName === 'Tf') {
        activeFontName = fontNameFromTfGroup(group) || activeFontName;
      }
      const codec = activeFontName && fontCodecs ? fontCodecs[activeFontName] : null;
      text += visibleTextFromShowGroup(group, codec);
      if (group.opName !== 'ET') continue;

      const normalized = normalizeVisibleText(text);
      if (normalized === target || (target.length >= 4 && normalized.includes(target))) {
        const first = sequenceStart >= 0 ? sequenceStart : bt;
        let last = gi;

        // When the block contains more text than just the target (substring match),
        // try to narrow to the specific placement+show operators for the target line.
        // Without narrowing, the replacement would cover the entire BT/ET block and
        // destroy every other line's operators along with them.
        if (normalized !== target && target.length >= 4) {
          const narrow = narrowTextMatchInBlock(groups, bt, gi, target, fontCodecs);
          if (narrow) {
            return { firstMatched: narrow.first, lastMatched: narrow.last,
                     walk: narrow.last + 1,
                     span: groups[narrow.last].byteEnd - groups[narrow.first].byteStart,
                     textFallback: true };
          }
        }

        let probeFont = activeFontName;
        let probeBt = -1;
        let probeText = '';
        for (let pi = gi + 1; pi < groups.length; pi++) {
          const pg = groups[pi];
          if (!pg || pg.isInlineImage || (claimed && claimed.has(pi))) break;
          if (pg.opName === 'BT') {
            probeBt = pi;
            probeText = '';
            probeFont = '';
            continue;
          }
          if (probeBt < 0) break;
          if (pg.opName === 'Tf') probeFont = fontNameFromTfGroup(pg) || probeFont;
          const probeCodec = probeFont && fontCodecs ? fontCodecs[probeFont] : null;
          probeText += visibleTextFromShowGroup(pg, probeCodec);
          if (pg.opName !== 'ET') continue;
          if (normalizeVisibleText(probeText) === '' && /^[\s\u00a0]*$/.test(probeText)) {
            last = pi;
            probeBt = -1;
            probeText = '';
            continue;
          }
          break;
        }
        return { firstMatched: first, lastMatched: last, walk: last + 1, span: groups[last].byteEnd - groups[first].byteStart, textFallback: true };
      }
      if (normalized.length > target.length + 16 && !normalized.includes(target)) {
        sequenceStart = -1;
        text = '';
      }
      bt = -1;
    }
    return null;
  }

  // Within a BT/ET block [btIdx ... etIdx], find the specific placement+show
  // operators whose accumulated text equals `target`. Returns {first, last}
  // group indices or null if not found. Used to narrow a whole-block text-
  // fallback match so only the target line's operators are replaced (preventing
  // other lines in the same BT block from being wiped out).
  function narrowTextMatchInBlock(groups, btIdx, etIdx, target, fontCodecs) {
    let segStart = btIdx;
    let segText = '';
    let activeFontName = '';
    for (let ni = btIdx + 1; ni < etIdx; ni++) {
      const ng = groups[ni];
      if (!ng || ng.isInlineImage) continue;
      if (ng.opName === 'Tf') activeFontName = fontNameFromTfGroup(ng) || activeFontName;
      if (/^(?:Tm|Td|TD|T\*)$/.test(ng.opName)) { segStart = ni; segText = ''; }
      if (isShowOpName(ng.opName)) {
        const codec = activeFontName && fontCodecs ? fontCodecs[activeFontName] : null;
        segText += visibleTextFromShowGroup(ng, codec);
        if (normalizeVisibleText(segText) === target) return { first: segStart, last: ni };
      }
    }
    return null;
  }

  function firstRegexMatch(groups, re) {
    for (const op of Array.isArray(groups) ? groups : []) {
      const m = String(op || '').match(re);
      if (m) return m;
    }
    return null;
  }

  function firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, re) {
    for (let gi = firstMatched; gi <= lastMatched; gi++) {
      const source = groupSource(originalBytes, groups[gi]);
      const m = String(source || '').match(re);
      if (m) return m;
    }
    return null;
  }

  function effectiveLineAdvanceForLine(line, fontSize) {
    const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const size = Math.max(
      1,
      Number(fontSize)
        || Number(primaryRun && primaryRun.fontSize)
        || Number(line && line.height)
        || 12
    );
    const multiplier = Number(line && line.__pdfLineHeightMultiplier);
    if (Number.isFinite(multiplier) && multiplier > 0) {
      return Math.max(1, size * multiplier);
    }
    return Math.max(size, Number(line && line.height) || size * 1.2);
  }

  function encodedShowOpsFromRebuiltGroups(rebuiltGroups) {
    const out = [];
    for (const raw of Array.isArray(rebuiltGroups) ? rebuiltGroups : []) {
      const text = String(raw || '').trim();
      if (!text) continue;
      if (/<[0-9A-Fa-f]+>\s*(?:Tj|'|")\s*$/.test(text)
        || /\[[^\]]*<[0-9A-Fa-f]+>[^\]]*\]\s*TJ\s*$/.test(text)) {
        out.push(text);
      }
    }
    return out;
  }

  function rebuiltColorOps(rebuiltGroups) {
    const out = [];
    for (const raw of Array.isArray(rebuiltGroups) ? rebuiltGroups : []) {
      const text = String(raw || '').trim();
      if (!text) continue;
      if (/^[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?(?:\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?){0,3}\s+(?:g|G|rg|RG|k|K)$/.test(text)) {
        out.push(text);
      }
    }
    return out;
  }

  function lineAdvanceFromRebuiltGroups(rebuiltGroups) {
    let sawShow = false;
    for (const raw of Array.isArray(rebuiltGroups) ? rebuiltGroups : []) {
      const text = String(raw || '').trim();
      if (!text) continue;
      if (/<[0-9A-Fa-f]+>\s*(?:Tj|'|")\s*$/.test(text)
        || /\[[^\]]*<[0-9A-Fa-f]+>[^\]]*\]\s*TJ\s*$/.test(text)) {
        sawShow = true;
        continue;
      }
      if (!sawShow) continue;
      const m = text.match(/^0\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Td\b/);
      if (m) {
        const value = Number(m[1]);
        if (Number.isFinite(value) && value !== 0) return Math.abs(value);
      }
    }
    return null;
  }

  function buildEncodedFallbackTextObjectForPatch(line, rebuiltGroups, tm, td, sourceTf, sourceTc, sourceTw, sourceTz) {
    const showOps = encodedShowOpsFromRebuiltGroups(rebuiltGroups);
    if (!showOps.length) return null;
    const chunks = String(line && (line.rebuiltText || line.text) || '').split('\n');
    if (chunks.length > showOps.length) return null;
    const rebuiltTf = firstRegexMatch(rebuiltGroups, /\/([^\s/()[\]<>%]+)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tf\b/);
    const fontName = sourceTf ? sourceTf[1] : (rebuiltTf ? rebuiltTf[1] : fontResourceNameForLine(line, rebuiltGroups));
    const fontSize = sourceTf ? sourceTf[2] : (rebuiltTf ? rebuiltTf[2] : String(Number(line && line.height) || 12));
    const lineAdvance = lineAdvanceFromRebuiltGroups(rebuiltGroups)
      || effectiveLineAdvanceForLine(line, Number(fontSize));
    const ops = [];
    for (const colorOp of rebuiltColorOps(rebuiltGroups)) {
      if (!ops.includes(colorOp)) ops.push(colorOp);
    }
    ops.push('BT', `/${fontName} ${fontSize} Tf`);
    if (sourceTc) ops.push(`${sourceTc[1]} Tc`);
    if (sourceTw) ops.push(`${sourceTw[1]} Tw`);
    if (sourceTz) ops.push(`${sourceTz[1]} Tz`);
    if (tm) ops.push(`${tm[1]} Tm`);
    if (td) ops.push(`${td[1]} Td`);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) ops.push(`0 ${formatNum(-lineAdvance)} Td`);
      ops.push(showOps[i]);
    }
    ops.push('ET');
    return ops;
  }

  function buildSimpleFallbackTextObjectForPatch(originalBytes, groups, firstMatched, lastMatched, line, rebuiltGroups, fontFamilySlotMap) {
    const text = String(line && (line.rebuiltText || line.text) || '');
    if (!text) return null;
    const hasFallbackFont = (Array.isArray(rebuiltGroups) ? rebuiltGroups : [])
      .some(op => /\/KP\d+\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/.test(String(op || '')));
    const wantsReplacementFont = lineRequestsReplacementFont(line);
    const tmRe = /([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tm\b/;
    const tdRe = /([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Td\b/;
    const tm = firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, tmRe)
      || firstRegexMatch(rebuiltGroups, tmRe);
    const td = firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, tdRe)
      || firstRegexMatch(rebuiltGroups, tdRe);
    const tf = firstRegexMatch(rebuiltGroups, /\/KP(\d+)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tf\b/);
    const sourceTf = firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, /\/([^\s/()[\]<>%]+)\s+([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tf\b/);
    // Preserve source text-state operators only when we are keeping the source
    // font. A deliberate font replacement must use the replacement font's own
    // natural metrics; old Tc/Tw/Tz values are calibrated for the original font
    // and can create the broken per-character spacing seen after save.
    const sourceTc = firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, /([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tc\b/);
    const sourceTw = firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, /([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tw\b/);
    const sourceTz = firstSourceMatchInRange(originalBytes, groups, firstMatched, lastMatched, /([-+]?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+Tz\b/);
    if (!hasFallbackFont && !wantsReplacementFont && !text.includes('\n') && !(line && line.__pdfHasHardLineBreaks)) return null;
    // If the rebuilt operator groups already include a hex-encoded show op (composite/CID
    // font), they are already correctly encoded for the original font — prefer them over
    // emitting an ASCII literal that the Identity-H encoding would render as blanks.
    if (!hasFallbackFont && !wantsReplacementFont) {
      const rebuiltHasHexShow = (Array.isArray(rebuiltGroups) ? rebuiltGroups : [])
        .some(op => /<[0-9A-Fa-f]+>\s*(?:Tj|TJ|'|")\s*$/.test(String(op || '').trim())
          || /\[[^\]]*<[0-9A-Fa-f]+>[^\]]*\]\s*TJ\s*$/.test(String(op || '').trim()));
      if (rebuiltHasHexShow) {
        return buildEncodedFallbackTextObjectForPatch(line, rebuiltGroups, tm, td, sourceTf, sourceTc, sourceTw, sourceTz);
      }
    }
    const fontName = wantsReplacementFont
      ? fontResourceNameForLine(line, rebuiltGroups, fontFamilySlotMap)
      : (tf ? `KP${tf[1]}` : (sourceTf ? sourceTf[1] : fontResourceNameForLine(line, rebuiltGroups, fontFamilySlotMap)));
    const fontSize = tf ? tf[2] : (sourceTf ? sourceTf[2] : String(Number(line && line.height) || 12));
    // Collect color operators: prefer rebuilt (user-chosen) color, fall back to source color.
    const colorOpsOut = rebuiltColorOps(rebuiltGroups);
    if (!colorOpsOut.length) {
      const colorRe = /^[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?(?:\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?){0,3}\s+(?:g|G|rg|RG|k|K)$/;
      for (let ci = firstMatched; ci <= lastMatched; ci++) {
        const cg = groups[ci];
        if (!cg || cg.isInlineImage) continue;
        const srcText = String(originalBytes
          ? decodeLatin1(originalBytes.slice(cg.byteStart, cg.byteEnd))
          : (cg.sourceText || '')).trim();
        if (colorRe.test(srcText) && !colorOpsOut.includes(srcText)) colorOpsOut.push(srcText);
      }
    }
    const ops = [...colorOpsOut, 'BT',
      `/${fontName} ${fontSize} Tf`,
      `${(!wantsReplacementFont && sourceTc) ? sourceTc[1] : '0'} Tc`,
      `${(!wantsReplacementFont && sourceTw) ? sourceTw[1] : '0'} Tw`,
      `${(!wantsReplacementFont && sourceTz) ? sourceTz[1] : '100'} Tz`,
      '0 Ts',
      '0 Tr'
    ];
    if (tm) ops.push(`${tm[1]} Tm`);
    if (td) ops.push(`${td[1]} Td`);
    const chunks = text.split('\n');
    const lineAdvance = effectiveLineAdvanceForLine(line, Number(fontSize));
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) ops.push(`0 ${formatNum(-lineAdvance)} Td`);
      const chunk = chunks[i] || ' ';
      const encoded = wantsReplacementFont ? encodeWinAnsiText(chunk) : null;
      ops.push(encoded
        ? `(${escapeLiteralBytes(encoded)}) Tj`
        : `(${escapeLiteralText(chunk)}) Tj`);
    }
    ops.push('ET');
    return ops;
  }

  function buildReplacementForMatchedSpan(originalBytes, groups, firstMatched, lastMatched, rebuiltGroups, isDeletedTextbox, line, textFallback, fontFamilySlotMap, thinReplacement) {
    const rebuilt = Array.isArray(rebuiltGroups)
      ? rebuiltGroups.filter(g => typeof g === 'string' && g.length)
      : [];
    const replacementFontRebuilt = (!isDeletedTextbox && lineRequestsReplacementFont(line))
      ? buildSimpleFallbackTextObjectForPatch(originalBytes, groups, firstMatched, lastMatched, line, rebuilt, fontFamilySlotMap)
      : null;
    const effectiveRebuilt = replacementFontRebuilt
      || (textFallback
        ? (buildSimpleFallbackTextObjectForPatch(originalBytes, groups, firstMatched, lastMatched, line, rebuilt, fontFamilySlotMap) || rebuilt)
        : rebuilt);

    const btIndex = (() => {
      for (let gi = firstMatched; gi <= lastMatched; gi++) {
        if (groups[gi] && groups[gi].opName === 'BT') return gi;
      }
      return -1;
    })();
    const rebuiltHasExplicitEndText = effectiveRebuilt.some(op => String(op || '').trim() === 'ET');

    // Thin replacement: this line is inside an already-open BT block (a sibling of an earlier
    // edited line in the same BT block). Emit only Tf/Td/show ops — no BT/ET wrapper needed.
    if (thinReplacement && btIndex < 0) {
      if (isDeletedTextbox) return new Uint8Array(0);
      const stripped = effectiveRebuilt.filter(op => {
        const t = String(op || '').trim();
        return t !== 'BT' && t !== 'ET';
      });
      return encodeLatin1(stripped.join('\n'));
    }

    // When the replacement range ends before the block's closing ET (i.e. the BT
    // block continues with more operators after the replaced range), we must NOT
    // emit a closing ET in the replacement.  Doing so would prematurely end the
    // BT context and leave every subsequent Td/Tj (from other lines in the same
    // block) outside any text object, corrupting the content stream.
    const rangeEndsBeforeBlockET =
      groups[lastMatched] != null && groups[lastMatched].opName !== 'ET';

    if (textFallback && rebuiltHasExplicitEndText) {
      if (isDeletedTextbox) return new Uint8Array(0);
      const opsOut = rangeEndsBeforeBlockET
        ? effectiveRebuilt.filter(op => String(op || '').trim() !== 'ET')
        : effectiveRebuilt;
      return encodeLatin1(opsOut.join('\n'));
    }

    if (btIndex >= 0) {
      if (rebuiltHasExplicitEndText) {
        const leading = [];
        const body = [];
        let sawBt = false;
        for (const op of effectiveRebuilt) {
          const trimmed = op.trim();
          if (trimmed === 'BT') sawBt = true;
          if (isDeletedTextbox) continue;
          if (!sawBt) leading.push(op);
          else body.push(op);
        }
        const prefix = [];
        for (let gi = firstMatched; gi < btIndex; gi++) {
          const g = groups[gi];
          if (!g) continue;
          if (gi === firstMatched && leading.length) continue;
          prefix.push(groupSource(originalBytes, g));
        }
        // Strip ET from body when the BT block continues after this range.
        const outputBody = rangeEndsBeforeBlockET
          ? body.filter(op => String(op || '').trim() !== 'ET')
          : body;
        return encodeLatin1([...leading, ...prefix, ...outputBody].join('\n'));
      }

      // When deleting with no rebuilt content and a BT is present in the
      // matched range, returning just "BT" would leave an unclosed text object.
      // Return empty bytes instead to cleanly remove the entire BT…ET block.
      if (isDeletedTextbox && !effectiveRebuilt.length) {
        return new Uint8Array(0);
      }

      const leading = [];
      const inside = [];
      let sawBt = false;
      for (const op of effectiveRebuilt) {
        const trimmed = op.trim();
        if (trimmed === 'BT') {
          sawBt = true;
          continue;
        }
        if (trimmed === 'ET') continue;
        if (isDeletedTextbox) continue;
        if (!sawBt) leading.push(op);
        else inside.push(op);
      }

      const wrapper = [];
      for (let gi = firstMatched; gi <= btIndex; gi++) {
        const g = groups[gi];
        if (!g) continue;
        if (gi === firstMatched && leading.length) continue;
        wrapper.push(groupSource(originalBytes, g));
      }

      return encodeLatin1([...leading, ...wrapper, ...inside].join('\n'));
    }

    // When the matched range had no BT (e.g. text-content fallback match), keep the
    // rebuilt operators' own BT/ET wrapper if they have one — otherwise the patched
    // stream would emit show operators outside any text object and renderers would
    // drop them.
    if (rebuiltHasExplicitEndText) {
      return isDeletedTextbox ? new Uint8Array(0) : encodeLatin1(effectiveRebuilt.join('\n'));
    }
    const filteredGroups = effectiveRebuilt.filter(g => {
      const t = typeof g === 'string' ? g.trim() : '';
      return t !== 'BT' && t !== 'ET';
    });
    return isDeletedTextbox ? new Uint8Array(0) : encodeLatin1(filteredGroups.join('\n'));
  }

  function expandMatchedRange(groups, firstMatched, lastMatched, claimed) {
    let first = firstMatched;
    let last = lastMatched;
    let insideExistingBT = false;
    const firstOp = groups[firstMatched] && groups[firstMatched].opName;
    if (firstOp && firstOp !== 'BT') {
      for (let gi = firstMatched - 1; gi >= 0; gi--) {
        const op = groups[gi] && groups[gi].opName;
        if (op === 'ET') break;
        if (op === 'BT') {
          insideExistingBT = true;
          break;
        }
      }
    }
    for (let gi = firstMatched; gi >= 0; gi--) {
      if (claimed && claimed.has(gi)) { insideExistingBT = true; break; }
      const op = groups[gi] && groups[gi].opName;
      if (op === 'ET') break;
      if (insideExistingBT) break;
      if (op === 'BT') { first = gi; break; }
    }
    if (!insideExistingBT) {
      if (last >= 0 && groups[last] && /^(?:Tm|Td|TD|T\*)$/.test(groups[last].opName || '')) {
        let gi = last + 1;
        while (gi < groups.length && groups[gi] && /^(?:BT|ET|q|Q|cm|rg|RG|gs)$/.test(groups[gi].opName || '')) gi++;
        if (groups[gi] && isShowOpName(groups[gi].opName)) last = gi;
      }
      if (last >= 0 && groups[last] && isShowOpName(groups[last].opName) && groups[last + 1] && groups[last + 1].opName === 'ET') {
        last += 1;
      }
    }
    return { first, last, insideExistingBT };
  }

  // ── CTM simulation helpers ────────────────────────────────────────────────

  function matMul(A, B) {
    const [a1,b1,c1,d1,e1,f1] = A;
    const [a2,b2,c2,d2,e2,f2] = B;
    return [
      a1*a2 + b1*c2,
      a1*b2 + b1*d2,
      c1*a2 + d1*c2,
      c1*b2 + d1*d2,
      e1*a2 + f1*c2 + e2,
      e1*b2 + f1*d2 + f2,
    ];
  }

  function matInverse(M) {
    const [a,b,c,d,e,f] = M;
    const det = a*d - b*c;
    if (Math.abs(det) < 1e-10) return null;
    return [
      d/det, -b/det,
      -c/det, a/det,
      (c*f - d*e)/det,
      (b*e - a*f)/det,
    ];
  }

  function isIdentityMatrix(M) {
    const eps = 1e-6;
    return Math.abs(M[0]-1) < eps && Math.abs(M[1]) < eps &&
           Math.abs(M[2]) < eps && Math.abs(M[3]-1) < eps &&
           Math.abs(M[4]) < eps && Math.abs(M[5]) < eps;
  }

  function formatNum(n) {
    const s = Number(n).toFixed(6).replace(/\.?0+$/, '');
    return s === '-0' ? '0' : s;
  }

  // Simulate the CTM stack through a content stream to find the final CTM.
  // Handles q/Q/cm; skips BT/ET contents (assumes they were already stripped).
  function computePostCTM(bytes) {
    const tokens = tokenize(bytes);
    const groups = groupOperators(bytes, tokens);
    let ctm = [1,0,0,1,0,0];
    const stack = [];
    for (const g of groups) {
      if (g.opName === 'q') {
        stack.push([...ctm]);
      } else if (g.opName === 'Q') {
        if (stack.length) ctm = stack.pop();
      } else if (g.opName === 'cm') {
        const nums = (g.atoms || [])
          .filter(a => a.k === 'num')
          .map(a => parseFloat(a.v));
        if (nums.length === 6) ctm = matMul(nums, ctm);
      }
    }
    return ctm;
  }

  // ── Public: unified page rebuild ─────────────────────────────────────────
  //
  // Strategy (writer.html style)
  //   Ignore the old page stream's dialect completely, then write a standard
  //   replacement stream for this page only: white background plus regenerated
  //   text operators for every non-deleted line. Edited lines supply
  //   rebuiltOperatorGroups; unedited lines supply page-level rebuilt groups.
  //   No token-matching, no qpdf splice, no inherited Google Docs q/cm stack.

  // Return original bytes with every BT…ET range removed.
  // Inline images and all non-text operators are kept intact.
  function extractNonTextBytes(bytes) {
    const tokens = tokenize(bytes);
    const btEtRanges = [];
    let btStart = -1;

    for (const tok of tokens) {
      if (tok.kind === 'op' && tok.value === 'BT') {
        btStart = tok.start;
      } else if (tok.kind === 'op' && tok.value === 'ET' && btStart >= 0) {
        btEtRanges.push({ start: btStart, end: tok.end });
        btStart = -1;
      }
    }

    if (!btEtRanges.length) return bytes.slice();

    let total = 0, prev = 0;
    for (const r of btEtRanges) { total += r.start - prev; prev = r.end; }
    total += bytes.length - prev;

    const out = new Uint8Array(total);
    let outPos = 0; prev = 0;
    for (const r of btEtRanges) {
      const span = r.start - prev;
      if (span > 0) { out.set(bytes.subarray(prev, r.start), outPos); outPos += span; }
      prev = r.end;
    }
    if (prev < bytes.length) out.set(bytes.subarray(prev), outPos);
    return out;
  }

  function positiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  function pageSizeFromOptions(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const width = positiveNumber(opts.pageWidth, 612);
    const height = positiveNumber(opts.pageHeight, 792);
    return {
      width,
      height,
      fontResource: opts.fontResource || null,
      fontResources: opts.fontResources || null,
      fontCodecs: opts.fontCodecs || null
    };
  }

  function buildWhitePagePrefix(pageWidth, pageHeight) {
    return [
      '1 1 1 rg',
      `0 0 ${formatNum(pageWidth)} ${formatNum(pageHeight)} re`,
      'f',
      ''
    ].join('\n');
  }

  function redactionRectForLine(line) {
    const rect = line && line.__pdfRedactionRect ? line.__pdfRedactionRect : null;
    const left = Number(rect && rect.left);
    const top = Number(rect && rect.top);
    const width = Number(rect && rect.width);
    const height = Number(rect && rect.height);
    if (Number.isFinite(left) && Number.isFinite(top) && width > 0 && height > 0) {
      return { left, top, width, height };
    }
    const fallbackLeft = Number(line && line.left);
    const fallbackTop = Number(line && line.top);
    const fallbackWidth = Number(line && line.width);
    const fallbackHeight = Math.max(1, Number(line && line.height) || 12);
    if (!Number.isFinite(fallbackLeft) || !Number.isFinite(fallbackTop) || !(fallbackWidth > 0)) return null;
    const padX = Math.max(1, Math.min(4, fallbackHeight * 0.18));
    const padY = Math.max(0.5, Math.min(3, fallbackHeight * 0.14));
    return {
      left: fallbackLeft - padX,
      top: fallbackTop - padY,
      width: fallbackWidth + padX * 2,
      height: fallbackHeight + padY * 2
    };
  }

  function buildRedactionBlocks(lines, pageSize) {
    const pageHeight = Math.max(1, Number(pageSize && pageSize.height) || 792);
    const blocks = [];
    const pushRect = (rect) => {
      if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0)) return;
      const x = Number(rect.left);
      const y = pageHeight - Number(rect.top) - Number(rect.height);
      blocks.push(`q 0 0 0 rg ${formatNum(x)} ${formatNum(y)} ${formatNum(rect.width)} ${formatNum(rect.height)} re f Q`);
    };
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line) continue;
      // Partial redactions: the line keeps its unselected text; only the
      // selected character region gets blacked out.
      (Array.isArray(line.__pdfPartialRedactionRects) ? line.__pdfPartialRedactionRects : []).forEach(pushRect);
      if (line.__pdfRedactedTextbox !== true) continue;
      pushRect(redactionRectForLine(line));
    }
    return blocks.length ? blocks.join('\n') + '\n' : '';
  }

  function escapeLiteralText(value) {
    return String(value || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\\()]/g, ch => {
      switch (ch) {
        case '\\': return '\\\\';
        case '(': return '\\(';
        case ')': return '\\)';
        case '\b': return '\\b';
        case '\f': return '\\f';
        default: return '\\' + ch.charCodeAt(0).toString(8).padStart(3, '0');
      }
    }).replace(/\r\n?/g, '\n').replace(/\n/g, '\\n');
  }

  function escapeLiteralBytes(bytes) {
    let out = '';
    for (const b of bytes || []) {
      const code = Number(b) & 0xFF;
      if (code === 0x28) out += '\\(';
      else if (code === 0x29) out += '\\)';
      else if (code === 0x5C) out += '\\\\';
      else if (code >= 0x20 && code <= 0x7E) out += String.fromCharCode(code);
      else out += '\\' + code.toString(8).padStart(3, '0');
    }
    return out;
  }

  function parseCssColor(value) {
    const s = String(value || '').trim();
    let m = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (m) {
      let hex = m[1];
      if (hex.length === 3) hex = hex.split('').map(ch => ch + ch).join('');
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255
      ];
    }
    m = s.match(/^rgba?\(\s*([.\d]+)\s*,\s*([.\d]+)\s*,\s*([.\d]+)/i);
    if (m) {
      return [
        Math.max(0, Math.min(255, Number(m[1]) || 0)) / 255,
        Math.max(0, Math.min(255, Number(m[2]) || 0)) / 255,
        Math.max(0, Math.min(255, Number(m[3]) || 0)) / 255
      ];
    }
    return null;
  }

  function colorFromOps(ops) {
    const rgPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+rg\s*$/;
    const grayPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+g\s*$/;
    const flattened = [];
    for (const op of Array.isArray(ops) ? ops : []) {
      const text = String(op || '');
      if (text.indexOf('\n') >= 0) flattened.push(...text.split(/\r?\n/));
      else flattened.push(text);
    }
    let color = null;
    for (const op of flattened) {
      const text = String(op || '').trim();
      const rg = text.match(rgPattern);
      if (rg) {
        color = [Number(rg[1]) || 0, Number(rg[2]) || 0, Number(rg[3]) || 0];
        continue;
      }
      const gray = text.match(grayPattern);
      if (gray) {
        const g = Number(gray[1]) || 0;
        color = [g, g, g];
      }
    }
    return color;
  }

  function colorForLine(line, ops) {
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    return parseCssColor(run && run.color) || colorFromOps(ops) || [0, 0, 0];
  }

  function sameRgb(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    return Math.abs((Number(a[0]) || 0) - (Number(b[0]) || 0)) < 0.002
      && Math.abs((Number(a[1]) || 0) - (Number(b[1]) || 0)) < 0.002
      && Math.abs((Number(a[2]) || 0) - (Number(b[2]) || 0)) < 0.002;
  }

  function colorForRun(run, fallback) {
    const glyphs = Array.isArray(run && run.glyphPlacements) ? run.glyphPlacements : [];
    return parseCssColor(run && run.color)
      || parseCssColor(glyphs[0] && glyphs[0].color)
      || fallback
      || [0, 0, 0];
  }

  function colorOp(rgb) {
    const c = Array.isArray(rgb) ? rgb : [0, 0, 0];
    return `${formatNum(Math.max(0, Math.min(1, Number(c[0]) || 0)))} ${formatNum(Math.max(0, Math.min(1, Number(c[1]) || 0)))} ${formatNum(Math.max(0, Math.min(1, Number(c[2]) || 0)))} rg`;
  }

  function tmScale(nums) {
    const sx = Math.hypot(nums[0], nums[1]);
    const sy = Math.hypot(nums[2], nums[3]);
    if (!(sx > 0) || !(sy > 0)) return 1;
    if (Math.abs(sx - sy) > 1e-5) return 1;
    return sx;
  }

  function normalizeTextOperatorScale(ops) {
    const list = Array.isArray(ops) ? ops.slice() : [];
    const tmPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tm\s*$/;
    const tdPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+(Td|TD)\s*$/;
    const tfPattern = /^\/([^\s/()[\]<>%]+)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tf\s*$/;
    const showPattern = /(?:Tj|TJ|'|")\s*$/;

    let activeScale = 1;
    const pendingTf = [];
    const applyPendingTf = (scale) => {
      const s = Number(scale) || 1;
      while (pendingTf.length) {
        const idx = pendingTf.shift();
        const m = String(list[idx] || '').trim().match(tfPattern);
        if (m) list[idx] = `/${m[1]} ${formatNum((Number(m[2]) || 0) * s)} Tf`;
      }
    };

    for (let i = 0; i < list.length; i++) {
      const text = String(list[i] || '');
      const trimmed = text.trim();
      const tf = trimmed.match(tfPattern);
      if (tf) {
        pendingTf.push(i);
        continue;
      }

      const tm = trimmed.match(tmPattern);
      if (tm) {
        const nums = tm.slice(1).map(Number);
        const scale = tmScale(nums);
        applyPendingTf(scale);
        activeScale = scale || 1;
        if (Math.abs(activeScale - 1) > 1e-6) {
          list[i] = [
            nums[0] / activeScale,
            nums[1] / activeScale,
            nums[2] / activeScale,
            nums[3] / activeScale,
            nums[4],
            nums[5]
          ].map(formatNum).join(' ') + ' Tm';
        }
        continue;
      }

      const td = trimmed.match(tdPattern);
      if (td && Math.abs(activeScale - 1) > 1e-6) {
        list[i] = `${formatNum((Number(td[1]) || 0) * activeScale)} ${formatNum((Number(td[2]) || 0) * activeScale)} ${td[3]}`;
        continue;
      }

      if (showPattern.test(trimmed)) applyPendingTf(activeScale);
    }

    applyPendingTf(activeScale);
    return list;
  }

  function normalizeTextOperatorBlock(block) {
    const lines = String(block || '').split(/\r?\n/);
    return normalizeTextOperatorScale(lines).join('\n');
  }

  function committedRebuiltTextBlocks(line) {
    if (!line || line.__pdfLiteralTextWasEdited !== true) return null;
    const groups = Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups : [];
    if (!groups.length) return null;
    const hasBT = groups.some(op => String(op || '').trim() === 'BT');
    const hasET = groups.some(op => String(op || '').trim() === 'ET');
    if (!hasBT) return null;
    const out = groups.map(op => String(op || '')).filter(Boolean);
    if (!hasET) out.push('ET');
    return out;
  }

  function originalTextObjectBlocks(line) {
    if (!line || line.__pdfLiteralTextWasEdited === true) return null;
    const groups = Array.isArray(line.operatorGroups) ? line.operatorGroups : [];
    if (!groups.length) return null;
    const blocks = [];
    const seen = new Set();
    let current = [];
    const flush = () => {
      if (!current.length) return;
      const text = current.join('\n').trim();
      current = [];
      if (!text) return;
      const hasShow = /\b(?:T[Jj]|'|")\s*$/m.test(text);
      const hasPlacement = /\b(?:Tm|Td|TD|T\*)\b/.test(text);
      const hasFont = /\bTf\b/.test(text);
      if (!hasShow || (!hasPlacement && !hasFont)) return;
      let blockText = text;
      if (/\b2\s+Tr\b/.test(blockText) && !/\bw\b/.test(blockText)) {
        blockText = blockText.replace(/\b2\s+Tr\b/g, '2 Tr 0.4 w');
      }
      if (seen.has(blockText)) return;
      seen.add(blockText);
      blocks.push(blockText);
    };
    for (const raw of groups) {
      const parts = String(raw || '').split('\n').map(s => s.trim()).filter(Boolean);
      for (const part of parts) {
        if (part === 'BT') {
          flush();
          current = ['BT'];
          continue;
        }
        if (!current.length) current = ['BT'];
        current.push(part);
        if (part === 'ET') flush();
      }
    }
    flush();
    return blocks.length ? blocks : null;
  }

  function literalPlacementFromOps(ops) {
    const flattened = [];
    for (const op of Array.isArray(ops) ? ops : []) {
      const text = String(op || '');
      if (text.indexOf('\n') >= 0) flattened.push(...text.split(/\r?\n/));
      else flattened.push(text);
    }
    const normalized = normalizeTextOperatorScale(flattened);
    const tmPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tm\s*$/;
    const tdPattern = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+(Td|TD)\s*$/;
    const tfPattern = /^\/[^\s/()[\]<>%]+\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s+Tf\s*$/;
    const showPattern = /(?:Tj|TJ|'|")\s*$/;
    let fontSize = 12;
    let tm = null;
    let tx = 0;
    let ty = 0;
    let firstPlacement = null;
    for (const op of normalized) {
      const text = String(op || '').trim();
      if (text === 'BT' || text === 'ET') continue;
      const tf = text.match(tfPattern);
      if (tf) {
        fontSize = Math.max(1, Number(tf[1]) || fontSize);
        continue;
      }
      const tmMatch = text.match(tmPattern);
      if (tmMatch) {
        tm = tmMatch.slice(1).map(Number);
        tx = 0;
        ty = 0;
        continue;
      }
      const td = text.match(tdPattern);
      if (td) {
        tx += Number(td[1]) || 0;
        ty += Number(td[2]) || 0;
        continue;
      }
      if (tm && showPattern.test(text)) {
        firstPlacement = {
          fontSize,
          x: tm[4] + (tm[0] * tx) + (tm[2] * ty),
          y: tm[5] + (tm[1] * tx) + (tm[3] * ty)
        };
        break;
      }
    }
    return firstPlacement;
  }

  function fallbackPlacementForLine(line, pageSize) {
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const glyphs = (Array.isArray(line && line.glyphPlacements) && line.glyphPlacements.length)
      ? line.glyphPlacements
      : (Array.isArray(run && run.glyphPlacements) ? run.glyphPlacements : []);
    const glyph = glyphs.find(g => g && Array.isArray(g.matrix) && g.matrix.length >= 6);
    const fontSize = Math.max(1, Number(run && run.fontSize) || Math.max(12, Number(line && line.height) || 12));
    if (glyph) {
      return {
        fontSize,
        x: Number(glyph.matrix[4]) || 0,
        y: Number(glyph.matrix[5]) || 0
      };
    }
    // Prefer the run's captured rendering matrix — its translation components
    // are page-space coords that bake in any surrounding q/cm around the
    // original BT/ET (e.g. `q 1 0 0 1 238 1224 cm BT 0 0 Td …`, where
    // literalPlacementFromOps sees only Td and would otherwise drop the cm,
    // leaving y=0 in the rebuilt stream).
    const rm = run && Array.isArray(run.matrix) && run.matrix.length >= 6 ? run.matrix : null;
    if (rm && Number.isFinite(Number(rm[4])) && Number.isFinite(Number(rm[5]))) {
      const rx = Number(rm[4]);
      const ry = Number(rm[5]);
      if (rx !== 0 || ry !== 0) {
        return { fontSize, x: rx, y: ry };
      }
    }
    const x = Number(run && run.x);
    const y = Number(run && run.y);
    return {
      fontSize,
      x: Number.isFinite(x) ? x : (Number(line && line.left) || 0),
      y: Number.isFinite(y) ? (pageSize.height - y) : (pageSize.height - (Number(line && line.top) || 0) - fontSize * 0.78)
    };
  }

  function textForLiteralLine(line) {
    if (!line) return '';
    const hasEditedText = line.__pdfLiteralTextWasEdited === true
      || (line.__pdfLiteralTextWasEdited !== false
        && typeof line.rebuiltText === 'string'
        && Array.isArray(line.rebuiltOperatorGroups)
        && line.rebuiltOperatorGroups.length > 0);
    if (hasEditedText) return String(line.rebuiltText || line.text || '');

    const lineText = String(line.text || '');
    const runText = Array.isArray(line.runs)
      ? line.runs.map(run => String(run && run.text || '')).join('')
      : '';

    // Some detected textboxes can carry a shortened line.text while their
    // original glyph runs still contain the rest of the line. For unedited
    // text only, prefer the more complete source so literal Tj output does
    // not silently drop trailing characters.
    return runText.length > lineText.length ? runText : lineText;
  }

  function fontNameForLine(line, ops) {
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    if (run && typeof run.font === 'string' && run.font) return run.font.replace(/^\//, '');
    const groups = []
      .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : [])
      .concat(Array.isArray(line && line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups : [])
      .concat(Array.isArray(ops) ? ops : []);
    for (const block of groups) {
      const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
      if (m) return m[1];
    }
    return '';
  }

  function originalFontResourceNameForLine(line) {
    const groups = []
      .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : [])
      .concat(Array.isArray(line && line.__originalOperatorGroupsForRebuild) ? line.__originalOperatorGroupsForRebuild : []);
    for (const block of groups) {
      const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
      if (m) return m[1];
    }
    return '';
  }

  function originalFontResourceNameForRun(line, run) {
    const explicitRunFont = String(run && run.font || '').replace(/^\//, '');
    if (explicitRunFont && run && run.__pdfRunOverride) return explicitRunFont;
    const groups = []
      .concat(Array.isArray(run && run.operatorGroups) ? run.operatorGroups : [])
      .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : [])
      .concat(Array.isArray(line && line.__originalOperatorGroupsForRebuild) ? line.__originalOperatorGroupsForRebuild : []);
    for (const block of groups) {
      const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
      if (m) return m[1];
    }
    if (explicitRunFont) return explicitRunFont;
    return '';
  }

  function placementForRun(line, run, pageSize, fallback) {
    const glyphs = Array.isArray(run && run.glyphPlacements) && run.glyphPlacements.length
      ? run.glyphPlacements
      : [];
    const glyph = glyphs.find(g => g && Array.isArray(g.matrix) && g.matrix.length >= 6);
    const fontSize = Math.max(1, Number(run && run.fontSize) || Number(fallback && fallback.fontSize) || Number(line && line.height) || 12);
    if (glyph) {
      return {
        fontSize,
        x: Number(glyph.matrix[4]) || 0,
        y: Number(glyph.matrix[5]) || 0
      };
    }
    // See fallbackPlacementForLine — prefer the captured rendering matrix
    // so cm-baked placements (Td-only originals) survive the rebuild.
    const rm = run && Array.isArray(run.matrix) && run.matrix.length >= 6 ? run.matrix : null;
    if (rm && Number.isFinite(Number(rm[4])) && Number.isFinite(Number(rm[5]))) {
      const rx = Number(rm[4]);
      const ry = Number(rm[5]);
      if (rx !== 0 || ry !== 0) {
        return { fontSize, x: rx, y: ry };
      }
    }
    const x = Number(run && run.x);
    const y = Number(run && run.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { fontSize, x, y: pageSize.height - y };
    }
    return fallback || fallbackPlacementForLine(line, pageSize);
  }

  function runStyleKey(line, run, fallbackColor) {
    const fontName = originalFontResourceNameForRun(line, run) || String(run && run.font || '').replace(/^\//, '') || originalFontResourceNameForLine(line);
    const rgb = colorForRun(run, fallbackColor);
    return [
      fontName,
      rgb.map(v => Math.round((Number(v) || 0) * 1000)).join(','),
      Math.round((Number(run && run.fontSize) || 0) * 1000)
    ].join('|');
  }

  function buildStyledRunSegments(line, pageSize, fallbackPlacement, fallbackColor) {
    const runs = (Array.isArray(line && line.runs) ? line.runs : [])
      .filter(run => run && String(run.text || '').length);
    if (runs.length < 2) return null;
    const keys = runs.map(run => runStyleKey(line, run, fallbackColor));
    if (new Set(keys).size < 2) return null;

    const lineText = textForLiteralLine(line).replace(/\r\n?/g, '\n');
    if (!lineText || lineText.indexOf('\n') >= 0) return null;
    const runChars = runs.map(run => Array.from(String(run.text || '')));
    const segments = [];
    let runIndex = 0;
    let charIndex = 0;
    let lastSegment = null;
    let pendingLeadingSpace = '';

    const advanceRun = () => {
      while (runIndex < runChars.length && charIndex >= runChars[runIndex].length) {
        runIndex++;
        charIndex = 0;
      }
    };
    const nextRunForChar = (ch) => {
      advanceRun();
      for (let ri = runIndex; ri < runChars.length; ri++) {
        const start = ri === runIndex ? charIndex : 0;
        for (let ci = start; ci < runChars[ri].length; ci++) {
          if (/\s/.test(runChars[ri][ci])) continue;
          if (runChars[ri][ci] === ch) {
            runIndex = ri;
            charIndex = ci + 1;
            return runs[ri];
          }
          runIndex = ri;
          charIndex = ci + 1;
          return runs[ri];
        }
      }
      return runs[Math.min(runIndex, runs.length - 1)] || null;
    };

    for (const ch of Array.from(lineText)) {
      if (/\s/.test(ch)) {
        if (lastSegment) lastSegment.text += ch;
        else pendingLeadingSpace += ch;
        continue;
      }
      const run = nextRunForChar(ch);
      if (!run) continue;
      const key = runStyleKey(line, run, fallbackColor);
      let seg = lastSegment && lastSegment.key === key ? lastSegment : null;
      if (!seg) {
        seg = {
          key,
          run,
          text: '',
          color: colorForRun(run, fallbackColor),
          fontName: originalFontResourceNameForRun(line, run) || originalFontResourceNameForLine(line),
          placement: placementForRun(line, run, pageSize, fallbackPlacement)
        };
        segments.push(seg);
        lastSegment = seg;
      }
      if (pendingLeadingSpace) {
        seg.text += pendingLeadingSpace;
        pendingLeadingSpace = '';
      }
      seg.text += ch;
    }
    if (pendingLeadingSpace && lastSegment) lastSegment.text += pendingLeadingSpace;
    return segments.length > 1 ? segments : null;
  }

  function buildPositionedRunSegments(line, pageSize, fallbackPlacement, fallbackColor) {
    const runs = (Array.isArray(line && line.runs) ? line.runs : [])
      .filter(run => run && String(run.text || '').length);
    if (runs.length < 2) return null;

    // Some collectors attach the same source show operator to multiple visual
    // runs. Emitting each run independently would replay the same PDF text more
    // than once, causing overlapping duplicated lines in saved output.
    const seenShowOps = new Set();
    let duplicateSourceShowOp = false;
    for (const run of runs) {
      const op = extractOriginalShowOp(run);
      if (!op) continue;
      if (seenShowOps.has(op)) {
        duplicateSourceShowOp = true;
        break;
      }
      seenShowOps.add(op);
    }

    const lineText = textForLiteralLine(line).replace(/\r\n?/g, '\n');
    if (duplicateSourceShowOp && seenShowOps.size === 1 && lineText && lineText.indexOf('\n') < 0) {
      const joined = runs.map(run => String(run && run.text || '')).join('');
      const compactLine = lineText.replace(/\s+/g, '');
      const compactJoined = joined.replace(/\s+/g, '');
      if (compactLine && compactLine === compactJoined) {
        const firstRun = runs[0];
        const originalShowOp = extractOriginalShowOp(firstRun);
        return [{
          run: firstRun,
          text: lineText,
          noReplayOriginal: true,
          originalShowOp,
          color: colorForRun(firstRun, fallbackColor),
          fontName: originalFontResourceNameForRun(line, firstRun) || originalFontResourceNameForLine(line),
          placement: placementForRun(line, firstRun, pageSize, fallbackPlacement)
        }];
      }
    }
    if (duplicateSourceShowOp) return null;

    if (lineText && lineText.indexOf('\n') < 0) {
      const joined = runs.map(run => String(run && run.text || '')).join('');
      const compactLine = lineText.replace(/\s+/g, '');
      const compactJoined = joined.replace(/\s+/g, '');
      if (compactLine && compactJoined.length > compactLine.length * 1.35) return null;
    }

    const segments = [];
    for (const run of runs) {
      const text = String(run.text || '');
      if (!text.length) continue;
      segments.push({
        run,
        text,
        color: colorForRun(run, fallbackColor),
        fontName: originalFontResourceNameForRun(line, run) || originalFontResourceNameForLine(line),
        placement: placementForRun(line, run, pageSize, fallbackPlacement)
      });
    }
    return segments.length > 1 ? segments : null;
  }

  function buildSingleAnchorSegmentForEditedAlignedLine(line, pageSize, fallbackPlacement, fallbackColor) {
    const text = textForLiteralLine(line).replace(/\r\n?/g, '\n');
    if (!text || text.indexOf('\n') >= 0) return null;
    const runs = (Array.isArray(line && line.runs) ? line.runs : [])
      .filter(run => run && String(run.text || '').length);
    if (!runs.length) return null;
    const firstRun = runs[0];
    return [{
      run: firstRun,
      text,
      color: colorForRun(firstRun, fallbackColor),
      fontName: originalFontResourceNameForRun(line, firstRun) || originalFontResourceNameForLine(line),
      placement: placementForRun(line, firstRun, pageSize, fallbackPlacement)
    }];
  }

  function replacementFontNameForLine(line) {
    const overrides = Array.isArray(line && line.__pdfRunOverrides) ? line.__pdfRunOverrides : [];
    for (const run of overrides) {
      if (run && run.fontChanged) {
        const n = String(run.fontDisplayName || run.font || run.__rebuiltCssFontFamily || '')
          .split(',')[0].trim().replace(/^["']|["']$/g, '').trim();
        if (n) return n;
      }
    }
    const runs = Array.isArray(line && line.runs) ? line.runs : [];
    for (const run of runs) {
      if (run && run.__pdfRunOverride) {
        const n = String(run.fontDisplayName || run.font || run.__rebuiltCssFontFamily || '')
          .split(',')[0].trim().replace(/^["']|["']$/g, '').trim();
        if (n) return n;
      }
    }
    return '';
  }

  function fontResourceNameForLine(line, ops, fontFamilySlotMap) {
    const name = fontNameForLine(line, ops).replace(/^[A-Z]{6}\+/, '').toLowerCase();
    const bold = /bold|black|heavy|semibold|demibold|medium|[-_]bd\b/.test(name);
    const italic = /italic|oblique|[-_]it\b/.test(name);
    const variantOffset = (bold && italic) ? 4 : bold ? 2 : italic ? 3 : 1;
    if (fontFamilySlotMap && typeof fontFamilySlotMap === 'object') {
      const replacementName = replacementFontNameForLine(line);
      if (replacementName) {
        const slot = fontFamilySlotMap[replacementName.toLowerCase()];
        if (typeof slot === 'number') return `KP${slot * 4 + variantOffset}`;
      }
    }
    if (bold && italic) return 'KP4';
    if (bold) return 'KP2';
    if (italic) return 'KP3';
    return 'KP1';
  }

  function lineRequestsReplacementFont(line) {
    if (!line || line.__pdfDeletedTextbox) return false;
    const overrides = Array.isArray(line.__pdfRunOverrides) ? line.__pdfRunOverrides : [];
    if (overrides.some(run => run && run.fontChanged)) return true;
    const runs = Array.isArray(line.runs) ? line.runs : [];
    return runs.some(run => run && (run.__pdfRunOverride || run.__rebuiltFontVisualOnly));
  }

  function isAsciiEnglishText(text) {
    const value = String(text || '');
    return /^[\x09\x0A\x0D\x20-\x7E]*$/.test(value);
  }

  function lineUsesSubsetOrCustomEncoding(codec) {
    if (!codec) return true;
    const baseName = String(codec.baseName || '');
    if (/^[A-Z]{6}\+/.test(baseName)) return true;
    if (Number(codec.bytesPerChar) > 1 || codec.isComposite) return true;
    const encoding = String(codec.encoding || '');
    if (encoding && !/WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding)) return true;
    return false;
  }

  function textChangedForSave(line, text) {
    if (!line) return false;
    if (line.__pdfLiteralTextWasEdited === true) return true;
    const original = String((line && line.__originalTextForRebuild) || '');
    if (!original) return false;
    return normalizeVisibleText(original) !== normalizeVisibleText(text);
  }

  function shouldForceReplacementForEditedEnglish(line, text, codec, alignMode, fontResource) {
    if (!line || line.__pdfDeletedTextbox) return false;
    const value = String(text || '');
    const changed = textChangedForSave(line, value);
    if (!changed && !lineRequestsReplacementFont(line)) return false;
    if (lineRequestsReplacementFont(line)) return true;
    if (!isAsciiEnglishText(value)) return true;
    if (lineUsesSubsetOrCustomEncoding(codec)) return true;
    if (value.includes('\n') || line.__pdfHasHardLineBreaks) return true;
    if (alignMode === 'justify') return true;
    const original = String((line && line.__originalTextForRebuild) || '');
    if (original && Math.abs(value.length - original.length) > Math.max(3, original.length * 0.15)) return true;
    const target = targetLineWidth(line, value);
    if (target > 0) {
      const size = Number((Array.isArray(line.runs) && line.runs[0] && line.runs[0].fontSize) || line.height) || 12;
      const natural = measuredLiteralWidth(line, value, size, fontResource || null);
      if (natural > target * 0.98) return true;
    }
    return false;
  }

  function encodeWithFontCodec(text, codec) {
    if (!codec || !codec.reverse || !codec.bytesPerChar) return null;
    const bytes = [];
    for (const ch of Array.from(String(text || ''))) {
      const code = codec.reverse[ch];
      if (!Number.isFinite(Number(code))) return null;
      for (let shift = (codec.bytesPerChar - 1) * 8; shift >= 0; shift -= 8) {
        bytes.push((Number(code) >> shift) & 0xFF);
      }
    }
    return bytes;
  }

  const WIN_ANSI_EXTRA = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84,
    0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88,
    0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C,
    0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93,
    0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
    0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B,
    0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
  };

  function encodeWinAnsiText(text) {
    const bytes = [];
    for (const ch of Array.from(String(text || ''))) {
      const code = ch.codePointAt(0);
      if (code >= 0x20 && code <= 0x7E) {
        bytes.push(code);
      } else if (code >= 0xA0 && code <= 0xFF) {
        bytes.push(code);
      } else if (Object.prototype.hasOwnProperty.call(WIN_ANSI_EXTRA, code)) {
        bytes.push(WIN_ANSI_EXTRA[code]);
      } else if (code === 0x09 || code === 0x0A || code === 0x0D) {
        bytes.push(code);
      } else {
        return null;
      }
    }
    return bytes;
  }

  function encodeCharWithFontCodec(ch, codec) {
    if (!codec || !codec.reverse || !codec.bytesPerChar) return null;
    const code = codec.reverse[ch];
    if (!Number.isFinite(Number(code))) return null;
    const bytes = [];
    for (let shift = (codec.bytesPerChar - 1) * 8; shift >= 0; shift -= 8) {
      bytes.push((Number(code) >> shift) & 0xFF);
    }
    return bytes;
  }

  function splitTextByFontCodec(text, codec, originalFontName, fallbackFontName) {
    if (!codec || !originalFontName || !fallbackFontName) return null;
    const out = [];
    const push = (useOriginal, ch, encoded) => {
      const last = out[out.length - 1];
      if (last && last.useOriginal === useOriginal) {
        last.text += ch;
        if (encoded) last.encoded.push(...encoded);
      } else {
        out.push({
          useOriginal,
          fontName: useOriginal ? originalFontName : fallbackFontName,
          text: ch,
          encoded: encoded ? encoded.slice() : []
        });
      }
    };
    let sawOriginal = false;
    let sawFallback = false;
    for (const ch of Array.from(String(text || ''))) {
      const encoded = encodeCharWithFontCodec(ch, codec);
      if (encoded) {
        sawOriginal = true;
        push(true, ch, encoded);
      } else {
        sawFallback = true;
        push(false, ch, null);
      }
    }
    return sawOriginal && sawFallback ? out : null;
  }

  function widthFromFontResource(fontResource, code) {
    const metrics = fontResource && fontResource.metrics;
    const simple = fontResource && Array.isArray(fontResource.simpleWidths) ? fontResource.simpleWidths : null;
    if (simple && code >= 32 && code <= 255) {
      const width = Number(simple[code - 32]);
      if (Number.isFinite(width) && width > 0) return width;
    }
    const ranges = Array.isArray(metrics && metrics.widths) ? metrics.widths : [];
    for (let i = 0; i < ranges.length; i += 2) {
      const start = Number(ranges[i]);
      const arr = Array.isArray(ranges[i + 1]) ? ranges[i + 1] : null;
      if (!Number.isFinite(start) || !arr) continue;
      const idx = code - start;
      if (idx >= 0 && idx < arr.length) {
        const width = Number(arr[idx]);
        if (Number.isFinite(width) && width > 0) return width;
      }
    }
    return Number(metrics && metrics.defaultWidth) || 500;
  }

  function roughCharWidth(code) {
    if (code === 32) return 260;
    if (code >= 48 && code <= 57) return 540;
    if (code >= 65 && code <= 90) return /[MW]/.test(String.fromCharCode(code)) ? 820 : 640;
    if (code >= 97 && code <= 122) return /[mw]/.test(String.fromCharCode(code)) ? 760 : /[iljtfr]/.test(String.fromCharCode(code)) ? 280 : 520;
    if (/[.,:;!|]/.test(String.fromCharCode(code))) return 250;
    if (/[-_()[\]{}]/.test(String.fromCharCode(code))) return 340;
    return 500;
  }

  function naturalLiteralWidth(text, fontSize, fontResource) {
    const size = Math.max(1, Number(fontSize) || 12);
    let total = 0;
    for (const ch of String(text || '')) {
      const code = ch.charCodeAt(0);
      const width = fontResource ? widthFromFontResource(fontResource, code) : roughCharWidth(code);
      total += (Number(width) || 500) * size / 1000;
    }
    return total;
  }

  function cssFontFamilyForLine(line) {
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const name = (run && (run.fontDisplayName || run.font)) || fontNameForLine(line, []) || 'sans-serif';
    const escaped = String(name).replace(/["\\]/g, '\\$&');
    return `"${escaped}", sans-serif`;
  }

  function measuredLiteralWidth(line, text, fontSize, fontResource) {
    if (fontResource) return naturalLiteralWidth(text, fontSize, fontResource);
    if (typeof document !== 'undefined') {
      try {
        const canvas = measuredLiteralWidth._canvas || (measuredLiteralWidth._canvas = document.createElement('canvas'));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.font = `${Math.max(1, Number(fontSize) || 12)}px ${cssFontFamilyForLine(line)}`;
          const measured = ctx.measureText(String(text || '')).width || 0;
          if (measured > 0) return measured;
        }
      } catch (_) {}
    }
    return naturalLiteralWidth(text, fontSize, fontResource);
  }

  function targetLineWidth(line, text) {
    const explicit = Number(line && line.__pdfFitWidth);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    const width = Number(line && line.width);
    if (Number.isFinite(width) && width > 0) return width;
    const runs = Array.isArray(line && line.runs) ? line.runs : [];
    if (runs.length > 1) {
      let min = Infinity;
      let max = -Infinity;
      for (const run of runs) {
        const x = Number(run && run.x);
        const w = Number(run && run.width);
        if (!Number.isFinite(x)) continue;
        min = Math.min(min, x);
        max = Math.max(max, x + (Number.isFinite(w) && w > 0 ? w : 0));
      }
      if (Number.isFinite(min) && Number.isFinite(max) && max > min) return max - min;
    }
    return 0;
  }

  function wordSpacingForLine(line, text, fontSize, fontResource) {
    const str = String(text || '');
    const spaceCount = (str.match(/ /g) || []).length;
    if (!spaceCount) return 0;
    if (spaceCount < 2 && str.length < 24) return 0;
    const target = targetLineWidth(line, text);
    if (!(target > 0)) return 0;
    const natural = measuredLiteralWidth(line, text, fontSize, fontResource);
    if (!(natural > 0)) return 0;
    const tw = (target - natural) / spaceCount;
    if (!Number.isFinite(tw) || tw <= 0) return 0;
    const limit = Math.min(4, Math.max(1, Number(fontSize) || 12) * 0.28);
    return Math.min(limit, tw);
  }

  function horizontalScaleForLine(line, text, fontSize, fontResource) {
    // A deliberate font replacement should use that font's natural metrics.
    // Fitting it back to the old PDF line width makes the new font look
    // horizontally squeezed and is visibly worse than the edit-mode preview.
    if (lineRequestsReplacementFont(line)) return 100;
    const target = targetLineWidth(line, text);
    if (!(target > 0)) return 100;
    const natural = measuredLiteralWidth(line, text, fontSize, fontResource);
    if (!(natural > 0) || natural <= target * 1.005) return 100;
    const pct = Math.max(70, Math.min(100, target / natural * 100));
    return Number.isFinite(pct) ? pct : 100;
  }

  function lineUsesExplicitTJSpacing(line, ops) {
    const groups = []
      .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : [])
      .concat(Array.isArray(line && line.__originalOperatorGroupsForRebuild) ? line.__originalOperatorGroupsForRebuild : [])
      .concat(Array.isArray(ops) ? ops : []);
    return groups.some(block => {
      const text = String(block || '').trim();
      if (!/\bTJ\s*$/.test(text)) return false;
      const body = (text.match(/\[(.*)\]\s*TJ\s*$/s) || [])[1] || '';
      let priorTokenEndedWithSpace = false;
      let i = 0;
      while (i < body.length) {
        const ch = body[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '(') {
          let endedWithSpace = false;
          i++;
          let depth = 1;
          while (i < body.length && depth > 0) {
            if (body[i] === '\\') { i += 2; continue; }
            if (body[i] === '(') depth++;
            else if (body[i] === ')') depth--;
            else if (depth === 1) endedWithSpace = body[i] === ' ';
            i++;
          }
          priorTokenEndedWithSpace = endedWithSpace;
          continue;
        }
        if (ch === '<') {
          const end = body.indexOf('>', i + 1);
          const hex = end >= 0 ? body.slice(i + 1, end).replace(/\s+/g, '') : '';
          priorTokenEndedWithSpace = /(?:20|0020)$/i.test(hex);
          i = end >= 0 ? end + 1 : body.length;
          continue;
        }
        const m = body.slice(i).match(/^-?\d*\.?\d+(?:[eE][+-]?\d+)?/);
        if (m) {
          const n = Number(m[0]) || 0;
          if (priorTokenEndedWithSpace && n <= -20) return true;
          priorTokenEndedWithSpace = false;
          i += m[0].length;
          continue;
        }
        priorTokenEndedWithSpace = false;
        i++;
      }
      return false;
    });
  }

  function lineShouldJustify(line, ops, text) {
    const align = String((line && (line.__pdfTextAlign || line.alignment)) || '').toLowerCase();
    const spaceCount = (String(text || '').match(/ /g) || []).length;
    if (spaceCount < 2) return false;
    // Edit-time marks the last line of a paragraph as non-justified; respect
    // that flag at save time so trailing/short lines aren't artificially
    // word-spaced. Newly-added lines that lack the flag fall back to a
    // natural-width heuristic below.
    if (align === 'justify' && line && line.__pdfForceJustify === true) {
      return targetLineWidth(line, text) > 0;
    }
    if (align === 'justify') {
      const target = targetLineWidth(line, text);
      return target > 0;
    }
    if (line && (line.__pdfIsLastLineInParagraph === true || line.__pdfSkipJustify === true)) return false;
    return lineUsesExplicitTJSpacing(line, ops);
  }

  function justifiedWordSpacingForLine(line, text, fontSize, fontResource) {
    const str = String(text || '').trim().replace(/\s+/g, ' ');
    const spaceCount = (str.match(/ /g) || []).length;
    if (spaceCount < 1) return 0;
    const target = targetLineWidth(line, str);
    if (!(target > 0)) return 0;
    const natural = measuredLiteralWidth(line, str, fontSize, fontResource);
    const extra = (target - natural) / spaceCount;
    if (!Number.isFinite(extra) || extra <= 0) return 0;
    return Math.min(Math.max(1, Number(fontSize) || 12) * 0.75, extra);
  }

  function alignmentDeltaForLine(line, text, fontSize, fontResource) {
    const explicitAlign = line && typeof line.__pdfTextAlign === 'string'
      ? String(line.__pdfTextAlign).toLowerCase()
      : '';
    if (explicitAlign !== 'center' && explicitAlign !== 'right') return 0;
    // The standardized writer starts from the original line placement. For
    // centered/right edited text, preserve that anchor by applying only the
    // width change. This avoids double-applying a paragraph fit width to PDF
    // lines whose original Tm was already centered/right-aligned.
    const oldText = String((line && line.__originalTextForRebuild) || '');
    const newText = String(text || '');
    const measured = measuredLiteralWidth(line, newText, fontSize, fontResource);
    if (!(measured > 0)) return 0;
    const oldMeasured = oldText
      ? measuredLiteralWidth(line, oldText, fontSize, fontResource)
      : (Number(line && line.width) || Number(line && line.__pdfFitWidth) || 0);
    if (!(oldMeasured > 0)) return 0;
    const delta = oldMeasured - measured;
    if (!Number.isFinite(delta)) return 0;
    return explicitAlign === 'center' ? delta / 2 : delta;
  }

  function buildLiteralShowOp(text, encoded, codec, extraWordSpacing, fontSize) {
    const source = String(text || '');
    const kern = Number(extraWordSpacing) > 0 && Number(fontSize) > 0
      ? -Number(extraWordSpacing) * 1000 / Number(fontSize)
      : 0;
    const bytesFor = (value) => {
      if (encoded && codec) return encodeWithFontCodec(value, codec);
      if (encoded) return encodeWinAnsiText(value);
      return null;
    };
    if (!(kern < -0.001)) {
      return `(${encoded ? escapeLiteralBytes(encoded) : escapeLiteralText(source)}) Tj`;
    }
    const parts = [];
    let buf = '';
    const chars = Array.from(source);
    for (let i = 0; i < chars.length; i++) {
      buf += chars[i];
      if (chars[i] === ' ' && i < chars.length - 1) {
        if (encoded) {
          const seg = bytesFor(buf);
          parts.push(`(${escapeLiteralBytes(seg || [])})`);
        } else {
          parts.push(`(${escapeLiteralText(buf)})`);
        }
        parts.push(formatNum(kern));
        buf = '';
      }
    }
    if (buf) {
      if (encoded) {
        const seg = bytesFor(buf);
        parts.push(`(${escapeLiteralBytes(seg || [])})`);
      } else {
        parts.push(`(${escapeLiteralText(buf)})`);
      }
    }
    return `[${parts.join(' ')}] TJ`;
  }

  function extractOriginalShowOp(run) {
    const groups = Array.isArray(run && run.operatorGroups) ? run.operatorGroups : [];
    const showRe = /\bT[Jj"']\s*$/;
    for (const op of groups) {
      const lines = String(op || '').split('\n');
      for (const ln of lines) {
        if (showRe.test(ln.trim())) return ln.trim();
      }
    }
    return null;
  }

  function canReplayOriginalShowOp(codec) {
    // Composite CID subset fonts often need ToUnicode to extract Latin text,
    // but replaying their raw glyph ids in a regenerated stream can render the
    // subset glyph codes visibly instead of the intended Unicode text.
    return !!(codec && Number(codec.bytesPerChar) === 1);
  }

  function canReencodeWithCodec(codec) {
    // Re-encoding through a codec's reverse map (Unicode → byte sequence) is
    // safe regardless of bytesPerChar — for multi-byte composite (Type0/CID)
    // fonts we produce hex CIDs, not raw glyph ids. This is the path edited
    // text takes; without it Type0 fonts get emitted as ASCII literals against
    // an Identity-H encoding and render as blanks.
    return !!(codec && codec.reverse && Number(codec.bytesPerChar) >= 1);
  }

  function normalizedFontFamilyKey(name) {
    return String(name || '')
      .replace(/^[A-Z]{6}\+/, '')
      .replace(/^\/+/, '')
      .replace(/[-_\s]?(bolditalic|bold-italic|italic|oblique|regular|bold|black|heavy|semibold|demibold|medium)$/i, '')
      .toLowerCase();
  }

  function compatibleSimpleOriginalFontName(preferredFontName, fontCodecs) {
    if (!preferredFontName || !fontCodecs) return '';
    const preferredCodec = fontCodecs[preferredFontName];
    const preferredKey = normalizedFontFamilyKey((preferredCodec && preferredCodec.baseName) || preferredFontName);
    if (!preferredKey) return '';
    for (const [name, codec] of Object.entries(fontCodecs)) {
      if (!canReplayOriginalShowOp(codec)) continue;
      const key = normalizedFontFamilyKey((codec && codec.baseName) || name);
      if (key && key === preferredKey) return name;
    }
    return '';
  }

  function buildLiteralLineOps(line, ops, pageSize) {
    if (!line || line.__pdfDeletedTextbox) return [];
    const text = textForLiteralLine(line).replace(/\r\n?/g, '\n');
    if (!text.length) return [];
    const literalLines = text.split('\n');
    const forceReplacementFont = lineRequestsReplacementFont(line);
    // If ops contain multi-line strings (from buildUnEditedPerWordOps), their Tm
    // has page-space scale baked in (e.g. "240 0 0 -240 x y Tm"). normalizeTextOperatorScale
    // would inflate the Tf to 24000pt (wrong). Use fallbackPlacementForLine which
    // uses run.fontSize (CSS visual size) — correct in identity-CTM output space.
    const opsHaveScaledTm = ops.some(op => String(op || '').includes('\n'));
    const placement = (!forceReplacementFont && !opsHaveScaledTm && literalPlacementFromOps(ops)) || fallbackPlacementForLine(line, pageSize);
    const parts = [];
    const lineHeight = effectiveLineAdvanceForLine(line, placement.fontSize);
    const baseColor = colorForLine(line, ops);
    const lineColorOp = colorOp(baseColor);
    const originalFontName = originalFontResourceNameForLine(line);
    const fontCodecs = pageSize && pageSize.fontCodecs;
    const fallbackFontName = fontResourceNameForLine(line, ops, pageSize && pageSize.fontFamilySlotMap);
    const fontResources = pageSize && pageSize.fontResources;
    const fontResource = (fontResources && fontResources[fallbackFontName]) || (pageSize && pageSize.fontResource);
    const emitText = (t, itemPlacement, color, preferredOriginalFontName, forcePlain, alignmentDx) => {
      // Always try the original font codec first, even if the line carries a
      // forceReplacementFont flag — for pure text edits (e.g. test123→test12)
      // the original font can still encode the new text, and we want save
      // output to match the no-edit rebuild output byte-for-byte (same /F4 +
      // hex glyphs). Only fall back to the /KP1 replacement font when the
      // original codec can't encode some character in the edited text.
      const rawCodec = preferredOriginalFontName && fontCodecs ? fontCodecs[preferredOriginalFontName] : null;
      const canUseOriginalCodec = canReencodeWithCodec(rawCodec);
      const compatibleFontName = !canUseOriginalCodec
        ? compatibleSimpleOriginalFontName(preferredOriginalFontName, fontCodecs)
        : '';
      const effectiveOriginalFontName = compatibleFontName || preferredOriginalFontName;
      const codec = compatibleFontName
        ? fontCodecs[compatibleFontName]
        : (canUseOriginalCodec ? rawCodec : null);
      const forceEditedReplacement = shouldForceReplacementForEditedEnglish(line, t, rawCodec, alignMode, fontResource);
      const encoded = forceEditedReplacement ? null : encodeWithFontCodec(t, codec);
      const useOriginal = !forceEditedReplacement && encoded && encoded.length;
      const fallbackEncoded = !useOriginal ? encodeWinAnsiText(t) : null;
      const fontName = useOriginal ? effectiveOriginalFontName : fallbackFontName;
      const justify = !forcePlain && lineShouldJustify(line, ops, t);
      const justifyWordSpacing = justify ? justifiedWordSpacingForLine(line, t, itemPlacement.fontSize, useOriginal ? null : fontResource) : 0;
      const tw = forcePlain || useOriginal || justify || lineRequestsReplacementFont(line)
        ? 0
        : wordSpacingForLine(line, t, itemPlacement.fontSize, fontResource);
      const tz = !useOriginal && !justify
        ? horizontalScaleForLine(line, t, itemPlacement.fontSize, fontResource)
        : 100;
      const dx = Number(alignmentDx) || 0;
      const mixedFontSegments = !useOriginal && !forceEditedReplacement
        ? splitTextByFontCodec(t, codec, effectiveOriginalFontName, fallbackFontName)
        : null;
      if (mixedFontSegments && mixedFontSegments.length) {
        parts.push(
          colorOp(color || baseColor),
          '0 Tc',
          `1 0 0 1 ${formatNum(itemPlacement.x + dx)} ${formatNum(itemPlacement.y)} Tm`,
          `${formatNum(justify ? 0 : tw)} Tw`,
          `${formatNum(tz)} Tz`,
          '0 Ts',
          '0 Tr'
        );
        for (let i = 0; i < mixedFontSegments.length; i++) {
          const seg = mixedFontSegments[i];
          parts.push(`/${seg.fontName || 'KP1'} ${formatNum(itemPlacement.fontSize)} Tf`);
          parts.push(buildLiteralShowOp(
            seg.text,
            seg.useOriginal ? seg.encoded : null,
            seg.useOriginal ? codec : null,
            justify ? justifyWordSpacing : 0,
            itemPlacement.fontSize
          ));
          if (i < mixedFontSegments.length - 1) {
            const advance = measuredLiteralWidth(
              line,
              seg.text,
              itemPlacement.fontSize,
              seg.useOriginal ? null : fontResource
            );
            if (advance > 0) parts.push(`${formatNum(advance)} 0 Td`);
          }
        }
        return;
      }
      parts.push(
        colorOp(color || baseColor),
        `/${fontName || 'KP1'} ${formatNum(itemPlacement.fontSize)} Tf`,
        '0 Tc',
        `1 0 0 1 ${formatNum(itemPlacement.x + dx)} ${formatNum(itemPlacement.y)} Tm`,
        `${formatNum(tw)} Tw`,
        `${formatNum(tz)} Tz`,
        '0 Ts',
        '0 Tr',
        buildLiteralShowOp(t, useOriginal ? encoded : fallbackEncoded, useOriginal ? codec : null, justifyWordSpacing, itemPlacement.fontSize)
      );
    };

    const alignMode = String((line && (line.__pdfTextAlign || line.alignment)) || '').toLowerCase();
    const isEditedLiteral = line && line.__pdfLiteralTextWasEdited === true;
    if (literalLines.length > 1) {
      for (let i = 0; i < literalLines.length; i++) {
        const t = literalLines[i];
        if (!t.length) continue;
        const linePlacement = Object.assign({}, placement, { y: placement.y - i * lineHeight });
        const isManualLastLine = i === literalLines.length - 1;
        const dx = alignmentDeltaForLine(line, t, linePlacement.fontSize, fontResource);
        emitText(t, linePlacement, baseColor, originalFontName, isManualLastLine, dx);
      }
      return parts;
    }

    // When an explicit non-left alignment is present, skip the unedited
    // original-show-op replay paths — those preserve the original Tm/TJ and
    // only nudge by dx, which silently drops justify word-spacing and gets
    // center/right wrong when the original wasn't already centered/right.
    // Go through emitText so the new alignment is actually applied.
    const hasExplicitNonLeftAlign = alignMode === 'center' || alignMode === 'right' || alignMode === 'justify';
    const positionedSegments = forceReplacementFont ? null : (isEditedLiteral
      ? ((alignMode === 'center' || alignMode === 'right')
        ? buildSingleAnchorSegmentForEditedAlignedLine(line, pageSize, placement, baseColor)
        : null)
      : buildPositionedRunSegments(line, pageSize, placement, baseColor));
    if (positionedSegments && !lineShouldJustify(line, ops, text)) {
      const positionedDx = isEditedLiteral
        ? alignmentDeltaForLine(line, text, placement.fontSize, fontResource)
        : 0;
      for (const seg of positionedSegments) {
        if (!seg || !String(seg.text || '').length) continue;
        // For unedited CID runs, reuse the original show operator to preserve TJ kern values
        if (!forceReplacementFont && !isEditedLiteral && !hasExplicitNonLeftAlign && seg.run) {
          const segFontName = seg.fontName || originalFontName;
          const segCodec = segFontName && fontCodecs ? fontCodecs[segFontName] : null;
          const origShowOp = canReplayOriginalShowOp(segCodec)
            ? (seg.originalShowOp || (!seg.noReplayOriginal ? extractOriginalShowOp(seg.run) : null))
            : null;
          if (origShowOp) {
            const segP = seg.placement || placement;
            const dx = Number(positionedDx) || 0;
            parts.push(
              colorOp(seg.color || baseColor),
              `/${segFontName} ${formatNum(segP.fontSize)} Tf`,
              '0 Tc',
              `1 0 0 1 ${formatNum(segP.x + dx)} ${formatNum(segP.y)} Tm`,
              '0 Tw', '100 Tz', '0 Ts', '0 Tr',
              origShowOp
            );
            continue;
          }
        }
        emitText(seg.text, seg.placement || placement, seg.color || baseColor, seg.fontName || originalFontName, true, positionedDx);
      }
      return parts;
    }

    const styledSegments = forceReplacementFont ? null : buildStyledRunSegments(line, pageSize, placement, baseColor);
    if (styledSegments && !lineShouldJustify(line, ops, text)) {
      const styledDx = alignmentDeltaForLine(line, text, placement.fontSize, fontResource);
      for (const seg of styledSegments) {
        if (!seg || !String(seg.text || '').length) continue;
        emitText(seg.text, seg.placement || placement, seg.color || baseColor, seg.fontName || originalFontName, true, styledDx);
      }
      return parts;
    }

    // For unedited single-run CID lines, use original show op to preserve TJ kern values.
    // Skip this fast path when an explicit non-left alignment is set — see emitText
    // above; we need a fresh re-layout to actually apply center/right/justify.
    if (!forceReplacementFont && !isEditedLiteral && !hasExplicitNonLeftAlign && literalLines.length === 1 && originalFontName) {
      const singleRun = Array.isArray(line.runs) && line.runs.length === 1 ? line.runs[0] : null;
      const singleCodec = originalFontName && fontCodecs ? fontCodecs[originalFontName] : null;
      const origShowOp = singleRun && canReplayOriginalShowOp(singleCodec) ? extractOriginalShowOp(singleRun) : null;
      if (origShowOp) {
        const dx = alignmentDeltaForLine(line, literalLines[0], placement.fontSize, fontResource);
        parts.push(
          colorOp(baseColor),
          `/${originalFontName} ${formatNum(placement.fontSize)} Tf`,
          '0 Tc',
          `1 0 0 1 ${formatNum(placement.x + (Number(dx) || 0))} ${formatNum(placement.y)} Tm`,
          '0 Tw', '100 Tz', '0 Ts', '0 Tr',
          origShowOp
        );
        return parts;
      }
    }
    for (let i = 0; i < literalLines.length; i++) {
      const t = literalLines[i];
      if (!t.length) continue;
      const linePlacement = Object.assign({}, placement, { y: placement.y - i * lineHeight });
      const dx = alignmentDeltaForLine(line, t, linePlacement.fontSize, fontResource);
      emitText(t, linePlacement, baseColor, originalFontName, false, dx);
    }
    return parts;
  }

  // Rebuild the content stream for an edited page.
  // allLines — every entry from container.__pdfTextLines (edited + unedited).
  // The old stream is intentionally discarded; text is rebuilt from line
  // operator strings so no byte-level token matching is needed.
  function rebuildPageUnified(originalBytes, allLines, options) {
    if (!(originalBytes instanceof Uint8Array)) {
      originalBytes = new Uint8Array(originalBytes || 0);
    }
    if (!Array.isArray(allLines) || !allLines.length) return originalBytes;
    const pageSize = pageSizeFromOptions(options);

    // Redaction saves must remove source text, but they must not rebuild the
    // whole page from scratch. Copy all non-owned bytes verbatim so images,
    // Form XObjects, graphics state, clipping paths, and inline image payloads
    // survive page edits.
    const redactionBlocks = buildRedactionBlocks(allLines, pageSize);
    if (redactionBlocks) {
      const rewritten = rewriteFullPageStream(originalBytes, allLines, options);
      const finalCTM = computePostCTM(rewritten);
      const inv = !isIdentityMatrix(finalCTM) ? matInverse(finalCTM) : null;
      const correction = inv ? inv.map(formatNum).join(' ') + ' cm\n' : '';
      const suffix = encodeLatin1('\nq\n' + correction + redactionBlocks + 'Q\n');
      const out = new Uint8Array(rewritten.length + suffix.length);
      out.set(rewritten, 0);
      out.set(suffix, rewritten.length);
      return out;
    }

    const graphicsBytes = extractNonTextBytes(originalBytes);
    let textContent = buildWhitePagePrefix(pageSize.width, pageSize.height);
    if (graphicsBytes.length) {
      textContent += decodeLatin1(graphicsBytes) + '\n';
    }

    const perLineParts = [];
    for (const line of allLines) {
      if (line && line.__pdfDeletedTextbox) continue;
      const ops = Array.isArray(line.operatorGroups) ? line.operatorGroups : [];
      // All lines (edited and unedited) go through buildLiteralLineOps which
      // generates fresh absolute Tm operators from DOM coordinates. This ensures
      // output always matches the preview regardless of original stream encoding.
      const lineOps = buildLiteralLineOps(line, ops, pageSize);
      if (lineOps.length) {
        perLineParts.push('BT\n' + lineOps.join('\n') + '\nET');
      }
    }

    if (perLineParts.length || redactionBlocks) {
      const finalCTM = computePostCTM(graphicsBytes);
      const inv = !isIdentityMatrix(finalCTM) ? matInverse(finalCTM) : null;
      const correction = inv ? inv.map(formatNum).join(' ') + ' cm\n' : '';
      textContent += correction;
      if (perLineParts.length) textContent += perLineParts.join('\n') + '\n';
      textContent += redactionBlocks;
    }
    return encodeLatin1(textContent);
  }

  // ── Public: legacy token-match rebuild (kept for reference) ───────────────
  //
  // Strategy
  //   For every UNEDITED textbox the original stream bytes are preserved
  //   verbatim. For every EDITED textbox we locate its byte-range in the
  //   stream (from the first matched original operator group to the last)
  //   and replace that whole range with the regenerated visible text ops.
  //   If the match span crosses the original q/cm/BT setup, that wrapper is
  //   preserved from the source stream so the saved PDF uses the same local
  //   CTM/text object as the on-screen committed render.
  //
  //   Inline images (BI…EI) inside an edit's matched range abort that edit
  //   to avoid clobbering binary image bytes.

  function rebuildContentStream(originalBytes, modifiedLines, options) {
    if (!(originalBytes instanceof Uint8Array)) {
      originalBytes = new Uint8Array(originalBytes || 0);
    }
    if (!Array.isArray(modifiedLines) || !modifiedLines.length) {
      return originalBytes;
    }

    const tokens = tokenize(originalBytes);
    const groups = groupOperators(originalBytes, tokens);

    // Pre-compute inline-image byte ranges (sorted) for fast range-overlap test.
    const inlineRanges = [];
    for (const g of groups) if (g.isInlineImage) inlineRanges.push([g.byteStart, g.byteEnd]);
    function rangeOverlapsInline(start, end) {
      for (const [s, e] of inlineRanges) {
        if (s < end && e > start) return true;
      }
      return false;
    }

    const edits = [];                       // { byteStart, byteEnd, replacement }
    let cursor = 0;                         // forward-only group cursor
    const claimed = new Set();              // group indices already part of an edit
    let hadSkip = false;                    // true if any line couldn't be matched

    for (const line of modifiedLines) {
      const origGroups    = Array.isArray(line.operatorGroups)        ? line.operatorGroups        : [];
      const rebuiltGroups = Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups : [];
      const isDeletedTextbox = line && line.__pdfDeletedTextbox === true;
      if (!origGroups.length) continue;

      // Strip a trailing synthetic 'ET' before matching.  text.js wraps every
      // run's operators in synthetic BT/ET strings (e.g. ['BT',...,'ET']).
      // Including 'ET' in the signature causes findBestMatchingGroupRange to
      // claim the entire shared BT/ET block (BT to block-closing ET) rather than
      // just the target line's operators, which would wipe out all other lines in
      // the block.  expandMatchedRange still adds ET to single-line blocks via
      // the `groups[last+1].opName==='ET'` expansion, so single-line behaviour
      // is unchanged.
      const origGroupsForMatch = (origGroups.length > 0 &&
        String(origGroups[origGroups.length - 1] || '').trim() === 'ET')
        ? origGroups.slice(0, -1)
        : origGroups;

      // Match the smallest compatible operator span. Textboxes often share
      // common setup operators such as /F1 12 Tf; shortest-span matching avoids
      // deleting or replacing earlier unrelated text that happens to use the
      // same setup.
      let match = findBestMatchingGroupRange(groups, origGroupsForMatch, cursor, claimed);
      if (!match) {
        match = findTextObjectRangeByLineText(groups, line, cursor, claimed, options);
        if (match) {
          console.warn('[PageRebuilder] line', line.id, 'matched by original text-object content fallback');
        }
      }
      if (!match) {
        const coreGroups = coreOpsFromOrigGroups(origGroupsForMatch);
        if (coreGroups.length) {
          match = findBestMatchingGroupRange(groups, coreGroups, cursor, claimed);
        }
      }
      const firstMatched = match ? match.firstMatched : -1;
      const lastMatched = match ? match.lastMatched : -1;
      const walk = match ? match.walk : cursor;

      if (firstMatched < 0 || lastMatched < 0) {
        console.warn('[PageRebuilder] line', line.id, 'has no matched original groups in the stream — skipping');
        hadSkip = true;
        continue;
      }

      const expanded = expandMatchedRange(groups, firstMatched, lastMatched, claimed);
      const rangeStart = groups[expanded.first].byteStart;
      const rangeEnd   = groups[expanded.last].byteEnd;

      if (rangeOverlapsInline(rangeStart, rangeEnd)) {
        console.warn('[PageRebuilder] line', line.id, 'matched range crosses an inline image — skipping to protect binary payload');
        continue;
      }

      // Mark every group inside the range as claimed so subsequent lines
      // don't try to re-match into the same byte span.
      for (let gi = expanded.first; gi <= expanded.last; gi++) claimed.add(gi);

      const replacement = buildReplacementForMatchedSpan(
        originalBytes,
        groups,
        expanded.first,
        expanded.last,
        rebuiltGroups,
        isDeletedTextbox,
        line,
        !!(match && match.textFallback),
        options && options.fontFamilySlotMap,
        expanded.insideExistingBT
      );
      edits.push({ byteStart: rangeStart, byteEnd: rangeEnd, replacement });

      cursor = walk;
    }

    if (!edits.length) return originalBytes;
    return applyEdits(originalBytes, edits);
  }

  // ── Full-page stream rewriter ──────────────────────────────────────────────
  //
  // Unlike rebuildContentStream (which splices byte ranges), this function does
  // a single linear pass over every operator group in the stream.  Each byte of
  // the original stream is explicitly emitted — either as-is (pass-through) or
  // replaced with rebuilt content — so nothing can be accidentally dropped.
  //
  // Association strategy: text-content matching is the primary approach because
  // it identifies the correct BT…ET block by what it contains rather than by
  // surrounding setup operators that are often shared between lines.  Operator-
  // string matching is used only as a secondary path for lines without visible
  // text (blanks, whitespace-only).

  function rewriteFullPageStream(originalBytes, modifiedLines, options) {
    if (!(originalBytes instanceof Uint8Array)) {
      originalBytes = new Uint8Array(originalBytes || 0);
    }
    if (!Array.isArray(modifiedLines) || !modifiedLines.length) {
      return originalBytes;
    }

    const tokens = tokenize(originalBytes);
    const groups = groupOperators(originalBytes, tokens);

    const inlineRanges = [];
    for (const g of groups) if (g.isInlineImage) inlineRanges.push([g.byteStart, g.byteEnd]);
    function rangeOverlapsInline(start, end) {
      for (const [s, e] of inlineRanges) if (s < end && e > start) return true;
      return false;
    }

    // Phase 1 — assign each group index to a modified line (or null = pass-through).
    // entry shape: { line, isFirst, expandedFirst, expandedLast, textFallback }
    const groupOwner = new Array(groups.length).fill(null);
    let cursor = 0;
    const claimed = new Set();

    for (const line of modifiedLines) {
      const origGroups = Array.isArray(line.operatorGroups) ? line.operatorGroups : [];
      if (!origGroups.length) continue;

      const origGroupsForMatch = (origGroups.length > 0 &&
        String(origGroups[origGroups.length - 1] || '').trim() === 'ET')
        ? origGroups.slice(0, -1)
        : origGroups;

      // Text-content matching is primary: identifies the right BT…ET block by
      // what the block contains.  Operator-string matching is secondary, used
      // only when the line has no visible text (blanks / whitespace-only).
      let match = findTextObjectRangeByLineText(groups, line, cursor, claimed, options);
      let textFallback = !!match;
      if (!match) {
        match = findBestMatchingGroupRange(groups, origGroupsForMatch, cursor, claimed);
      }
      // Tertiary: sibling-in-same-BT-block fallback. operatorGroups is always wrapped
      // ['BT',...,'ET'], so if BT was already claimed by a previous sibling edit the
      // full-group match returns null. Try matching just the Td/Tm+show-op core.
      if (!match) {
        const coreGroups = coreOpsFromOrigGroups(origGroupsForMatch);
        if (coreGroups.length) {
          match = findBestMatchingGroupRange(groups, coreGroups, cursor, claimed);
        }
      }

      if (!match) {
        console.warn('[PageRewriter] line', line.id, 'has no matched original groups — skipping');
        continue;
      }

      const expanded = expandMatchedRange(groups, match.firstMatched, match.lastMatched, claimed);
      const rangeStart = groups[expanded.first].byteStart;
      const rangeEnd   = groups[expanded.last].byteEnd;

      if (rangeOverlapsInline(rangeStart, rangeEnd)) {
        console.warn('[PageRewriter] line', line.id, 'range crosses inline image — skipping');
        continue;
      }

      for (let gi = expanded.first; gi <= expanded.last; gi++) {
        claimed.add(gi);
        groupOwner[gi] = {
          line,
          isFirst: gi === expanded.first,
          expandedFirst: expanded.first,
          expandedLast: expanded.last,
          textFallback,
          thinReplacement: expanded.insideExistingBT
        };
      }
      cursor = match.walk;
    }

    // Phase 2 — emit the complete new stream.
    // Every byte of originalBytes is accounted for: gap bytes between groups are
    // always copied verbatim, owned groups are replaced (or dropped for deletions),
    // and all remaining bytes after the last group are copied as a tail.
    const parts = [];
    let pos = 0;

    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const owner = groupOwner[i];

      if (pos < g.byteStart) {
        parts.push(originalBytes.subarray(pos, g.byteStart));
      }

      if (owner === null) {
        parts.push(originalBytes.subarray(g.byteStart, g.byteEnd));
      } else if (owner.isFirst) {
        const rebuiltGroups = Array.isArray(owner.line.rebuiltOperatorGroups)
          ? owner.line.rebuiltOperatorGroups : [];
        const isDeleted = owner.line.__pdfDeletedTextbox === true;
        const replacement = buildReplacementForMatchedSpan(
          originalBytes, groups,
          owner.expandedFirst, owner.expandedLast,
          rebuiltGroups, isDeleted, owner.line, owner.textFallback,
          options && options.fontFamilySlotMap,
          owner.thinReplacement
        );
        if (replacement && replacement.length > 0) parts.push(replacement);
      }
      // else: subsequent group of a modified line's range — skip (already emitted at isFirst)

      pos = g.byteEnd;
    }

    if (pos < originalBytes.length) {
      parts.push(originalBytes.subarray(pos));
    }

    let total = 0;
    for (const p of parts) total += p.length;
    const result = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { result.set(p, off); off += p.length; }
    return result;
  }

  function applyEdits(srcBytes, edits) {
    edits.sort((a, b) => a.byteStart - b.byteStart || a.byteEnd - b.byteEnd);

    // Validate non-overlap.
    for (let i = 1; i < edits.length; i++) {
      if (edits[i].byteStart < edits[i - 1].byteEnd) {
        console.warn('[PageRebuilder] overlapping edits — keeping the first, dropping the second');
        edits.splice(i, 1);
        i--;
      }
    }

    let total = 0;
    let prev = 0;
    for (const e of edits) {
      total += (e.byteStart - prev) + e.replacement.length;
      prev = e.byteEnd;
    }
    total += srcBytes.length - prev;

    const out = new Uint8Array(total);
    let outPos = 0;
    prev = 0;
    for (const e of edits) {
      const span = e.byteStart - prev;
      if (span > 0) out.set(srcBytes.subarray(prev, e.byteStart), outPos);
      outPos += span;
      out.set(e.replacement, outPos);
      outPos += e.replacement.length;
      prev = e.byteEnd;
    }
    if (prev < srcBytes.length) {
      out.set(srcBytes.subarray(prev), outPos);
    }
    return out;
  }

  // ── Exports ───────────────────────────────────────────────────────────────

  const api = {
    rebuildPageUnified,
    rebuildContentStream,
    rewriteFullPageStream,
    _internals: {
      extractNonTextBytes,
      tokenize,
      groupOperators,
      atomsFromGroupString,
      atomsEqual,
      decodeLiteralString,
      decodeHexString,
      isShowOpGroupString,
      findBestMatchingGroupRange,
      encodeLatin1,
      applyEdits
    }
  };

  if (typeof window !== 'undefined')      window.PageRebuilder      = api;
  if (typeof globalThis !== 'undefined')  globalThis.PageRebuilder  = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
