/**
 * pdf-optimize-content.js — exact content-stream compaction for the
 * "Reduce File Size" engine (pdf-optimize.js).
 *
 *   window.__pdfOptimizeContent.compact(bytes, { merge }) -> { bytes, stats } | null
 *
 * 1. minify   — the stream is re-emitted token by token: comments and spare
 *               whitespace go, numbers lose redundant characters (1.500 -> 1.5,
 *               0.5 -> .5, +3 -> 3) without changing their value, strings are
 *               written as literal strings holding raw bytes (only ( ) \ and CR
 *               escaped — escapes and hex both compress worse).
 * 2. merge    — per-glyph text blocks, as written by converters and OCR tools:
 *                 [/Tag BMC] q <cm…> BT <state…> <Tm|Td> <Tj|TJ…> ET Q [EMC]
 *               repeated with the same tag, CTM and text state become ONE block
 *               with a positioning operator per glyph run; a Tm that only moves
 *               along the previous one becomes a short Td when the offset is
 *               exact in decimal.
 * Every rewrite keeps the rendered page identical: the merged block sets up the
 * same CTM and state once instead of restoring and re-applying it, and only
 * operators that cannot change other state are allowed inside merged blocks.
 * Streams with inline images or anything the lexer does not fully understand
 * are left untouched (returns null).
 */
(function () {
  'use strict';
  var G = typeof window !== 'undefined' ? window : globalThis;
  if (G.__pdfOptimizeContent) return;

  function isWs(c) { return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32; }
  function isDelim(c) { return c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37; }
  function isRegular(c) { return !isWs(c) && !isDelim(c); }
  var NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)$/;

  // ── lexer: bytes -> ops [{ args: [tok], op: 'Tj' }] (throws on anything odd) ──
  // tokens: {t:'n', s} number, {t:'/', s} name (raw source text), {t:'s', b} string,
  // {t:'[', v:[tok]} array, {t:'<<', v:[tok]} dict, {t:'k', s} keyword (true/false/null)
  function lex(b) {
    var pos = 0, n = b.length, ops = [], args = [];
    function str(a, z) { var s = ''; for (var i = a; i < z; i++) s += String.fromCharCode(b[i]); return s; }
    function skip() {
      for (;;) {
        while (pos < n && isWs(b[pos])) pos++;
        if (pos < n && b[pos] === 37) { while (pos < n && b[pos] !== 10 && b[pos] !== 13) pos++; continue; }
        return;
      }
    }
    function value() {
      skip();
      if (pos >= n) throw new Error('eof');
      var c = b[pos];
      if (c === 40) {                                   // ( literal string
        pos++;
        var depth = 1, out = [];
        while (pos < n) {
          var ch = b[pos++];
          if (ch === 92) {
            var e = b[pos++];
            if (e === 110) out.push(10); else if (e === 114) out.push(13); else if (e === 116) out.push(9);
            else if (e === 98) out.push(8); else if (e === 102) out.push(12);
            else if (e >= 48 && e <= 55) {
              var o = e - 48, k = 0;
              while (k < 2 && b[pos] >= 48 && b[pos] <= 55) { o = o * 8 + (b[pos++] - 48); k++; }
              out.push(o & 255);
            }
            else if (e === 10) { /* continuation */ }
            else if (e === 13) { if (b[pos] === 10) pos++; }
            else out.push(e);
          } else if (ch === 40) { depth++; out.push(ch); }
          else if (ch === 41) { if (--depth === 0) break; out.push(ch); }
          else if (ch === 13) { out.push(10); if (b[pos] === 10) pos++; }   // EOL in a string reads as LF
          else out.push(ch);
        }
        if (depth !== 0) throw new Error('unterminated string');
        return { t: 's', b: out };
      }
      if (c === 60) {
        if (b[pos + 1] === 60) {                        // << dict >>
          pos += 2;
          var dv = [];
          for (;;) {
            skip();
            if (b[pos] === 62 && b[pos + 1] === 62) { pos += 2; break; }
            if (pos >= n) throw new Error('eof in dict');
            dv.push(value());
          }
          return { t: '<<', v: dv };
        }
        pos++;                                          // <hex>
        var hex = '';
        while (pos < n && b[pos] !== 62) { var hc = b[pos++]; if (!isWs(hc)) hex += String.fromCharCode(hc); }
        if (pos >= n) throw new Error('unterminated hex');
        pos++;
        if (!/^[0-9a-fA-F]*$/.test(hex)) throw new Error('bad hex');
        if (hex.length % 2) hex += '0';
        var hb = [];
        for (var i = 0; i < hex.length; i += 2) hb.push(parseInt(hex.substr(i, 2), 16));
        return { t: 's', b: hb };
      }
      if (c === 91) {                                   // [ array ]
        pos++;
        var av = [];
        for (;;) {
          skip();
          if (b[pos] === 93) { pos++; break; }
          if (pos >= n) throw new Error('eof in array');
          av.push(value());
        }
        return { t: '[', v: av };
      }
      if (c === 47) {                                   // /Name (kept as written)
        var s0 = pos++;
        while (pos < n && isRegular(b[pos])) pos++;
        return { t: '/', s: str(s0, pos) };
      }
      if (isDelim(c)) throw new Error('unexpected ' + String.fromCharCode(c));
      var s1 = pos;
      while (pos < n && isRegular(b[pos])) pos++;
      var w = str(s1, pos);
      if (NUM_RE.test(w)) return { t: 'n', s: w };
      if (w === 'true' || w === 'false' || w === 'null') return { t: 'k', s: w };
      return { t: 'op', s: w };
    }
    for (;;) {
      skip();
      if (pos >= n) break;
      var v = value();
      if (v.t === 'op') {
        if (v.s === 'BI' || v.s === 'ID' || v.s === 'EI') throw new Error('inline image');
        if (!/^[A-Za-z'"*0-9]{1,3}$/.test(v.s)) throw new Error('odd operator ' + v.s);
        ops.push({ args: args, op: v.s });
        args = [];
      } else args.push(v);
    }
    if (args.length) ops.push({ args: args, op: null });  // trailing operands (split stream)
    return ops;
  }

  // ── emitter ─────────────────────────────────────────────────────────────────
  function fmtNumText(s) {
    var neg = s.charAt(0) === '-';
    if (s.charAt(0) === '+' || neg) s = s.slice(1);
    var dot = s.indexOf('.');
    var ip = dot < 0 ? s : s.slice(0, dot), fp = dot < 0 ? '' : s.slice(dot + 1);
    ip = ip.replace(/^0+/, '');
    fp = fp.replace(/0+$/, '');
    var out = fp ? (ip + '.' + fp) : (ip || '0');
    if (out === '0') return '0';
    return (neg ? '-' : '') + out;
  }
  function strText(bytes) {
    var s = '(';
    for (var i = 0; i < bytes.length; i++) {
      var c = bytes[i];
      if (c === 40 || c === 41 || c === 92) s += '\\' + String.fromCharCode(c);
      else if (c === 13) s += '\\r';
      else s += String.fromCharCode(c);
    }
    return s + ')';
  }
  function Emitter() { this.parts = []; this.last = 0; }
  Emitter.prototype.raw = function (tok, opBoundary) {
    if (this.last && isRegular(this.last) && isRegular(tok.charCodeAt(0))) this.parts.push(opBoundary ? '\n' : ' ');
    this.parts.push(tok);
    this.last = tok.charCodeAt(tok.length - 1);
  };
  Emitter.prototype.tok = function (t) {
    switch (t.t) {
      case 'n': this.raw(fmtNumText(t.s)); break;
      case '/': case 'k': this.raw(t.s); break;
      case 's': this.raw(strText(t.b)); break;
      case '[': this.raw('['); for (var i = 0; i < t.v.length; i++) this.tok(t.v[i]); this.raw(']'); break;
      case '<<': this.raw('<<'); for (var j = 0; j < t.v.length; j++) this.tok(t.v[j]); this.raw('>>'); break;
      default: throw new Error('bad token');
    }
  };
  Emitter.prototype.op = function (o) {
    for (var i = 0; i < o.args.length; i++) this.tok(o.args[i]);
    if (o.op) { this.raw(o.op, true); this.parts.push('\n'); this.last = 10; }
  };
  Emitter.prototype.bytes = function () {
    var s = this.parts.join(''), u = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255;
    return u;
  };

  // ── exact decimal helpers (BigInt scaled integers) ─────────────────────────
  function dec(s) {
    s = fmtNumText(s);
    var neg = s.charAt(0) === '-'; if (neg) s = s.slice(1);
    var dot = s.indexOf('.'), scale = dot < 0 ? 0 : s.length - dot - 1;
    var digits = (dot < 0 ? s : s.slice(0, dot) + s.slice(dot + 1)) || '0';
    var v = BigInt(digits); if (neg) v = -v;
    return { v: v, s: scale };
  }
  function align(a, b) {
    var s = Math.max(a.s, b.s);
    return [a.v * (10n ** BigInt(s - a.s)), b.v * (10n ** BigInt(s - b.s)), s];
  }
  function decSub(a, b) { var x = align(a, b); return { v: x[0] - x[1], s: x[2] }; }
  function decEq(a, b) { var x = align(a, b); return x[0] === x[1]; }
  // exact a / d, or null when the quotient is not a finite decimal of <= 12 places
  function decDiv(a, d) {
    if (d.v === 0n) return null;
    for (var extra = 0; extra <= 12; extra++) {
      var num = a.v * (10n ** BigInt(d.s + extra)), den = d.v * (10n ** BigInt(a.s));
      if (num % den === 0n) return { v: num / den, s: extra };
    }
    return null;
  }
  function decText(d) {
    var neg = d.v < 0n, t = (neg ? -d.v : d.v).toString();
    if (d.s > 0) { while (t.length <= d.s) t = '0' + t; t = t.slice(0, t.length - d.s) + '.' + t.slice(t.length - d.s); }
    return fmtNumText((neg ? '-' : '') + t);
  }

  // ── merge per-glyph text blocks ────────────────────────────────────────────
  var STATE_OPS = { Tf: 1, Tc: 1, Tw: 1, Tz: 1, TL: 1, Ts: 1, g: 1, G: 1, rg: 1, RG: 1, k: 1, K: 1, cs: 1, CS: 1, sc: 1, scn: 1, SC: 1, SCN: 1 };
  var SHOW_OPS = { Tj: 1, TJ: 1 };
  function sigOf(ops, a, z) { var e = new Emitter(); for (var i = a; i < z; i++) e.op(ops[i]); return e.parts.join(''); }

  // Parse a block at index i. Returns { end, sig, pos: [6 dec] , showFrom, showTo, tagged } or null.
  function blockAt(ops, i) {
    var j = i, tagged = false;
    if (ops[j] && ops[j].op === 'BMC' && ops[j].args.length === 1 && ops[j].args[0].t === '/') { tagged = true; j++; }
    if (!ops[j] || ops[j].op !== 'q' || ops[j].args.length) return null;
    j++;
    while (ops[j] && ops[j].op === 'cm' && ops[j].args.length === 6) j++;
    if (!ops[j] || ops[j].op !== 'BT' || ops[j].args.length) return null;
    j++;
    var stateFrom = j;
    while (ops[j] && STATE_OPS[ops[j].op]) j++;
    var sigEnd = j;
    var p = ops[j], pos;
    if (!p) return null;
    if (p.op === 'Tm' && p.args.length === 6 && p.args.every(function (t) { return t.t === 'n'; })) pos = p.args.map(function (t) { return dec(t.s); });
    else if (p.op === 'Td' && p.args.length === 2 && p.args.every(function (t) { return t.t === 'n'; })) pos = [dec('1'), dec('0'), dec('0'), dec('1'), dec(p.args[0].s), dec(p.args[1].s)];
    else return null;
    j++;
    var showFrom = j;
    while (ops[j] && SHOW_OPS[ops[j].op]) j++;
    if (j === showFrom) return null;
    var showTo = j;
    if (!ops[j] || ops[j].op !== 'ET' || ops[j].args.length) return null;
    j++;
    if (!ops[j] || ops[j].op !== 'Q' || ops[j].args.length) return null;
    j++;
    if (tagged) { if (!ops[j] || ops[j].op !== 'EMC' || ops[j].args.length) return null; j++; }
    // signature: tag + everything from q up to (not incl.) the positioning op
    return { end: j, sig: sigOf(ops, i, sigEnd), stateFrom: stateFrom, pos: pos, posOp: sigEnd, showFrom: showFrom, showTo: showTo, tagged: tagged, bt: stateFrom - 1 };
  }

  function mergeBlocks(ops, stats, opts) {
    var out = [], i = 0;
    // Tr >= 4 adds glyphs to the clip at ET: merging would move the ET. Bail out on any Tr.
    for (var t = 0; t < ops.length; t++) if (ops[t].op === 'Tr' || ops[t].op === 'd0' || ops[t].op === 'd1') return ops;
    while (i < ops.length) {
      var b = blockAt(ops, i);
      if (!b) { out.push(ops[i]); i++; continue; }
      var run = [b], j = b.end;
      for (;;) {
        var nb = blockAt(ops, j);
        if (!nb || nb.sig !== b.sig) break;
        run.push(nb); j = nb.end;
      }
      if (run.length === 1) { for (var k = i; k < b.end; k++) out.push(ops[k]); i = b.end; continue; }
      // header: [BMC] q cm… BT state…
      for (var h = i; h < b.posOp; h++) out.push(ops[h]);
      // Td offsets are exact in decimal, but viewers add them up in floating
      // point; an absolute Tm on every new baseline and every `tdAnchor` runs
      // keeps that drift far below a pixel.
      var prev = null, sinceAnchor = 0;
      for (var r = 0; r < run.length; r++) {
        var blk = run[r], P = blk.pos, src = ops[blk.posOp];
        var posOp = src;
        var anchorEvery = opts.tdAnchor || 16;
        if (opts.td && prev && sinceAnchor < anchorEvery && decEq(P[5], prev[5]) && decEq(P[0], prev[0]) && decEq(P[1], prev[1]) && decEq(P[2], prev[2]) && decEq(P[3], prev[3])) {
          // Tm' = [1 0 0 1 tx ty] x Tm  =>  e' = tx*a + ty*c + e,  f' = tx*b + ty*d + f
          var de = decSub(P[4], prev[4]), df = decSub(P[5], prev[5]), tx = null, ty = null;
          if (prev[1].v === 0n && prev[2].v === 0n) { tx = decDiv(de, prev[0]); ty = decDiv(df, prev[3]); }
          if (tx && ty) { posOp = { op: 'Td', args: [{ t: 'n', s: decText(tx) }, { t: 'n', s: decText(ty) }] }; stats.td++; }
        }
        sinceAnchor = posOp === src ? 0 : sinceAnchor + 1;
        out.push(posOp);
        for (var s = blk.showFrom; s < blk.showTo; s++) out.push(ops[s]);
        prev = P;
      }
      out.push({ op: 'ET', args: [] }, { op: 'Q', args: [] });
      if (b.tagged) out.push({ op: 'EMC', args: [] });
      stats.merged += run.length - 1;
      i = j;
    }
    return out;
  }

  function compact(bytes, opts) {
    opts = opts || {};
    var ops;
    try { ops = lex(bytes); } catch (e) { return null; }
    var stats = { ops: ops.length, merged: 0, td: 0 };
    if (opts.merge !== false) ops = mergeBlocks(ops, stats, opts);
    var em = new Emitter();
    for (var i = 0; i < ops.length; i++) em.op(ops[i]);
    var out = em.bytes();
    // self-check: the compacted stream must lex again (and, without merging,
    // to exactly the same operators and values)
    var again;
    try { again = lex(out); } catch (e) { return null; }
    if (!stats.merged && !sameOps(ops, again)) return null;
    return { bytes: out, stats: stats };
  }
  function sameTok(a, b) {
    if (a.t !== b.t) return false;
    if (a.t === 'n') return Number(a.s) === Number(b.s);
    if (a.t === '/' || a.t === 'k') return a.s === b.s;
    if (a.t === 's') { if (a.b.length !== b.b.length) return false; for (var i = 0; i < a.b.length; i++) if (a.b[i] !== b.b[i]) return false; return true; }
    if (a.v.length !== b.v.length) return false;
    for (var j = 0; j < a.v.length; j++) if (!sameTok(a.v[j], b.v[j])) return false;
    return true;
  }
  function sameOps(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i].op !== b[i].op || a[i].args.length !== b[i].args.length) return false;
      for (var j = 0; j < a[i].args.length; j++) if (!sameTok(a[i].args[j], b[i].args[j])) return false;
    }
    return true;
  }

  G.__pdfOptimizeContent = { compact: compact, _lex: lex, _fmt: fmtNumText };
})();
