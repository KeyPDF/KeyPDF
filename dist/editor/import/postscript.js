// PostScript (.ps / .eps) → PDF importer, pure JS.
//
// A Level-1/2 PostScript interpreter that EMITS a PDF content stream instead of
// rasterising: paths become PDF path ops (m/l/c/re/h + f/S), text becomes real
// PDF text (BT/Tf/Tm/Tj/ET with base-14 fonts), colour becomes g/rg/k. So the
// result is a true PDF — text stays text, vectors stay vectors — never a flat
// image. No external engine (no Ghostscript); ships in the browser.
//
// Exposes window.__pdfPostscriptToPdf(psText) -> Uint8Array and CommonJS export.
(function (global) {
    'use strict';

    // ---------- tokenizer ----------
    // Produces a flat token list; the parser turns {}/[] into nested objects.
    // Binary numeric representations shared by scanner tokens and number strings.
    var nativeLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
    // Standard system-name indices 0–225 (PLRM Appendix F); 226–255 are unassigned.
    var binarySystemNames = (
        'abs add aload anchorsearch and arc arcn arct arcto array ashow astore awidthshow begin bind bitshift ceiling charpath clear cleartomark ' +
        'clip clippath closepath concat concatmatrix copy count counttomark currentcmykcolor currentdash currentdict currentfile currentfont currentgray currentgstate currenthsbcolor currentlinecap currentlinejoin currentlinewidth currentmatrix ' +
        'currentpoint currentrgbcolor currentshared curveto cvi cvlit cvn cvr cvrs cvs cvx def defineusername dict div dtransform dup end eoclip eofill ' +
        'eoviewclip eq exch exec exit file fill findfont flattenpath floor flush flushfile for forall ge get getinterval grestore gsave gstate ' +
        'gt identmatrix idiv idtransform if ifelse image imagemask index ineofill infill initviewclip inueofill inufill invertmatrix itransform known le length lineto ' +
        'load loop lt makefont matrix maxlength mod moveto mul ne neg newpath not null or pathbbox pathforall pop print printobject ' +
        'put putinterval rcurveto read readhexstring readline readstring rectclip rectfill rectstroke rectviewclip repeat restore rlineto rmoveto roll rotate round save scale ' +
        'scalefont search selectfont setbbox setcachedevice setcachedevice2 setcharwidth setcmykcolor setdash setfont setgray setgstate sethsbcolor setlinecap setlinejoin setlinewidth setmatrix setrgbcolor setshared shareddict ' +
        'show showpage stop stopped store string stringwidth stroke strokepath sub systemdict token transform translate truncate type uappend ucache ueofill ufill ' +
        'undef upath userdict ustroke viewclip viewclippath where widthshow write writehexstring writeobject writestring wtranslation xor xshow xyshow yshow FontDirectory SharedFontDirectory Courier ' +
        'Courier-Bold Courier-BoldOblique Courier-Oblique Helvetica Helvetica-Bold Helvetica-BoldOblique Helvetica-Oblique Symbol Times-Bold Times-BoldItalic Times-Italic Times-Roman execuserobject currentcolor currentcolorspace currentglobal execform filter findresource globaldict ' +
        'makepattern setcolor setcolorspace setglobal setpagedevice setpattern'
    ).split(' ');
    function binaryReader(src, start) {
        var r = { pos: start || 0 };
        r.take = function (n) { if (r.pos + n > src.length) throw new PSError('syntaxerror: truncated binary token'); var s = src.slice(r.pos, r.pos + n); r.pos += n; return s; };
        r.uint = function (n, little) { var s = r.take(n), value = 0; for (var i = 0; i < n; i++) value = value * 256 + s.charCodeAt(little ? n - i - 1 : i); return value; };
        r.number = function (rep, fixedOnly) {
            var little = rep >= 128, kind = rep % 128;
            if (kind > (fixedOnly ? 47 : 49)) throw new PSError('syntaxerror: binary number representation');
            var n = kind >= 32 && kind <= 47 ? 2 : 4;
            if (kind >= 48) {
                var s = r.take(4), bytes = new Uint8Array(4); for (var i = 0; i < 4; i++) bytes[i] = s.charCodeAt(i);
                var value = new DataView(bytes.buffer).getFloat32(0, kind === 49 ? nativeLittleEndian : little);
                if (!Number.isFinite(value)) throw new PSError('undefinedresult'); return value;
            }
            var value = r.uint(n, little), modulus = Math.pow(2, n * 8);
            if (value >= modulus / 2) value -= modulus;
            return value / Math.pow(2, kind >= 32 ? kind - 32 : kind);
        };
        return r;
    }
    function binaryToken(src, start) {
        var r = binaryReader(src, start), type = r.uint(1), o;
        if (type >= 132 && type <= 135) o = { num: r.number([0, 128, 32, 160][type - 132]) };
        else if (type === 136) { var n = r.uint(1); o = { num: n >= 128 ? n - 256 : n }; }
        else if (type === 137) o = { num: r.number(r.uint(1), true) };
        else if (type >= 138 && type <= 140) o = { num: r.number([48, 176, 49][type - 138]) };
        else if (type === 141) { var b = r.uint(1); if (b > 1) throw new PSError('syntaxerror: binary boolean'); o = { bool: b === 1 }; }
        else if (type >= 142 && type <= 144) o = { str: r.take(r.uint(type === 142 ? 1 : 2, type === 144)) };
        else if (type === 145 || type === 146) { var index = r.uint(1), name = binarySystemNames[index]; if (!name) throw new PSError('undefined: system' + index); o = type === 145 ? { lit: name } : { exe: name }; }
        else if (type === 149) { var rep = r.uint(1), count = r.uint(2, rep >= 128), a = []; if (rep % 128 > 49) throw new PSError('syntaxerror: binary number representation'); for (var i = 0; i < count; i++) a.push(r.number(rep)); o = { arr: a }; }
        else throw new PSError(type >= 150 ? 'syntaxerror: unassigned binary token' : 'unsupported binary token: ' + type);
        o.end = r.pos; return o;
    }
    function numberArray(o) {
        var a = o && o.arr;
        if (!a && o && o.str !== undefined) {
            if (o.str.charCodeAt(0) !== 149) throw new PSError('typecheck');
            var token = binaryToken(o.str, 0); if (token.end !== o.str.length) throw new PSError('rangecheck'); a = token.arr;
        }
        if (!a || a.some(function (n) { return typeof n !== 'number' || !Number.isFinite(n); })) throw new PSError('typecheck');
        return a;
    }
    function tokenize(src, limit, binaryEnabled) {
        var toks = [];
        var i = 0, n = src.length;
        function add(t) { t.end = i; toks.push(t); }
        function isWS(c) { return c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f' || c === '\0'; }
        function isDelim(c) { return c === '{' || c === '}' || c === '[' || c === ']' || c === '(' || c === ')' || c === '<' || c === '>' || c === '/' || c === '%' || (binaryEnabled !== false && c && c.charCodeAt(0) >= 128 && c.charCodeAt(0) <= 159); }
        while (i < n) {
            if (limit && toks.length >= limit) break;
            var c = src[i];
            if (isWS(c)) { i++; continue; }
            if (c === '%') { while (i < n && src[i] !== '\n' && src[i] !== '\r') i++; continue; }
            if (binaryEnabled !== false && c.charCodeAt(0) >= 128 && c.charCodeAt(0) <= 159) { var binary = binaryToken(src, i); i = binary.end; add(binary); continue; }
            if (c === '{' || c === '}' || c === '[' || c === ']') { i++; add({ d: c }); continue; }
            if (c === '(') { // literal string with balanced parens + escapes
                i++; var depth = 1, s = '';
                while (i < n && depth > 0) {
                    var ch = src[i];
                    if (ch === '\\') {
                        var e = src[i + 1];
                        if (e === 'n') { s += '\n'; i += 2; }
                        else if (e === 'r') { s += '\r'; i += 2; }
                        else if (e === 't') { s += '\t'; i += 2; }
                        else if (e === 'b') { s += '\b'; i += 2; }
                        else if (e === 'f') { s += '\f'; i += 2; }
                        else if (e === '(') { s += '('; i += 2; }
                        else if (e === ')') { s += ')'; i += 2; }
                        else if (e === '\\') { s += '\\'; i += 2; }
                        else if (e >= '0' && e <= '7') { var o = ''; i++; while (o.length < 3 && src[i] >= '0' && src[i] <= '7') { o += src[i++]; } s += String.fromCharCode(parseInt(o, 8) & 0xff); }
                        else if (e === '\n') { i += 2; }
                        else if (e === '\r') { i += 2; if (src[i] === '\n') i++; }
                        else { s += e; i += 2; }
                    } else if (ch === '(') { depth++; s += ch; i++; }
                    else if (ch === ')') { depth--; if (depth > 0) s += ch; i++; }
                    else { s += ch; i++; }
                }
                if (depth) throw new PSError('syntaxerror: unterminated string');
                add({ str: s });
                continue;
            }
            if (c === '<') {
                if (src[i + 1] === '<') { i += 2; add({ d: '<<' }); continue; }
                if (src[i + 1] === '~') { var end85 = src.indexOf('~>', i + 2); if (end85 < 0) throw new PSError('syntaxerror: unterminated ASCII85 string'); var raw85 = decodeA85(src.slice(i + 2, end85)); i = end85 + 2; add({ str: latin1(new Uint8Array(raw85)) }); continue; }
                // hex string
                i++; var hx = '';
                while (i < n && src[i] !== '>') { if (!isWS(src[i])) hx += src[i]; i++; }
                i++; if (hx.length % 2) hx += '0';
                var hs = '';
                for (var h = 0; h < hx.length; h += 2) hs += String.fromCharCode(parseInt(hx.substr(h, 2), 16));
                add({ str: hs });
                continue;
            }
            if (c === '>') { if (src[i + 1] === '>') { i += 2; add({ d: '>>' }); continue; } i++; continue; }
            // A standalone ')' (only valid inside a '(...)' string, but binary inline
            // image data — e.g. ASCII85 — can contain a stray one). Falling through to
            // the bareword scan would match ZERO chars and never advance i, pushing
            // empty tokens forever ("Invalid array length"). Skip it.
            if (c === ')') { i++; continue; }
            if (c === '/') {
                i++; var nm = '';
                var immediate = src[i] === '/'; if (immediate) i++;
                while (i < n && !isWS(src[i]) && !isDelim(src[i])) nm += src[i++];
                add(immediate ? { immediate: nm } : { lit: nm });
                continue;
            }
            // bareword: number or executable name
            var w = '';
            while (i < n && !isWS(src[i]) && !isDelim(src[i])) w += src[i++];
            if (w === '') { i++; continue; } // safety: never spin on an unhandled delimiter
            var num = parseNumber(w);
            // A scanned executable name consumes its whitespace terminator. This
            // is where inline currentfile data begins when that name executes.
            if (isWS(src[i])) { if (src[i++] === '\r' && src[i] === '\n') i++; }
            if (num !== null) add({ num: num });
            else add({ exe: w });
        }
        return toks;
    }
    function parseNumber(w) {
        if (/^[-+]?\d+$/.test(w)) return parseInt(w, 10);
        if (/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(w)) return parseFloat(w);
        var r = /^(\d+)#([0-9A-Za-z]+)$/.exec(w); // radix
        if (r) { var v = parseInt(r[2], parseInt(r[1], 10)); return isNaN(v) ? null : v; }
        return null;
    }
    // Parse token list into an object array; { } -> {proc:[...]}, [ ] stays as
    // delimiter markers (handled at runtime by mark/].)
    function parseProgram(toks) {
        var pos = 0;
        function parseSeq(stopDelim) {
            var out = [];
            while (pos < toks.length) {
                var t = toks[pos];
                if (t.d === stopDelim) { pos++; return out; }
                if (t.d === '{') { pos++; out.push({ proc: parseSeq('}') }); continue; }
                if (t.d === '}') { pos++; return out; } // unbalanced guard
                pos++;
                out.push(t);
            }
            return out;
        }
        return parseSeq(null);
    }

    // ---------- embedded Type 1 fonts ----------
    // Real PostScript (incl. KeyPDF's own PDF→PS export) embeds Type 1 font
    // programs. The tokenizer can't run eexec (raw bytes), so we PRE-EXTRACT each
    // font from the source: decrypt eexec + charstrings, keep the /Encoding, and
    // remove the block from the source. `show` later renders glyph outlines as
    // vector fills. No Ghostscript — KeyPDF renders the PostScript itself.
    function t1Eexec(bytes, R, skip) {
        var c1 = 52845, c2 = 22719, r = R, out = [], i;
        for (i = 0; i < bytes.length; i++) { var c = bytes[i]; var p = (c ^ (r >> 8)) & 255; out.push(p); r = ((c + r) * c1 + c2) & 0xffff; }
        return out.slice(skip);
    }
    // Type 1 charstring → subpaths [{segs:[{t:'m'|'l'|'c', p:[...]}]}] + width, in glyph units.
    function t1Charstring(cs, subrs, font, depth) {
        var paths = [], cur = null, x = 0, y = 0, st = [], width = 0, sbx = 0;
        var psStack = [], flexPts = null;
        function moveTo(nx, ny) { x = nx; y = ny; cur = { segs: [], start: [nx, ny] }; paths.push(cur); }
        function lineTo(nx, ny) { if (!cur) moveTo(x, y); cur.segs.push({ t: 'l', p: [nx, ny] }); x = nx; y = ny; }
        function curveTo(a, b, c, d, e, f) { if (!cur) moveTo(x, y); cur.segs.push({ t: 'c', p: [a, b, c, d, e, f] }); x = e; y = f; }
        function run(bytes, dep) {
            if (dep > 10) return;
            for (var i = 0; i < bytes.length;) {
                var v = bytes[i++];
                if (v >= 32) {
                    var num;
                    if (v <= 246) num = v - 139;
                    else if (v <= 250) { num = (v - 247) * 256 + bytes[i++] + 108; }
                    else if (v <= 254) { num = -(v - 251) * 256 - bytes[i++] - 108; }
                    else { num = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]); i += 4; }
                    st.push(num); continue;
                }
                if (v === 13) { sbx = st[0] || 0; width = st[1] || 0; x = sbx; y = 0; st = []; }         // hsbw
                else if (v === 9) { if (cur) cur.closed = true; st = []; }                                 // closepath
                else if (v === 21) { moveTo(x + (st[0] || 0), y + (st[1] || 0)); st = []; }                // rmoveto
                else if (v === 22) { moveTo(x + (st[0] || 0), y); st = []; }                                // hmoveto
                else if (v === 4) { moveTo(x, y + (st[0] || 0)); st = []; }                                 // vmoveto
                else if (v === 5) { lineTo(x + (st[0] || 0), y + (st[1] || 0)); st = []; }                  // rlineto
                else if (v === 6) { lineTo(x + (st[0] || 0), y); st = []; }                                 // hlineto
                else if (v === 7) { lineTo(x, y + (st[0] || 0)); st = []; }                                 // vlineto
                else if (v === 8) { curveTo(x + st[0], y + st[1], x + st[0] + st[2], y + st[1] + st[3], x + st[0] + st[2] + st[4], y + st[1] + st[3] + st[5]); st = []; } // rrcurveto
                else if (v === 30) { var c1x = x, c1y = y + st[0], c2x = c1x + st[1], c2y = c1y + st[2], ex = c2x + st[3], ey = c2y; curveTo(c1x, c1y, c2x, c2y, ex, ey); st = []; } // vhcurveto
                else if (v === 31) { var d1x = x + st[0], d1y = y, d2x = d1x + st[1], d2y = d1y + st[2], ex2 = d2x, ey2 = d2y + st[3]; curveTo(d1x, d1y, d2x, d2y, ex2, ey2); st = []; } // hvcurveto
                else if (v === 1 || v === 3) { st = []; }                                                   // hstem/vstem
                else if (v === 10) { var idx = st.pop(); if (subrs && subrs[idx]) run(subrs[idx], dep + 1); } // callsubr
                else if (v === 11) { return; }                                                             // return
                else if (v === 14) { return; }                                                             // endchar
                else if (v === 12) {                                                                        // escape
                    var v2 = bytes[i++];
                    if (v2 === 12) { var b = st.pop(), a = st.pop(); st.push(a / b); }                     // div
                    else if (v2 === 16) {                                                                   // callothersubr
                        var othersubr = st.pop(), nargs = st.pop(), args = [];
                        for (var k = 0; k < nargs; k++) args.unshift(st.pop());
                        if (othersubr === 3) { psStack = [3]; }                                            // hint replacement
                        else if (othersubr === 0) { psStack = [args[nargs - 2], args[nargs - 1]]; }        // flex end -> final point
                        else if (othersubr === 1) { flexPts = []; psStack = []; }                          // flex start
                        else if (othersubr === 2) { psStack = []; }                                        // flex point (collected via rmoveto)
                        else { psStack = args.slice().reverse(); }
                    }
                    else if (v2 === 17) { st.push(psStack.length ? psStack.pop() : 0); }                    // pop
                    else if (v2 === 6) {                                                                     // seac (accent composition)
                        var achar = st[4], bchar = st[3], ady = st[2], adx = st[1], asb = st[0];
                        var STD = font.stdEnc || {};
                        var bn = STD[bchar], an = STD[achar];
                        if (bn && font.charStrings[bn]) run(font.charStrings[bn], dep + 1);
                        if (an && font.charStrings[an]) { var sx = sbx - asb + adx, sy = ady; var save = x, savey = y; x = sx; y = sy; cur = null; run(font.charStrings[an], dep + 1); x = save; y = savey; }
                        st = []; return;
                    }
                    else if (v2 === 7) { sbx = st[0] || 0; width = st[2] || 0; x = st[0] || 0; y = st[1] || 0; st = []; } // sbw
                    else if (v2 === 33) { x = st[0] || 0; y = st[1] || 0; st = []; }                          // setcurrentpoint
                    else { st = []; }                                                                        // dotsection/vstem3/hstem3
                }
                else { st = []; }
            }
        }
        run(cs, depth || 0);
        return { paths: paths, width: width };
    }
    var T1_STD_ENCODING = null;
    // ---------- Adobe CoolType "faux" fonts ----------
    // When a PDF uses a font it doesn't embed (e.g. Bembo), Acrobat's print
    // path emits a Type 3 "faux" font that draws each glyph from its multiple-
    // master substitute (AdobeSerifMM/AdobeSansMM) stretched to the real font's
    // widths. We can't (and needn't) emulate MM interpolation: each block
    // DECLARES the real font (/$$$FONTNAME), its metrics and every glyph's
    // width, so we emit the real font, non-embedded, with exact /Widths — what
    // the source PDF had — and drop the block from the program.
    var __fauxFonts = {};
    function extractFauxFonts(src) {
        var fonts = {}, removed = [], re = /%%BeginFont:[^\r\n]*[\r\n]+userdict \/Adobe_CTFauxDict/g, m;
        while ((m = re.exec(src))) {
            var end = src.indexOf('%%EndFont', m.index);
            if (end < 0) break;
            var block = src.slice(m.index, end);
            var name = (block.match(/\/\$\$\$FONTNAME\s*\/([^\s\/]+)/) || [])[1];
            if (!name) continue;
            var num = function (key, dflt) { var mm = block.match(new RegExp('\\/\\$\\$\\$' + key + '\\s+(-?[\\d.]+)')); return mm ? +mm[1] : dflt; };
            var bb = block.match(/\/\$\$\$FONTBBOX\s*\{\s*\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+FontMatrix transform\s+(-?[\d.]+)\s+(-?[\d.]+)/);
            var rec = fonts[name] || (fonts[name] = {
                name: name,
                serif: /AdobeSerifMM/.test(block),
                italicAngle: num('ITALICANGLE', 0), ascent: num('ASCENT', 750), descent: num('DESCENT', -250),
                capHeight: num('CAPHEIGHT', 700), stemV: num('STEMV', 80), xHeight: num('XHEIGHT', 450),
                bbox: bb ? [+bb[1], +bb[2], +bb[3], +bb[4]] : [-200, -300, 1200, 950],
                widths: {}
            });
            // glyph entries — the advance is the LAST number for X lines and the
            // second-to-last for Y/Z lines:
            //   "W 0.771 740/G X"  "V 0.398 396/a L X"  "W 1 802 46/R Y"  "0.362 0 278 0.803/Euro Z"
            var g, gre = /((?:-?[\d.]+\s+){1,4}-?[\d.]+)\s*\/([^\s\/\[\]{}()<>]+)\s+(?:L\s+)?([XYZ])(?=\s)/g;
            while ((g = gre.exec(block))) {
                var nums = g[1].trim().split(/\s+/).map(Number);
                var adv = g[3] === 'X' ? nums[nums.length - 1] : nums[nums.length - 2];
                if (Number.isFinite(adv) && adv > 0 && adv < 4000) rec.widths[g[2]] = adv;
            }
            re.lastIndex = end;
        }
        var cleaned = src;
        for (var i = removed.length - 1; i >= 0; i--) cleaned = cleaned.slice(0, removed[i][0]) + cleaned.slice(removed[i][1]);
        return { fonts: fonts, cleaned: cleaned };
    }
    function fauxSubstituteBase(rec) {
        var b = /bold|black|heavy|semibold|demi/i.test(rec.name), it = Math.abs(rec.italicAngle) > 0.5 || /italic|oblique/i.test(rec.name);
        return rec.serif ? (b && it ? 'Times-BoldItalic' : b ? 'Times-Bold' : it ? 'Times-Italic' : 'Times-Roman')
            : (b && it ? 'Helvetica-BoldOblique' : b ? 'Helvetica-Bold' : it ? 'Helvetica-Oblique' : 'Helvetica');
    }
    // Metrics/outline provider for a faux font: the substitute's outlines and
    // cmap, with the real font's advance widths.
    function fauxTtf(rec) {
        if (rec.__ttf !== undefined) return rec.__ttf;
        var sub = ttfFontBytes(fauxSubstituteBase(rec));
        if (!sub) { rec.__ttf = null; return null; }
        var upm = sub.unitsPerEm || 1000, byGid = {};
        Object.keys(rec.widths).forEach(function (gname) {
            var u = glyphToUni(gname); if (!u) return;
            var gid = sub.charToGid(u); if (gid) byGid[gid] = rec.widths[gname] * upm / 1000;
        });
        var w = Object.create(sub);
        w.advance = function (gid) { return byGid[gid] !== undefined ? byGid[gid] : sub.advance(gid); };
        rec.__ttf = w;
        return w;
    }

    function extractType1Fonts(src) {
        var fonts = {}, removed = [];
        var re = /currentfile\s+eexec/g, m;
        while ((m = re.exec(src))) {
            var eStart = m.index;
            // block start: prefer %%BeginResource, else the font dict "N dict begin"/%! header.
            var br = src.lastIndexOf('%%BeginResource', eStart);
            var pre = src.slice(Math.max(0, eStart - 8000), eStart);
            var dictStart = -1;
            var dm = pre.match(/\n\s*\d+\s+dict\s+begin/g);
            var headerIdx = pre.search(/%![^\n]*Font/);
            if (br >= 0 && eStart - br < 8000) dictStart = br;
            else if (headerIdx >= 0) dictStart = Math.max(0, eStart - 8000) + headerIdx;
            else if (dm) dictStart = src.lastIndexOf(dm[dm.length - 1], eStart);
            else dictStart = Math.max(0, eStart - 4000);
            var cleartext = src.slice(dictStart, eStart);
            // FontName
            var fn = cleartext.match(/\/FontName\s*\/([^\s]+)\s+def/);
            var name = fn ? fn[1] : null;
            var brName = br >= 0 ? (src.slice(br, eStart).match(/%%BeginResource:\s*font\s+([^\s]+)/)) : null;
            if (!name && brName) name = brName[1];
            if (!name) name = 'Font' + eStart;
            // Encoding (explicit dup C /name put)
            var enc = {};
            var er = /dup\s+(\d+)\s*\/([^\s]+)\s+put/g, em;
            while ((em = er.exec(cleartext))) enc[parseInt(em[1], 10)] = em[2];
            // eexec payload: hex or binary until cleartomark
            var ctm = src.indexOf('cleartomark', eStart);
            var payload = src.slice(eStart + m[0].length, ctm > 0 ? ctm : undefined);
            // strip the trailing 512 zeros
            payload = payload.replace(/[\s0]+$/, function (z) { return /^[\s0]+$/.test(z) && z.replace(/\s/g, '').length >= 64 ? '' : z; });
            var bytes;
            var hex = payload.replace(/^\s+/, '');
            if (/^[0-9A-Fa-f\s]+$/.test(hex.slice(0, 64))) {
                var h = hex.replace(/[^0-9A-Fa-f]/g, ''); bytes = []; for (var hi = 0; hi + 1 < h.length; hi += 2) bytes.push(parseInt(h.substr(hi, 2), 16));
            } else {
                var start = eStart + m[0].length; while (start < src.length && /\s/.test(src[start])) start++;
                bytes = []; for (var bi = start; bi < (ctm > 0 ? ctm : src.length); bi++) bytes.push(src.charCodeAt(bi) & 255);
            }
            var dec = t1Eexec(bytes, 55665, 4);
            var decStr = ''; for (var di = 0; di < dec.length; di++) decStr += String.fromCharCode(dec[di]);
            var lenIVm = decStr.match(/\/lenIV\s+(\d+)/); var lenIV = lenIVm ? parseInt(lenIVm[1], 10) : 4;
            // Subrs
            var subrs = [];
            var subrRe = /dup\s+(\d+)\s+(\d+)\s+(RD|-\|)[ ]/g, sm;
            while ((sm = subrRe.exec(decStr))) { var si = +sm[1], sl = +sm[2], off = sm.index + sm[0].length; var raw = []; for (var q = 0; q < sl; q++) raw.push(dec[off + q]); subrs[si] = t1Eexec(raw, 4330, lenIV); }
            // CharStrings
            var charStrings = {};
            var csHead = decStr.indexOf('/CharStrings');
            var scan = csHead >= 0 ? csHead : 0;
            var csRe = /\/([^\s]+)\s+(\d+)\s+(RD|-\|)[ ]/g; csRe.lastIndex = scan; var cm;
            while ((cm = csRe.exec(decStr))) { var gn = cm[1], gl = +cm[2], go = cm.index + cm[0].length; var graw = []; for (var gq = 0; gq < gl; gq++) graw.push(dec[go + gq]); charStrings[gn] = t1Eexec(graw, 4330, lenIV); csRe.lastIndex = go + gl; }
            var fmM = cleartext.match(/\/FontMatrix\s*\[([^\]]+)\]/);
            var fontMatrix = fmM ? fmM[1].trim().split(/\s+/).map(parseFloat) : [0.001, 0, 0, 0.001, 0, 0];
            // Keep the raw font program (cleartext + encrypted eexec binary + 512
            // zeros) so we can re-embed it as a PDF /FontFile → selectable/editable
            // text on re-import (real Tj, not vector outlines).
            var clearProg = src.slice(dictStart, m.index + m[0].length) + '\n';
            var z = new Array(65).join('0'); var trailProg = '\n' + z + '\n' + z + '\n' + z + '\n' + z + '\n' + z + '\n' + z + '\n' + z + '\n' + z + '\ncleartomark\n';
            fonts[name] = { encoding: enc, charStrings: charStrings, subrs: subrs, fontMatrix: fontMatrix, stdEnc: T1_STD_ENCODING,
                program: { clear: clearProg, bin: bytes, trail: trailProg }, widthCache: {} };
            removed.push([dictStart, ctm > 0 ? ctm + 'cleartomark'.length : src.length]);
        }
        if (!removed.length) return { fonts: fonts, cleaned: src };
        // Remove font blocks from source (replace with spaces to keep offsets simple).
        removed.sort(function (a, b) { return a[0] - b[0]; });
        var out = '', last = 0;
        for (var r = 0; r < removed.length; r++) { out += src.slice(last, removed[r][0]); last = removed[r][1]; }
        out += src.slice(last);
        return { fonts: fonts, cleaned: out };
    }

    // Cleartext Type 1 fonts (Acrobat's t1write: %ADOBeginSubsetFont … a plain
    // font dict whose Subrs/CharStrings are hex strings `<1C60…> |`, NOT the
    // usual `currentfile eexec` form). Same record as extractType1Fonts; the
    // embeddable program is rebuilt in the standard eexec form.
    function t1EexecEncrypt(bytes, R, prefix) {
        var c1 = 52845, c2 = 22719, r = R, out = [], all = (prefix || [0, 0, 0, 0]).concat(bytes);
        for (var i = 0; i < all.length; i++) { var c = (all[i] ^ (r >> 8)) & 255; out.push(c); r = ((c + r) * c1 + c2) & 0xffff; }
        return out;
    }
    function hexToBytes(h) { h = h.replace(/[^0-9A-Fa-f]/g, ''); var out = []; for (var i = 0; i + 1 < h.length; i += 2) out.push(parseInt(h.substr(i, 2), 16)); return out; }
    function extractCleartextType1Fonts(src) {
        // Phase 1: collect. "Initial" blocks define a subset font; Acrobat later
        // appends glyphs in "AddGlyphs" blocks (named in the header, aliased in
        // the body) as more text needs them. Missing those dropped letters
        // ("T_mes", "Bo_ton") and drew them wrong.
        var recs = {}, removed = [], re = /%ADOBeginSubsetFont:\s*(\S+)\s*(\S*)/g, m;
        var csRe = function () { return /\/([^\s\/<>{}\[\]()]+)\s*<([0-9A-Fa-f\s]*)>\s*\|-/g; };
        var encRe = function () { return /dup\s+(\d+)\s*\/([^\s\/]+)\s+put/g; };
        while ((m = re.exec(src))) {
            var end = src.indexOf('%ADOEndSubsetFont', m.index);
            if (end < 0) break;
            var block = src.slice(m.index, end);
            re.lastIndex = end;
            if (/currentfile\s+eexec/.test(block)) continue; // eexec form is handled elsewhere
            var hdrName = m[1], kind = m[2];
            if (kind === 'AddGlyphs') {
                var rec0 = recs[hdrName];
                if (!rec0) continue;
                var g, gr = csRe(); while ((g = gr.exec(block))) rec0.csEnc[g[1]] = hexToBytes(g[2]);
                var e, er0 = encRe(); while ((e = er0.exec(block))) rec0.enc[+e[1]] = e[2];
                removed.push([m.index, end + '%ADOEndSubsetFont'.length]);
                continue;
            }
            if (!/\/CharStrings/.test(block)) continue;
            var name = (block.match(/\/FontName\s*\/([^\s\/]+)\s+def/) || [])[1] || hdrName;
            var csAt = block.indexOf('/CharStrings'), privAt = block.indexOf('/Private');
            var head = block.slice(0, privAt > 0 ? privAt : csAt);
            var enc = {}, em, er = encRe();
            while ((em = er.exec(head))) enc[+em[1]] = em[2];
            var fmM = head.match(/\/FontMatrix\s*\[([^\]]+)\]/);
            var bbM = head.match(/\/FontBBox\s*[\[{]([^\]}]+)[\]}]/);
            var privText = block.slice(privAt > 0 ? privAt : 0, csAt);
            var subrsEnc = [], sm, sre = /dup\s+(\d+)\s*<([0-9A-Fa-f\s]*)>\s*\|(?!-)/g;
            while ((sm = sre.exec(privText))) subrsEnc[+sm[1]] = hexToBytes(sm[2]);
            var csEnc = {}, cm, cre = csRe(), csText = block.slice(csAt);
            while ((cm = cre.exec(csText))) csEnc[cm[1]] = hexToBytes(cm[2]);
            // Acrobat re-defines the same subset on later pages (after a page
            // save/restore) with a DIFFERENT glyph set — merge into one superset
            // (text uses the derived *1 fonts' own glyph-name encodings).
            var prior = recs[name];
            if (prior) {
                Object.keys(csEnc).forEach(function (g) { if (!prior.csEnc[g]) prior.csEnc[g] = csEnc[g]; });
                Object.keys(enc).forEach(function (c) { if (prior.enc[c] === undefined) prior.enc[c] = enc[c]; });
                if (hdrName !== name) recs[hdrName] = prior;
                removed.push([m.index, end + '%ADOEndSubsetFont'.length]);
                continue;
            }
            recs[name] = {
                name: name, enc: enc, csEnc: csEnc, subrsEnc: subrsEnc, privText: privText,
                lenIV: +((block.match(/\/lenIV\s+(\d+)/) || [])[1] || 4),
                fontMatrix: fmM ? fmM[1].trim().split(/\s+/).map(parseFloat) : [0.001, 0, 0, 0.001, 0, 0],
                bbox: bbM ? bbM[1].trim().split(/\s+/).map(Number) : [0, -250, 1000, 900]
            };
            if (hdrName !== name) recs[hdrName] = recs[name];
            removed.push([m.index, end + '%ADOEndSubsetFont'.length]);
        }
        // Phase 2: build each font (decrypted charstrings for drawing + a
        // standard eexec program for embedding) from the merged glyph set.
        var fonts = {}, built = new Set();
        Object.keys(recs).forEach(function (key) {
            var r = recs[key];
            if (built.has(r)) { fonts[key] = fonts[r.name]; return; }
            built.add(r);
            var subrs = r.subrsEnc.map(function (b) { return b ? t1Eexec(b, 4330, r.lenIV) : b; });
            var charStrings = {};
            Object.keys(r.csEnc).forEach(function (g) { charStrings[g] = t1Eexec(r.csEnc[g], 4330, r.lenIV); });
            if (!Object.keys(charStrings).length) return;
            var encLines = Object.keys(r.enc).map(function (c) { return 'dup ' + c + ' /' + r.enc[c] + ' put'; }).join('\n');
            var clear = '%!FontType1-1.0: ' + r.name + '\n12 dict begin\n/FontType 1 def\n/FontName /' + r.name + ' def\n/PaintType 0 def\n' +
                '/FontMatrix [' + r.fontMatrix.join(' ') + '] readonly def\n/Encoding 256 array\n0 1 255 {1 index exch /.notdef put} for\n' + encLines + '\nreadonly def\n' +
                '/FontBBox {' + r.bbox.join(' ') + '} readonly def\ncurrentdict end\ncurrentfile eexec\n';
            var keep = ['BlueValues', 'OtherBlues', 'FamilyBlues', 'FamilyOtherBlues', 'BlueScale', 'BlueShift', 'BlueFuzz', 'StdHW', 'StdVW', 'StemSnapH', 'StemSnapV', 'ForceBold', 'LanguageGroup', 'MinFeature', 'password', 'lenIV'];
            var priv = 'dup /Private 16 dict dup begin\n/RD{string currentfile exch readstring pop}executeonly def\n/ND{noaccess def}executeonly def\n/NP{noaccess put}executeonly def\n';
            keep.forEach(function (k) { var km = r.privText.match(new RegExp('\\/' + k + '\\s+(\\[[^\\]]*\\]|\\{[^}]*\\}|-?[\\d.]+|true|false)\\s+def')); if (km) priv += '/' + k + ' ' + km[1] + ' def\n'; });
            var otherSubrs = r.privText.match(/\/OtherSubrs\s*\[[\s\S]*?\]\s*(?:executeonly\s+)?def/);
            if (otherSubrs) priv += otherSubrs[0] + '\n';
            var parts = [], push = function (str) { for (var i = 0; i < str.length; i++) parts.push(str.charCodeAt(i) & 255); };
            push(priv);
            if (r.subrsEnc.length) {
                push('/Subrs ' + r.subrsEnc.length + ' array\n');
                for (var si = 0; si < r.subrsEnc.length; si++) { var b = r.subrsEnc[si] || t1EexecEncrypt([11], 4330, [0, 0, 0, 0]); push('dup ' + si + ' ' + b.length + ' RD '); Array.prototype.push.apply(parts, b); push(' NP\n'); }
                push('ND\n');
            }
            var gnames = Object.keys(r.csEnc);
            push('2 index /CharStrings ' + gnames.length + ' dict dup begin\n');
            gnames.forEach(function (g) { push('/' + g + ' ' + r.csEnc[g].length + ' RD '); Array.prototype.push.apply(parts, r.csEnc[g]); push(' ND\n'); });
            push('end\nend\nreadonly put\nnoaccess put\ndup/FontName get exch definefont pop\nmark currentfile closefile\n');
            var z = new Array(65).join('0'), trail = '\n' + new Array(9).join(z + '\n') + 'cleartomark\n';
            fonts[r.name] = { encoding: r.enc, charStrings: charStrings, subrs: subrs, fontMatrix: r.fontMatrix, stdEnc: T1_STD_ENCODING,
                program: { clear: clear, bin: t1EexecEncrypt(parts, 55665), trail: trail }, widthCache: {} };
            if (key !== r.name) fonts[key] = fonts[r.name];
        });
        removed.sort(function (x, y) { return x[0] - y[0]; });
        var cleaned = '', last = 0;
        for (var ri = 0; ri < removed.length; ri++) { cleaned += src.slice(last, removed[ri][0]); last = removed[ri][1]; }
        cleaned += src.slice(last);
        return { fonts: fonts, cleaned: cleaned };
    }

    // Pre-extract Type 42 fonts (embedded TrueType). We recover the raw sfnt from
    // the /sfnts hex strings, the code->glyphname /Encoding, and the glyphname->GID
    // /CharStrings, then re-embed the sfnt as a PDF Type0/CIDFontType2 font so text
    // renders as real Tj (see showType42). Removed from source so the binary/hex
    // doesn't trip the tokenizer.
    function extractType42Fonts(src) {
        var fonts = {}, removed = [];
        var re = /\/FontType\s+42\s+def/g, m;
        while ((m = re.exec(src))) {
            try {
                // block bounds: back to a resource/dict start, forward past definefont
                var pos = m.index;
                var br = src.lastIndexOf('%%BeginResource', pos);
                var db = src.lastIndexOf(' dict begin', pos);
                var db2 = src.lastIndexOf(' dict dup begin', pos);
                var start = Math.max(br, db2, db);
                if (start < 0 || pos - start > 60000) start = Math.max(0, src.lastIndexOf('\n', pos - 1));
                // back up to the line start of the chosen anchor
                start = src.lastIndexOf('\n', start - 1) + 1;
                var defAt = src.indexOf('definefont', pos);
                if (defAt < 0) { re.lastIndex = pos + 12; continue; }
                var end = src.indexOf('\n', defAt); if (end < 0) end = defAt + 10;
                var endR = src.indexOf('%%EndResource', defAt); if (endR >= 0 && endR - defAt < 200) end = src.indexOf('\n', endR); if (end < 0) end = src.length;
                var block = src.slice(start, end);
                // FontName
                var fnm = block.match(/\/FontName\s*\/([^\s/]+)/);
                var name = fnm ? fnm[1] : null;
                var brName = block.match(/%%BeginResource:\s*font\s+([^\s]+)/);
                if (!name && brName) name = brName[1];
                var defKey = src.slice(pos, defAt).match(/\/([^\s/]+)\s+currentdict\s+end\s*$/);
                if (!name && defKey) name = defKey[1];
                if (!name) name = 'TT' + pos;
                // sfnts: concatenate all hex <...> chunks inside the /sfnts [ ... ] array
                var sfIdx = block.indexOf('/sfnts');
                var sfnt = null;
                if (sfIdx >= 0) {
                    var lb = block.indexOf('[', sfIdx);
                    if (lb >= 0) {
                        // matching ] (sfnts arrays don't nest brackets)
                        var rb = block.indexOf(']', lb);
                        var arrTxt = block.slice(lb + 1, rb < 0 ? block.length : rb);
                        var hex = '', hm, hr = /<([0-9A-Fa-f\s]*)>/g;
                        while ((hm = hr.exec(arrTxt))) hex += hm[1].replace(/\s/g, '');
                        if (hex.length >= 8) { var bb = new Uint8Array(hex.length >> 1); for (var i = 0; i + 1 < hex.length; i += 2) bb[i >> 1] = parseInt(hex.substr(i, 2), 16); sfnt = bb; }
                    }
                }
                if (!sfnt) { re.lastIndex = end; continue; }   // no recoverable sfnt — skip
                // Encoding: explicit `dup C /name put`; else StandardEncoding
                var enc = {}, er = /dup\s+(\d+)\s*\/([^\s]+)\s+put/g, em;
                while ((em = er.exec(block))) enc[parseInt(em[1], 10)] = em[2];
                // CharStrings: /name GID def inside the CharStrings dict
                var cs = {}, csIdx = block.indexOf('/CharStrings');
                if (csIdx >= 0) { var csr = /\/([^\s/]+)\s+(\d+)\s+def/g; csr.lastIndex = csIdx; var cm; while ((cm = csr.exec(block))) { cs[cm[1]] = parseInt(cm[2], 10); } }
                fonts[name] = { sfnt: sfnt, encoding: enc, charstrings: cs };
                removed.push([start, end]);
                re.lastIndex = end;
            } catch (e) { re.lastIndex = m.index + 12; }
        }
        if (!removed.length) return { fonts: fonts, cleaned: src };
        removed.sort(function (a, b) { return a[0] - b[0]; });
        var out = '', last = 0;
        for (var r = 0; r < removed.length; r++) { if (removed[r][0] < last) continue; out += src.slice(last, removed[r][0]); last = removed[r][1]; }
        out += src.slice(last);
        return { fonts: fonts, cleaned: out };
    }

    // ASCII85 / ASCIIHex → raw bytes. We decode to binary and embed images with
    // only their native filter (/DCTDecode, /CCITTFaxDecode or none), because
    // KeyPDF's own PDF renderer doesn't chain through /ASCII85Decode.
    function decodeA85(t) {
        var out = [], tup = 0, cnt = 0, i = 0, n = t.length;
        for (; i < n; i++) {
            var c = t[i];
            if (c === '~') break;
            if (c === 'z' && cnt === 0) { out.push(0, 0, 0, 0); continue; }
            var v = c.charCodeAt(0) - 33; if (v < 0 || v > 84) continue;
            tup = tup * 85 + v; cnt++;
            if (cnt === 5) { out.push((tup >>> 24) & 255, (tup >>> 16) & 255, (tup >>> 8) & 255, tup & 255); tup = 0; cnt = 0; }
        }
        if (cnt > 0) { for (var k = cnt; k < 5; k++) tup = tup * 85 + 84; for (var b = 0; b < cnt - 1; b++) out.push((tup >>> (24 - b * 8)) & 255); }
        return out;
    }
    function decodeHex(t) { var out = [], h = ''; for (var i = 0; i < t.length; i++) { var c = t[i]; if (c === '>') break; if (/[0-9A-Fa-f]/.test(c)) h += c; } if (h.length % 2) h += '0'; for (var j = 0; j + 1 < h.length; j += 2) out.push(parseInt(h.substr(j, 2), 16)); return out; }
    // PostScript / PDF RunLengthDecode: length byte L → L<128 copies L+1 literal
    // bytes; L>128 repeats the next byte 257-L times; L===128 is EOD. `maxLen`
    // stops early (a readstring pulls a fixed row width from the filtered stream).
    function runLengthDecode(data, maxLen) {
        var out = [], i = 0, n = data.length;
        while (i < n && (maxLen == null || out.length < maxLen)) {
            var L = data[i++];
            if (L === 128) break;
            if (L < 128) { for (var j = 0; j <= L && i < n; j++) out.push(data[i++]); }
            else { var b = i < n ? data[i++] : 0, rep = 257 - L; for (var k = 0; k < rep; k++) out.push(b); }
        }
        return out;
    }
    function strBytes(s) { var o = [], i = 0; for (; i < s.length; i++) o.push(s.charCodeAt(i) & 255); return o; }

    // Pre-scan `image`/`imagemask` operators and capture each one's encoded data so
    // it can be re-embedded as a PDF image XObject (the interpreter can't recover
    // inline `currentfile` data after tokenising). We REPACKAGE the data with PDF
    // filters (no decode): ASCII85 stays /ASCII85Decode, hex → /ASCIIHexDecode,
    // then /DCTDecode or /CCITTFaxDecode as the source had. Returns them in source
    // order; the interpreter consumes them in execution order (linear content).
    function extractImages(src) {
        var images = [], removed = [];
        var re = />>\s*(image|imagemask)\b/g, m;
        while ((m = re.exec(src))) {
            try {
                var op = m[1], dictEnd = m.index;
                // Balance-match the '<<' that OPENS this image dict. A dict-form image
                // can nest a DecodeParms subdict (e.g. CCITT << /K -1 /Columns .. >>),
                // so a naive lastIndexOf('<<') lands on the params dict — which lacks
                // /Width and gets skipped, dropping the image and shifting every later
                // one onto the wrong page. Walk left counting >> (deeper) / << (shallower).
                var ds = -1, depth = 1, k = dictEnd;
                while (k > 1 && depth > 0) {
                    var c2 = src.substr(k - 2, 2);
                    if (c2 === '>>') { depth++; k -= 2; }
                    else if (c2 === '<<') { depth--; if (depth === 0) { ds = k - 2; break; } k -= 2; }
                    else k--;
                }
                if (ds < 0) ds = src.lastIndexOf('<<', dictEnd);
                if (ds < 0) continue;
                var dict = src.slice(ds, dictEnd);
                var w = +(dict.match(/\/Width\s+(\d+)/) || [])[1], h = +(dict.match(/\/Height\s+(\d+)/) || [])[1];
                if (!w || !h) continue;
                var bpc = +(dict.match(/\/BitsPerComponent\s+(\d+)/) || [])[1] || (op === 'imagemask' ? 1 : 8);
                var isMask = op === 'imagemask' || /\/ImageMask\s+true/.test(dict);
                var decode = (dict.match(/\/Decode\s*\[([^\]]*)\]/) || [])[1] || null;
                var pre = src.slice(Math.max(0, ds - 120), ds);
                var csAll = pre.match(/\/(DeviceRGB|DeviceGray|DeviceCMYK)\s+setcolorspace/g);
                var cs = csAll ? csAll[csAll.length - 1].match(/Device\w+/)[0] : (bpc === 1 && !isMask ? 'DeviceGray' : (isMask ? null : 'DeviceRGB'));
                // Do not write redundant default Decode arrays. In particular,
                // KeyPDF's CCITT render path distinguishes an absent default from
                // an explicit [0 1] and can invert/fill a valid fax page otherwise.
                var decodeNorm = decode && decode.trim().replace(/\s+/g, ' ');
                if ((!isMask && cs === 'DeviceGray' && decodeNorm === '0 1') ||
                    (!isMask && cs === 'DeviceRGB' && decodeNorm === '0 1 0 1 0 1') ||
                    (!isMask && cs === 'DeviceCMYK' && decodeNorm === '0 1 0 1 0 1 0 1')) decode = null;
                var isCCITT = /CCITTFaxDecode/.test(dict), isDCT = /DCTDecode/.test(dict), isFlate = /FlateDecode/.test(dict), isLZW = /LZWDecode/.test(dict);
                var filter = null, bytes = null;   // native image filter + decoded binary
                if (/currentfile/.test(dict)) {
                    var afterOp = m.index + m[0].length, end = src.indexOf('~>', afterOp);
                    if (end < 0) continue;
                    bytes = decodeA85(src.slice(afterOp, end).replace(/^\s+/, ''));
                    // Preserve the native image filter after stripping the outer
                    // ASCII85 transport.  Omitting CCITTFaxDecode embeds compressed
                    // fax bytes as if they were raw 1-bit pixels, which turns scan
                    // pages into almost solid black rectangles on re-import.
                    filter = isCCITT ? '/CCITTFaxDecode' : isDCT ? '/DCTDecode' : isFlate ? '/FlateDecode' : isLZW ? '/LZWDecode' : null;
                    // Raw ASCII85 (not a hex string) trips the tokenizer — it contains
                    // ( ) < > [ ] chars — so strip it from the source; the `image` op
                    // stays and consumes this pre-extracted block in order.
                    removed.push([afterOp, end + 2]);
                    // CRITICAL: skip the scan PAST this A85 block. ASCII85 bytes span
                    // 33..117 which includes '>' and the letters of "image", so the
                    // `>> image` regex WOULD false-match inside the data → an extra
                    // bogus/mis-counted image that shifts every later one onto the
                    // wrong page (images shuffle across pages).
                    re.lastIndex = end + 2;
                } else {
                    var hex = '', kpi = src.lastIndexOf('/KPcc', ds);
                    // Each image emits its own `/KPcc [<hex>] def` immediately before its
                    // `mark { << imagedict >> image`, so the nearest one before ds is ours.
                    // No tight distance cap — a large CCITT/raster bitmap's hex easily
                    // exceeds 20k chars (was silently dropping big images → page shuffle).
                    if (kpi >= 0 && ds - kpi < 80000000) { var kpm = src.slice(kpi, ds).match(/\[([\s\S]*)\]\s*def/); if (kpm) { var hm, hr = /<([0-9A-Fa-f\s]*)>/g; while ((hm = hr.exec(kpm[1]))) hex += hm[1].replace(/\s/g, ''); } }
                    if (!hex) { var dm = dict.match(/\/DataSource\s*<([0-9A-Fa-f\s]*)>/); if (dm) hex = dm[1].replace(/\s/g, ''); }
                    if (!hex) continue;
                    bytes = decodeHex(hex);
                    filter = isCCITT ? '/CCITTFaxDecode' : isDCT ? '/DCTDecode' : isLZW ? '/LZWDecode' : null;
                }
                if (!bytes || !bytes.length) continue;
                var ccittParms = null;
                if (isCCITT) {
                    var rowsMatch = dict.match(/\/Rows\s+(\d+)/);
                    ccittParms = '<< /K ' + ((dict.match(/\/K\s+(-?\d+)/) || [])[1] || '0') + ' /Columns ' + ((dict.match(/\/Columns\s+(\d+)/) || [])[1] || w) + (rowsMatch ? ' /Rows ' + rowsMatch[1] : '') + (/\/BlackIs1\s+true/.test(dict) ? ' /BlackIs1 true' : '') + (/\/EncodedByteAlign\s+true/.test(dict) ? ' /EncodedByteAlign true' : '') + ' >>';
                    // KeyPDF can display source CCITT PDFs, but its lazy path for
                    // newly generated PDFs may treat the compressed stream as raw
                    // samples and paint a black page. Decode here when the shared
                    // decoder is available. The result is normal packed 1-bpp data,
                    // so the returned PDF is portable and needs no fax filter.
                    try {
                        var ccDecoder = global && global.ccittDecoder && global.ccittDecoder.decodeCcitt;
                        if (typeof ccDecoder === 'function') {
                            var K = parseInt((dict.match(/\/K\s+(-?\d+)/) || [])[1] || '0', 10);
                            var columns = parseInt((dict.match(/\/Columns\s+(\d+)/) || [])[1] || String(w), 10);
                            var rows = parseInt((dict.match(/\/Rows\s+(\d+)/) || [])[1] || String(h), 10);
                            var raw = ccDecoder(new Uint8Array(bytes), { K: K, Columns: columns, Rows: rows,
                                BlackIs1: /\/BlackIs1\s+true/.test(dict), EndOfBlock: !/\/EndOfBlock\s+false/.test(dict),
                                EndOfLine: /\/EndOfLine\s+true/.test(dict), EncodedByteAlign: /\/EncodedByteAlign\s+true/.test(dict) });
                            if (raw && raw.bytes) raw = raw.bytes;
                            if (raw && raw.length >= Math.ceil(w / 8) * h) {
                                bytes = raw; filter = null; ccittParms = null;
                            }
                        }
                    } catch (e) { /* retain the original CCITT stream */ }
                }
                images.push({ __srcIndex: m.index, opStart: m.index + m[0].lastIndexOf(op), opEnd: m.index + m[0].length, operator: op, isMask: isMask, w: w, h: h, bpc: bpc, cs: cs, decode: decode, filter: filter, bytes: bytes, ccittParms: ccittParms });
            } catch (e) { }
        }

        // Multi-source (and proc-based) `colorimage` — the GIMP / PS Level-2 form:
        //   W H bits [matrix] {rproc}{gproc}{bproc} true N colorimage <data…>
        // where each proc reads a scanline through currentfile / filter chains
        // (ASCII85Decode + RunLengthDecode). The data follows the operator as
        // `~>`-terminated ASCII85 chunks, N per row (R,G,B interleaved by row).
        // dict-form `>> image` never matches this, so it rendered blank. Decode
        // the chunks into one raster and register it like any other image.
        try {
            var cim = /(\d+)\s+(\d+)\s+(\d+)\s*(?:%[^\n]*\n\s*)*\[[^\]]*\]([\s\S]{0,4000}?)\b(true|false)\s+(\d+)\s*(?:%[^\n]*\n\s*)*colorimage\b/g, cm;
            while ((cm = cim.exec(src))) {
                var iw = +cm[1], ih = +cm[2], ibpc = +cm[3], mid = cm[4], ncomp = +cm[6];
                if (!iw || !ih || !ncomp || ibpc !== 8 || cm[5] !== 'true') continue;
                if (!/currentfile/.test(mid)) continue;   // only the proc/currentfile data form
                var useA85 = /ASCII85Decode/.test(mid), useRLE = /RunLengthDecode/.test(mid), useHexF = /ASCIIHexDecode/.test(mid);
                var rowLen = Math.max(1, Math.floor(iw * ibpc / 8));
                var dataStart = cm.index + cm[0].length;
                var need = ih * ncomp;
                var endMark = src.indexOf('%%EndData', dataStart);
                var endLimit = endMark >= 0 ? endMark : src.length;
                // Strip DSC comment lines (e.g. %%BeginData) from the data region so
                // their letters aren't mistaken for ASCII85 payload.
                var region = src.slice(dataStart, endLimit).replace(/^[ \t]*%%[^\n]*\n?/gm, '');
                var parts = region.split('~>');
                if (parts.length - 1 < need) continue;    // not enough chunks — leave untouched
                var rowsData = [];
                for (var ci = 0; ci < need; ci++) {
                    var chunk = parts[ci];
                    var raw = useA85 ? decodeA85(chunk + '~>') : (useHexF ? decodeHex(chunk) : strBytes(chunk));
                    rowsData.push(useRLE ? runLengthDecode(raw, rowLen) : raw);
                }
                var outComp = ncomp;
                var csName = ncomp === 4 ? 'DeviceCMYK' : ncomp === 3 ? 'DeviceRGB' : 'DeviceGray';
                var buf = new Array(iw * ih * outComp);
                // Keep source row order; runtime ImageMatrix controls orientation.
                for (var ry = 0; ry < ih; ry++) {
                    var srcRow = ry;
                    for (var rc = 0; rc < outComp; rc++) {
                        var rd = rowsData[srcRow * ncomp + rc] || [];
                        for (var rx = 0; rx < iw; rx++) buf[(ry * iw + rx) * outComp + rc] = rd[rx] || 0;
                    }
                }
                images.push({ __srcIndex: cm.index, opStart: dataStart - 'colorimage'.length, opEnd: dataStart, operator: 'colorimage', isMask: false, w: iw, h: ih, bpc: 8, cs: csName, decode: null, filter: null, bytes: buf, ccittParms: null });
                // Remove the encoded data (through %%EndData) so the tokenizer skips
                // it; the `colorimage` operator itself stays and places this block.
                removed.push([dataStart, endMark >= 0 ? endMark + '%%EndData'.length : endLimit]);
            }
        } catch (e) { console.warn('[postscript] colorimage extract failed:', e && e.message); }

        // Emit images in source order (dict-form + colorimage passes interleave).
        images.sort(function (a, b) { return (a.__srcIndex || 0) - (b.__srcIndex || 0); });
        images.forEach(function (image, i) { removed.push([image.opStart, image.opEnd, ' __kp_image_' + i + ' ']); });

        var cleaned = src;
        if (removed.length) {
            removed.sort(function (a, b) { return a[0] - b[0]; });
            cleaned = ''; var last = 0;
            for (var r = 0; r < removed.length; r++) { if (removed[r][0] < last) continue; cleaned += src.slice(last, removed[r][0]) + (removed[r][2] || '\n'); last = removed[r][1]; }
            cleaned += src.slice(last);
        }
        return { images: images, cleaned: cleaned };
    }

    // Minimal StandardEncoding (printable ASCII) — enough to name base-14 glyphs
    // when a font isn't reencoded; reencoding (dvips TeXBase1Encoding) overrides it.
    var STD_ENCODING = (function () {
        var e = {}, i;
        var ascii = "space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at".split(' ');
        for (i = 0; i < ascii.length; i++) e[32 + i] = ascii[i];
        for (i = 0; i < 26; i++) e[65 + i] = String.fromCharCode(65 + i);
        var p1 = "bracketleft backslash bracketright asciicircum underscore quoteleft".split(' ');
        for (i = 0; i < p1.length; i++) e[91 + i] = p1[i];
        for (i = 0; i < 26; i++) e[97 + i] = String.fromCharCode(97 + i);
        var p2 = "braceleft bar braceright asciitilde".split(' ');
        for (i = 0; i < p2.length; i++) e[123 + i] = p2[i];
        var extra = '161 exclamdown 162 cent 163 sterling 164 fraction 165 yen 166 florin 167 section 168 currency 169 quotesingle 170 quotedblleft 171 guillemotleft 172 guilsinglleft 173 guilsinglright 174 fi 175 fl 177 endash 178 dagger 179 daggerdbl 180 periodcentered 182 paragraph 183 bullet 184 quotesinglbase 185 quotedblbase 186 quotedblright 187 guillemotright 188 ellipsis 189 perthousand 191 questiondown 193 grave 194 acute 195 circumflex 196 tilde 197 macron 198 breve 199 dotaccent 200 dieresis 202 ring 203 cedilla 205 hungarumlaut 206 ogonek 207 caron 208 emdash 225 AE 227 ordfeminine 232 Lslash 233 Oslash 234 OE 235 ordmasculine 241 ae 245 dotlessi 248 lslash 249 oslash 250 oe 251 germandbls'.split(' ');
        for (i = 0; i < extra.length; i += 2) e[Number(extra[i])] = extra[i + 1];
        return e;
    })();

    // ---------- interpreter ----------
    var MARK = { mark: true };
    var NULLOBJ = { nullobj: true };

    function PSError(m) { this.message = m; }
    PSError.prototype = Object.create(Error.prototype);
    PSError.prototype.name = 'PostScriptError';
    PSError.prototype.constructor = PSError;

    function createInterp(embeddedFonts, imageBlocks, embeddedT42, options) {
        options = options || {};
        var sourceFile = null, objectFormat = nativeLittleEndian ? 2 : 1;
        function inputFile(data) { return { file: true, data: data, pos: 0, closed: false }; }
        function scanObject(file) {
            var ts = tokenize(file.data.slice(file.pos), 1, objectFormat !== 0); if (!ts.length) { file.pos = file.data.length; return null; }
            var t = ts[0]; file.pos += t.end;
            if (t.bool !== undefined) return t.bool;
            if (t.d === '{') {
                var body = [], item;
                while ((item = scanObject(file)) !== null && item.d !== '}') body.push(item);
                if (!item) throw new PSError('syntaxerror: unterminated procedure');
                return { proc: body };
            }
            if (t.immediate !== undefined) { var value = lookup(t.immediate); if (value === undefined) throw new PSError('undefined: ' + t.immediate); return value; }
            return t;
        }
        // Runaway-loop guard proportional to the program: a fixed cap killed
        // legitimate large jobs (a 29 MB Acrobat print with 250+ images).
        var steps = 0, maxSteps = options.maxSteps || Math.max(2000000, (Number(options.srcLength) || 0) * 8);
        var diagnostics = options.diagnostics || [], reported = new Map();
        function report(message, operator) {
            var key = message + ':' + (operator || '');
            if (reported.has(key)) { reported.get(key).count++; return; }
            if (reported.size >= 100) return;
            var item = { message: message, operator: operator || null, count: 1 };
            reported.set(key, item); diagnostics.push(item);
            if (typeof options.onWarning === 'function') options.onWarning(item);
        }
        function tick() { if (++steps > maxSteps) { var e = new PSError('limitcheck: execution budget exceeded'); e.fatal = true; throw e; } }
        imageBlocks = imageBlocks || [];
        var selectedImage = null; // bound to the source operator, not execution order
        var imgSeq = 0;            // XObject resource counter
        var t1fonts = embeddedFonts || {};
        var ops = [];               // operand stack
        var content = [];           // PDF content-stream pieces (current page)
        var pages = [];             // finished pages: { content, box, images }
        var curImages = [];         // image XObjects placed on the current page
        var curShadings = [];       // /Shading resources placed on the current page
        var shSeq = 0;
        var curPatterns = [];       // /Pattern resources placed on the current page
        var patSeq = 0;
        var glyphWx = 0, glyphWy = 0;
        var muted = 0;
        var curBox = options.box || [0, 0, 612, 792];
        var pageDevice = new Map([['PageSize', { arr: [curBox[2] - curBox[0], curBox[3] - curBox[1]] }]]);
        var fonts = {};             // fontKey -> {res:'F1', base:'Helvetica'}
        var fontSeq = 0;
        var usedFontOrder = [];
        // Embedded Type 1 fonts get their OWN PDF font resource so `show` emits
        // real, selectable/editable text (Tj) instead of vector outlines.
        var t1res = {};             // fontName -> {res, font, usedCodes:{}, order:[]}
        function encodingKey(encoding) { return encoding ? Object.keys(encoding).sort(function (a, b) { return a - b; }).map(function (c) { return c + ':' + encoding[c]; }).join(',') : ''; }
        function ensureT1Res(name, font, encoding) {
            var key = name + '\0' + encodingKey(encoding);
            if (!t1res[key]) { fontSeq++; t1res[key] = { res: 'F' + fontSeq, font: font, name: name, usedCodes: {}, order: [] }; }
            return t1res[key];
        }
        var t42fonts = embeddedT42 || {};   // Type 42 (embedded TrueType) fonts
        var t42res = {};            // fontName -> {res, name, sfnt, ttf, usedGids:{gid:w}}
        function ensureT42Res(name, rec) {
            if (!t42res[name]) { fontSeq++; t42res[name] = { res: 'F' + fontSeq, name: name, sfnt: rec.sfnt, ttf: (function () { try { return parseTTF(rec.sfnt); } catch (e) { return null; } })(), usedGids: {} }; }
            return t42res[name];
        }

        // graphics state
        var gs = {
            clip: [],
            ctm: [1, 0, 0, 1, 0, 0],
            color: { op: 'g', v: [0] },
            lineWidth: 1, lineCap: 0, lineJoin: 0, miter: 10,
            dash: [[], 0],
            font: null // {base, size}
        };
        var gstack = [];
        var pathOps = '';           // baked DEVICE-space path (for fill/clip/uniform stroke)
        var pathUser = '';          // USER-space path (for anisotropic stroke)
        var pathCTM = null;         // CTM the current path began under
        var pathMixed = false;      // true if the CTM changed mid-path (multi-CTM)
        var pathBandEO = false;     // path is a strokepath band → even-odd fill/clip
        var cux = 0, cuy = 0;       // current point (user space, for rmoveto/rlineto)
        var cpx = 0, cpy = 0;       // current point in DEVICE coords (PS keeps it
                                    // device-fixed; text is placed here even if the
                                    // CTM changed between moveto and show)
        var haveCP = false;
        // charpath defers the glyph outlines to the following paint operator, so
        // stroked/filled/clipped text stays REAL PDF text (render modes) instead
        // of being converted to raw path outlines.
        var pendingText = null;     // { str, ctm, cux, cuy, font }

        // dict stack (systemdict added below; userdict on top)
        var userdict = new Map();
        var systemdict = new Map();
        systemdict.set('languagelevel', options.languageLevel || 2);
        systemdict.set('version', { str: '3010.000' });
        var dictstack = [systemdict, userdict];

        function push(v) { ops.push(v); }
        function pop() { if (!ops.length) throw new PSError('stackunderflow'); return ops.pop(); }
        function popNum() { var v = pop(); if (typeof v !== 'number') throw new PSError('typecheck (number)'); return v; }
        function num2(a) { return (Math.round(a * 1000) / 1000); }

        function apply(x, y) { var m = gs.ctm; return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
        function ctmScale() { var m = gs.ctm; return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1; }

        // Emission: path POINTS are baked to device coords at construction time
        // (PostScript device-space semantics — a CTM change mid-path, or between
        // building and painting, affects only later geometry). We ALSO keep a
        // user-space copy of the path + the CTM it was built under, so a stroke
        // under a NON-UNIFORM CTM can be re-emitted as `q <cm> … S Q` to get the
        // anisotropic pen PostScript produces (which a single baked width can't).
        function emit(s) { if (!muted) content.push(s); }
        function beginPaint() { emit('q'); (gs.clip || []).forEach(function (c) { emit(c.path + c.rule + ' n'); }); }
        function fmtCtm(m) { return num2(m[0]) + ' ' + num2(m[1]) + ' ' + num2(m[2]) + ' ' + num2(m[3]) + ' ' + num2(m[4]) + ' ' + num2(m[5]); }
        function colorFill() { var c = gs.color; return c.v.map(num2).join(' ') + ' ' + c.op; }
        function colorStroke() { var c = gs.color; return c.v.map(num2).join(' ') + ' ' + c.op.toUpperCase(); }
        function resetPath() { pathOps = ''; pathUser = ''; pathCTM = null; pathMixed = false; pathBandEO = false; haveCP = false; }

        function flushStroke() {
            if (!pathOps) return;
            var inverse = invm(gs.ctm); if (!inverse) throw new PSError('undefinedresult');
            // The path is fixed in device space, but the pen uses the CTM at
            // stroke time, including changes made after path construction.
            beginPaint(); emit(fmtCtm(gs.ctm) + ' cm'); emit(colorStroke());
            emit(num2(gs.lineWidth) + ' w'); emit(gs.lineCap + ' J'); emit(gs.lineJoin + ' j'); emit(num2(gs.miter) + ' M');
            emit('[' + gs.dash[0].map(num2).join(' ') + '] ' + num2(gs.dash[1]) + ' d');
            emit(reprojectPath(pathOps, inverse) + 'S'); emit('Q');
            resetPath();
        }
        function pathCommands(path) {
            var tokens = path.trim().split(/\s+/), numbers = [], result = [];
            tokens.forEach(function (t) { if (/^[mlch]$/.test(t)) { result.push({ op: t, p: numbers }); numbers = []; } else if (t) numbers.push(Number(t)); });
            return result;
        }
        function reprojectPath(path, m) {
            return pathCommands(path).map(function (c) { var p = []; for (var i = 0; i < c.p.length; i += 2) { var x = c.p[i], y = c.p[i + 1]; p.push(num2(m[0] * x + m[2] * y + m[4]), num2(m[1] * x + m[3] * y + m[5])); } return (p.length ? p.join(' ') + ' ' : '') + c.op + '\n'; }).join('');
        }
        function replaceDevicePath(path) { pathOps = path; pathUser = reprojectPath(path, invm(gs.ctm) || [1, 0, 0, 1, 0, 0]); pathCTM = gs.ctm.slice(); pathMixed = false; var commands = pathCommands(path), start; haveCP = false; commands.forEach(function (c) { if (c.op === 'm') start = c.p; if (c.p.length) { cpx = c.p[c.p.length - 2]; cpy = c.p[c.p.length - 1]; haveCP = true; } else if (c.op === 'h' && start) { cpx = start[0]; cpy = start[1]; } }); syncCurrentPoint(); }
        function flattenedSubpaths(path) {
            var result = [], current, point;
            function line(p) { current.points.push(p); point = p; }
            function curve(a, b, c, d, depth) {
                var dx = d[0] - a[0], dy = d[1] - a[1], len = Math.hypot(dx, dy);
                var error = len ? Math.max(Math.abs(dy * (b[0] - a[0]) - dx * (b[1] - a[1])), Math.abs(dy * (c[0] - a[0]) - dx * (c[1] - a[1]))) / len : Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - a[0], c[1] - a[1]));
                if (depth >= 12 || error < 0.1) { line(d); return; }
                function mid(p, q) { return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; }
                var ab = mid(a, b), bc = mid(b, c), cd = mid(c, d), abc = mid(ab, bc), bcd = mid(bc, cd), center = mid(abc, bcd);
                curve(a, ab, abc, center, depth + 1); curve(center, bcd, cd, d, depth + 1);
            }
            pathCommands(path).forEach(function (c) {
                if (c.op === 'm') { point = c.p.slice(); current = { points: [point], closed: false }; result.push(current); }
                else if (current && c.op === 'l') line(c.p.slice());
                else if (current && c.op === 'c') curve(point, c.p.slice(0, 2), c.p.slice(2, 4), c.p.slice(4, 6), 0);
                else if (current && c.op === 'h') { current.closed = true; point = current.points[0]; }
            });
            return result;
        }
        function polygonsToPath(paths) { return paths.map(function (path) { return path.points.map(function (p, i) { return num2(p[0]) + ' ' + num2(p[1]) + (i ? ' l\n' : ' m\n'); }).join('') + (path.closed ? 'h\n' : ''); }).join(''); }
        function strokeOutline(path) {
            var inverse = invm(gs.ctm); if (!inverse) throw new PSError('undefinedresult');
            var paths = flattenedSubpaths(reprojectPath(path, inverse)), polygons = [], radius = gs.lineWidth / 2;
            function polygon(points) { var area = 0; for (var i = 0; i < points.length; i++) { var a = points[i], b = points[(i + 1) % points.length]; area += a[0] * b[1] - a[1] * b[0]; } if (area > 0) points.reverse(); polygons.push({ points: points, closed: true }); }
            function circle(p) { var pts = []; for (var i = 0; i < 32; i++) pts.push([p[0] + radius * Math.cos(i * Math.PI / 16), p[1] + radius * Math.sin(i * Math.PI / 16)]); polygon(pts); }
            function segment(a, b, startCap, endCap) {
                var dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy); if (!len) { if (gs.lineCap === 1) circle(a); return; }
                var ux = dx / len, uy = dy / len, nx = -uy * radius, ny = ux * radius;
                if (gs.lineCap === 2) { if (startCap) a = [a[0] - ux * radius, a[1] - uy * radius]; if (endCap) b = [b[0] + ux * radius, b[1] + uy * radius]; }
                polygon([[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny]]);
                if (gs.lineCap === 1) { if (startCap) circle(a); if (endCap) circle(b); }
            }
            paths.forEach(function (path) {
                var p = path.points.slice(); if (path.closed && p.length > 1) p.push(p[0]);
                var dash = gs.dash[0].slice(); if (dash.length % 2) dash = dash.concat(dash);
                var total = dash.reduce(function (a, b) { return a + b; }, 0), di = 0, remaining = dash[0], phase = total ? ((gs.dash[1] % total) + total) % total : 0;
                if (total) { while (phase >= remaining) { phase -= remaining; di = (di + 1) % dash.length; remaining = dash[di]; } remaining -= phase; }
                for (var i = 1; i < p.length; i++) {
                    if (!total) segment(p[i - 1], p[i], !path.closed && i === 1, !path.closed && i === p.length - 1);
                    else { var a = p[i - 1], b = p[i], len = Math.hypot(b[0] - a[0], b[1] - a[1]), done = 0; while (done < len) { tick(); if (remaining <= 1e-12) { di = (di + 1) % dash.length; remaining = dash[di]; continue; } var take = Math.min(remaining, len - done); if (di % 2 === 0) segment([a[0] + (b[0] - a[0]) * done / len, a[1] + (b[1] - a[1]) * done / len], [a[0] + (b[0] - a[0]) * (done + take) / len, a[1] + (b[1] - a[1]) * (done + take) / len], true, true); remaining -= take; done += take; } }
                }
                if (!total) for (var i = path.closed ? 0 : 1; i < p.length - 1; i++) {
                    var prev = p[(i + p.length - 2) % (p.length - 1)], at = p[i], next = p[i + 1];
                    if (gs.lineJoin === 1) { circle(at); continue; }
                    var ax = at[0] - prev[0], ay = at[1] - prev[1], bx = next[0] - at[0], by = next[1] - at[1], al = Math.hypot(ax, ay), bl = Math.hypot(bx, by); if (!al || !bl) continue;
                    ax /= al; ay /= al; bx /= bl; by /= bl; var cross = ax * by - ay * bx; if (Math.abs(cross) < 1e-8) continue;
                    var sign = cross > 0 ? -1 : 1, a = [at[0] - ay * radius * sign, at[1] + ax * radius * sign], b = [at[0] - by * radius * sign, at[1] + bx * radius * sign];
                    var t = ((b[0] - a[0]) * by - (b[1] - a[1]) * bx) / cross, m = [a[0] + ax * t, a[1] + ay * t];
                    polygon(gs.lineJoin === 0 && Math.hypot(m[0] - at[0], m[1] - at[1]) <= gs.miter * radius ? [at, a, m, b] : [at, a, b]);
                }
            });
            return reprojectPath(polygonsToPath(polygons), gs.ctm);
        }
        function pointInPath(path, x, y, even) {
            var winding = 0, boundary = false;
            flattenedSubpaths(path).forEach(function (sub) { var p = sub.points; for (var i = 0; i < p.length; i++) { var a = p[i], b = p[(i + 1) % p.length], cross = (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]); if (Math.abs(cross) < 1e-7 && x >= Math.min(a[0], b[0]) && x <= Math.max(a[0], b[0]) && y >= Math.min(a[1], b[1]) && y <= Math.max(a[1], b[1])) boundary = true; if (a[1] <= y && b[1] > y && cross > 0) winding++; else if (a[1] > y && b[1] <= y && cross < 0) winding--; } });
            return boundary || (even ? Math.abs(winding) % 2 === 1 : winding !== 0);
        }
        function registerPattern(rec) {
            for (var i = 0; i < curPatterns.length; i++) if (curPatterns[i].rec === rec) return curPatterns[i].name;
            var nm = 'P' + (++patSeq);
            curPatterns.push({ name: nm, rec: rec });
            return nm;
        }
        function flushFill(even) {
            if (!pathOps) return;
            beginPaint();
            if (gs.fillPattern) {
                var pn = registerPattern(gs.fillPattern);
                emit('/Pattern cs /' + pn + ' scn');
                emit(pathOps + (even || pathBandEO ? 'f*' : 'f'));
                emit('Q');
                resetPath();
                return;
            }
            emit(colorFill());
            emit(pathOps + (even || pathBandEO ? 'f*' : 'f'));
            emit('Q');
            resetPath();
        }
        function startPath() { if (!pathOps) { pathCTM = gs.ctm.slice(); pathMixed = false; } }
        function setCP(x, y) { var m = gs.ctm; cux = x; cuy = y; cpx = m[0] * x + m[2] * y + m[4]; cpy = m[1] * x + m[3] * y + m[5]; haveCP = true; }
        function bakePt(x, y) { var m = gs.ctm; return num2(m[0] * x + m[2] * y + m[4]) + ' ' + num2(m[1] * x + m[3] * y + m[5]); }
        function moveto(x, y) { startPath(); pathOps += bakePt(x, y) + ' m\n'; pathUser += num2(x) + ' ' + num2(y) + ' m\n'; setCP(x, y); }
        function lineto(x, y) { startPath(); pathOps += bakePt(x, y) + ' l\n'; pathUser += num2(x) + ' ' + num2(y) + ' l\n'; setCP(x, y); }
        function curveto(x1, y1, x2, y2, x3, y3) {
            startPath();
            pathOps += bakePt(x1, y1) + ' ' + bakePt(x2, y2) + ' ' + bakePt(x3, y3) + ' c\n';
            pathUser += num2(x1) + ' ' + num2(y1) + ' ' + num2(x2) + ' ' + num2(y2) + ' ' + num2(x3) + ' ' + num2(y3) + ' c\n';
            setCP(x3, y3);
        }
        // arc as cubic bezier segments (user space), then transform.
        function arc(cx, cy, r, a0, a1, ccw) {
            var seg = [], step = ccw ? -Math.PI / 2 : Math.PI / 2;
            a0 = a0 * Math.PI / 180; a1 = a1 * Math.PI / 180;
            if (!ccw) { while (a1 < a0) a1 += 2 * Math.PI; } else { while (a1 > a0) a1 -= 2 * Math.PI; }
            var start = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)];
            if (haveCP) lineto(start[0], start[1]); else moveto(start[0], start[1]);
            // 90° bezier segments (k=4/3·tan(θ/4) is near-exact at 90°). Finer
            // segments add control points that rasterise fill edges slightly
            // differently — 90° tracks a native arc device best.
            var SEG = Math.PI / 2;
            var ang = a0, dir = ccw ? -1 : 1, remain = Math.abs(a1 - a0);
            while (remain > 1e-6) {
                var seglen = Math.min(SEG, remain);
                var d = seglen * dir;
                var na = ang + d;
                var k = 4 / 3 * Math.tan(d / 4);
                var p0 = [cx + r * Math.cos(ang), cy + r * Math.sin(ang)];
                var p3 = [cx + r * Math.cos(na), cy + r * Math.sin(na)];
                var c1 = [p0[0] - k * r * Math.sin(ang), p0[1] + k * r * Math.cos(ang)];
                var c2 = [p3[0] + k * r * Math.sin(na), p3[1] - k * r * Math.cos(na)];
                curveto(c1[0], c1[1], c2[0], c2[1], p3[0], p3[1]);
                ang = na; remain -= seglen;
            }
        }

        function saveGS() { gstack.push({ halftone: gs.halftone, sa: gs.sa, opm: gs.opm, overprint: gs.overprint, smooth: gs.smooth, clipSaves: gs.clipSaves, clip: gs.clip, ctm: gs.ctm.slice(), color: { op: gs.color.op, v: gs.color.v.slice() }, cspace: gs.cspace, fillPattern: gs.fillPattern, lineWidth: gs.lineWidth, lineCap: gs.lineCap, lineJoin: gs.lineJoin, miter: gs.miter, dash: [gs.dash[0].slice(), gs.dash[1]], font: gs.font, path: pathOps, pathUser: pathUser, pathCTM: pathCTM ? pathCTM.slice() : null, pathMixed: pathMixed, pathBandEO: pathBandEO, pendingText: pendingText, cux: cux, cuy: cuy, cpx: cpx, cpy: cpy, haveCP: haveCP }); }
        function restoreGS() { var s = gstack.pop(); if (!s) return; gs.halftone = s.halftone; gs.sa = s.sa; gs.opm = s.opm; gs.overprint = s.overprint; gs.smooth = s.smooth; gs.clipSaves = s.clipSaves; gs.clip = s.clip; gs.ctm = s.ctm; gs.color = s.color; gs.cspace = s.cspace; gs.fillPattern = s.fillPattern; gs.lineWidth = s.lineWidth; gs.lineCap = s.lineCap; gs.lineJoin = s.lineJoin; gs.miter = s.miter; gs.dash = s.dash; gs.font = s.font; pathOps = s.path; pathUser = s.pathUser; pathCTM = s.pathCTM; pathMixed = s.pathMixed; pathBandEO = s.pathBandEO; pendingText = s.pendingText; cux = s.cux; cuy = s.cuy; cpx = s.cpx; cpy = s.cpy; haveCP = s.haveCP; }

        function ensureFont(base, encoding) {
            var key = base + '\0' + encodingKey(encoding);
            if (!fonts[key]) { fontSeq++; fonts[key] = { res: 'F' + fontSeq, base: base, encoding: encoding }; usedFontOrder.push(key); }
            return fonts[key];
        }
        var STD14 = { Helvetica: 1, 'Helvetica-Bold': 1, 'Helvetica-Oblique': 1, 'Helvetica-BoldOblique': 1, 'Times-Roman': 1, 'Times-Bold': 1, 'Times-Italic': 1, 'Times-BoldItalic': 1, Courier: 1, 'Courier-Bold': 1, 'Courier-Oblique': 1, 'Courier-BoldOblique': 1, Symbol: 1, ZapfDingbats: 1 };
        function normFont(name) {
            if (STD14[name]) return name;
            var b = /bold/i.test(name), it = /(italic|oblique)/i.test(name);
            if (/times|serif|roman|georgia|minion/i.test(name)) return b && it ? 'Times-BoldItalic' : b ? 'Times-Bold' : it ? 'Times-Italic' : 'Times-Roman';
            if (/courier|mono|consol/i.test(name)) return b && it ? 'Courier-BoldOblique' : b ? 'Courier-Bold' : it ? 'Courier-Oblique' : 'Courier';
            return b && it ? 'Helvetica-BoldOblique' : b ? 'Helvetica-Bold' : it ? 'Helvetica-Oblique' : 'Helvetica';
        }

        function pdfEscape(s) { return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').replace(/[\r]/g, '\\r').replace(/[\n]/g, '\\n'); }
        // Text matrix = current CTM linear part (glyph orientation/size at show
        // time) + the DEVICE current point (position, fixed at moveto — PS keeps
        // the current point in device space through later CTM changes).
        function tmFor() { var m = gs.ctm; return num2(m[0]) + ' ' + num2(m[1]) + ' ' + num2(m[2]) + ' ' + num2(m[3]) + ' ' + num2(cpx) + ' ' + num2(cpy); }
        function showText(str, charSpace, wordSpace) {
            if (!gs.font) gs.font = { base: 'Helvetica', size: 12 };
            var f = ensureFont(gs.font.base, gs.font.encoding);
            var m = gs.ctm, mtx = gs.font.matrix, sz = gs.font.size || 12;
            emit(colorFill());
            emit('BT');
            if (mtx) {
                // Fold the font's makefont matrix into the text matrix (Tf=1), exactly
                // like the embedded-Type1 path. A scalar size + raw CTM (the old code)
                // dropped the makefont matrix's orientation terms (e.g. the -size in a
                // dvips [S 0 0 -S] matrix), flipping/mis-scaling every glyph.
                var a = m[0] * mtx[0] + m[2] * mtx[1], b = m[1] * mtx[0] + m[3] * mtx[1];
                var c = m[0] * mtx[2] + m[2] * mtx[3], d = m[1] * mtx[2] + m[3] * mtx[3];
                emit('/' + f.res + ' 1 Tf');
                if (charSpace) emit(num2(charSpace) + ' Tc');
                if (wordSpace) emit(num2(wordSpace) + ' Tw');
                emit(num2(a) + ' ' + num2(b) + ' ' + num2(c) + ' ' + num2(d) + ' ' + num2(cpx) + ' ' + num2(cpy) + ' Tm');
            } else {
                emit('/' + f.res + ' ' + num2(sz) + ' Tf');
                // ashow/widthshow add per-character / per-space advance in user units;
                // PDF Tc/Tw do the same in text space (== user; Tm carries the CTM).
                if (charSpace) emit(num2(charSpace) + ' Tc');
                if (wordSpace) emit(num2(wordSpace) + ' Tw');
                emit(tmFor() + " Tm");
            }
            emit('(' + pdfEscape(str) + ') Tj');
            emit('ET');
            if (charSpace) emit('0 Tc');
            if (wordSpace) emit('0 Tw');
            // Advance the device current point by the string width so CONSECUTIVE
            // shows (dvips: `(PREP)-9 b(ARA)…`) don't pile up at one x. Widths from
            // the base-14 TTF metrics; harmless when a moveto precedes each show.
            var tt = ttfFontBytes(gs.font.base);
            // Advance the current point in USER space via setCP — NOT cpx/cpy directly.
            // rmoveto/rlineto recompute cpx from the user point (cux,cuy); advancing
            // only the device point let a following rmoveto (dvips kerns each word with
            // `show … kern rmoveto`) wipe the advance, piling every word at one x.
            if (mtx) {
                // Tf=1: advance is the em-fraction sum, mapped to user space by the
                // makefont matrix's x-axis. charSpace/wordSpace are user-space → divide
                // by the font em scale (mtx[0]) to reach em units first.
                var em = 0, av = mtx[0] || 1;
                for (var ci = 0; ci < str.length; ci++) {
                    var code = str.charCodeAt(ci);
                    var w = tt ? (tt.advance(tt.charToGid(encodedUnicode(gs.font.encoding, code)) || 0) / (tt.unitsPerEm || 1000)) : 0.5;
                    em += w + (charSpace ? charSpace / av : 0) + (code === 32 && wordSpace ? wordSpace / av : 0);
                }
                setCP(cux + em * mtx[0] + em * 0, cuy + em * mtx[1]);
            } else {
                var wsum = 0;
                if (tt) { for (var cj = 0; cj < str.length; cj++) { var cd = str.charCodeAt(cj); var gid = tt.charToGid(encodedUnicode(gs.font.encoding, cd)) || 0; wsum += (tt.advance(gid) / (tt.unitsPerEm || 1000)) * sz + (charSpace || 0) + (cd === 32 && wordSpace ? wordSpace : 0); } }
                else wsum = str.length * sz * 0.5;
                setCP(cux + wsum, cuy);
            }
        }
        // Render an embedded-Type1 string as REAL PDF text: emit a Tj with the
        // font re-embedded as a PDF /Type1 font, so the result is selectable and
        // editable (not vector outlines). Position/orientation via Tm = CTM∘matrix.
        function t1Width(font, gname) {
            if (font.widthCache[gname] != null) return font.widthCache[gname];
            var w = 0; if (font.charStrings[gname]) w = t1Charstring(font.charStrings[gname], font.subrs, font, 0).width;
            font.widthCache[gname] = w; return w;
        }
        function showType1(str, charSpace, wordSpace) {
            var font = gs.font.t1, fm = gs.font.fontMatrix || font.fontMatrix, mtx = gs.font.matrix || [12, 0, 0, 12, 0, 0], m = gs.ctm;
            var enc = gs.font.encoding || font.encoding;   // reencoded via setfont/dict
            var rec = ensureT1Res(gs.font.base, font, enc);
            // Tm linear = CTM_linear ∘ makefontMatrix_linear (font FontMatrix 0.001
            // is applied by the PDF font itself, so Tf size = 1).
            var a = m[0] * mtx[0] + m[2] * mtx[1], b = m[1] * mtx[0] + m[3] * mtx[1];
            var c = m[0] * mtx[2] + m[2] * mtx[3], d = m[1] * mtx[2] + m[3] * mtx[3];
            // Register codes; split the run when char/word spacing needs a nudge
            // (rare) — otherwise emit one Tj. Track advance for the current point.
            var codes = [], totalAdv = 0;
            for (var ci = 0; ci < str.length; ci++) {
                var code = str.charCodeAt(ci);
                var gname = enc[code] || font.encoding[code];
                if (!gname) continue;
                if (!rec.usedCodes[code]) { rec.usedCodes[code] = gname; rec.order.push(code); }
                codes.push(code);
                totalAdv += t1Width(font, gname) + (charSpace ? charSpace / (fm[0] || 0.001) : 0) + (code === 32 && wordSpace ? wordSpace / (fm[0] || 0.001) : 0);
            }
            if (codes.length) {
                emit(colorFill());
                emit('BT');
                emit('/' + rec.res + ' 1 Tf');
                emit(num2(a) + ' ' + num2(b) + ' ' + num2(c) + ' ' + num2(d) + ' ' + num2(cpx) + ' ' + num2(cpy) + ' Tm');
                if (charSpace) emit(num2(charSpace * (fm[0] || 0.001) * 1000) + ' Tc');
                emit('(' + pdfEscapeBytes(codes) + ') Tj');
                emit('ET');
            }
            // Advance the current point by the run's total width — in USER space via
            // setCP so a following rmoveto (dvips kerns after each show) sees it.
            var fax = fm[0] * totalAdv, fay = fm[1] * totalAdv;
            var uax = mtx[0] * fax + mtx[2] * fay, uay = mtx[1] * fax + mtx[3] * fay;
            setCP(cux + uax, cuy + uay);
        }
        function pdfEscapeBytes(codes) { var s = ''; for (var i = 0; i < codes.length; i++) { var c = codes[i]; if (c === 40 || c === 41 || c === 92) s += '\\' + String.fromCharCode(c); else if (c < 32 || c > 126) s += '\\' + ('00' + c.toString(8)).slice(-3); else s += String.fromCharCode(c); } return s; }
        // Emit charpath'd text through a PDF text render mode: 0=fill, 1=stroke,
        // 7=add-to-clip (which must persist, so no q/Q wrapper needed with a baked Tm).
        function showTextMode(pt, tr) {
            var f = ensureFont(pt.font.base);
            var m = pt.ctm;
            var sc = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
            emit(colorFill());
            if (tr === 1 || tr === 2) { emit(colorStroke()); emit(num2(gs.lineWidth * sc) + ' w'); }
            emit('BT');
            emit('/' + f.res + ' ' + num2(pt.font.size) + ' Tf');
            emit(tr + ' Tr');
            emit(num2(m[0]) + ' ' + num2(m[1]) + ' ' + num2(m[2]) + ' ' + num2(m[3]) + ' ' + num2(pt.cpx) + ' ' + num2(pt.cpy) + ' Tm');
            emit('(' + pdfEscape(pt.str) + ') Tj');
            emit('0 Tr');
            emit('ET');
        }

        // charpath + strokepath: build the real stroke-outline BAND of a string's
        // glyph outlines as a device-space even-odd path, so `clip` clips to the
        // hollow outline (matching PostScript, which text render modes can't do).
        function offsetContour(poly, d) {
            var n = poly.length, out = [];
            for (var i = 0; i < n; i++) {
                var p0 = poly[(i - 1 + n) % n], p1 = poly[i], p2 = poly[(i + 1) % n];
                var e1x = p1.x - p0.x, e1y = p1.y - p0.y, l1 = Math.hypot(e1x, e1y) || 1;
                var e2x = p2.x - p1.x, e2y = p2.y - p1.y, l2 = Math.hypot(e2x, e2y) || 1;
                // outward normals of the two edges (right-hand)
                var n1x = e1y / l1, n1y = -e1x / l1, n2x = e2y / l2, n2y = -e2x / l2;
                var nx = n1x + n2x, ny = n1y + n2y, nl = Math.hypot(nx, ny) || 1;
                nx /= nl; ny /= nl;
                var cos = nx * n1x + ny * n1y; var scale = cos > 0.2 ? d / cos : d; // miter, clamped
                out.push({ x: p1.x + nx * scale, y: p1.y + ny * scale });
            }
            return out;
        }
        function polyToPdf(poly) {
            var s = num2(poly[0].x) + ' ' + num2(poly[0].y) + ' m\n';
            for (var i = 1; i < poly.length; i++) s += num2(poly[i].x) + ' ' + num2(poly[i].y) + ' l\n';
            return s + 'h\n';
        }
        function buildStrokeBand(pt, lineWidth) {
            var font = ttfFontBytes(pt.font.base);
            if (!font) return false;
            var m = pt.ctm, upm = font.unitsPerEm, sz = pt.font.size / upm;
            var sc = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
            var dHalf = (lineWidth * sc) / 2;
            var chars = Array.from(pt.str), penX = 0, band = '';
            for (var ci = 0; ci < chars.length; ci++) {
                var gid = font.charToGid(chars[ci].codePointAt(0));
                var polys = font.glyphPolys(gid);
                for (var pi = 0; pi < polys.length; pi++) {
                    var dev = polys[pi].map(function (g) {
                        var X = penX + g.x * sz, Y = g.y * sz; // text space
                        return { x: m[0] * X + m[2] * Y + pt.cpx, y: m[1] * X + m[3] * Y + pt.cpy };
                    });
                    if (dev.length < 2) continue;
                    // band = outer offset + inner offset, even-odd → the ~lineWidth stroke ring
                    band += polyToPdf(offsetContour(dev, dHalf));
                    band += polyToPdf(offsetContour(dev, -dHalf));
                }
                penX += font.advance(gid) * sz;
            }
            if (!band) return false;
            resetPath();
            pathOps = band; pathMixed = true; // already device coords
            return true;
        }

        // ---------- dictionary lookup ----------
        function lookup(name) {
            for (var k = dictstack.length - 1; k >= 0; k--) { if (dictstack[k].has(name)) return dictstack[k].get(name); }
            return undefined;
        }

        // ---------- execute ----------
        function execObj(o) {
            tick();
            if (o == null) return;
            if (typeof o === 'function') { o(); return; }
            if (typeof o === 'number' || typeof o === 'boolean') { push(o); return; }
            if (o.num !== undefined) { push(o.num); return; }
            if (o.str !== undefined) { if (o.exec) { var file = inputFile(o.str), item; while ((item = scanObject(file)) !== null) execObj(item); } else push(o); return; }
            if (o.lit !== undefined) { push({ litname: o.lit }); return; }
            if (o.proc) { push(o); return; }
            if (o.d === '[') { push(MARK); return; }
            if (o.d === ']') { op_endarray(); return; }
            if (o.d === '<<') { push(MARK); return; }
            if (o.d === '>>') { op_enddict(); return; }
            if (o.exe !== undefined) { execName(o.exe); return; }
            // runtime objects pushed back through exec
            push(o);
        }
        function execName(name) {
            var v = lookup(name);
            if (v === undefined) {
                if (name === 'true') { push(true); return; }
                if (name === 'false') { push(false); return; }
                if (name === 'null') { push(NULLOBJ); return; }
                var error = new PSError('undefined'); error.operator = name; throw error;
            }
            if (typeof v === 'function') { try { v(); } catch (e) { if (e instanceof PSError && !e.operator) e.operator = name; throw e; } return; }
            if (v && v.proc) { runProc(v.proc); return; }
            if (v && (v.exe !== undefined || (v.str !== undefined && v.exec))) { execObj(v); return; }
            push(v);
        }
        var __execDepth = 0;
        function runProc(list) {
            // Guard against runaway nested procedure execution blowing the JS call
            // stack ("Maximum call stack size exceeded") — that would abort the whole
            // import. Past a generous depth, stop recursing rather than crash.
            if (__execDepth > 256) throw new PSError('limitcheck: procedure nesting');
            __execDepth++;
            try { for (var i = 0; i < list.length; i++) execObj(list[i]); }
            finally { __execDepth--; }
        }

        function op_endarray() {
            var arr = [];
            while (ops.length && ops[ops.length - 1] !== MARK) arr.unshift(pop());
            if (ops.length) pop(); // the mark
            push({ arr: arr });
        }
        function op_enddict() {
            var m = new Map();
            var tmp = [];
            while (ops.length && ops[ops.length - 1] !== MARK) tmp.unshift(pop());
            if (ops.length) pop();
            for (var i = 0; i + 1 < tmp.length; i += 2) { var key = keyName(tmp[i]); m.set(key, tmp[i + 1]); }
            push({ dict: m });
        }
        function keyName(v) { if (v && v.litname !== undefined) return v.litname; if (v && v.exe !== undefined) return v.exe; if (v && v.lit !== undefined) return v.lit; if (v && v.str !== undefined) return v.str; return String(v); }

        // ---------- operators ----------
        function def(name, fn) { fn.psName = name; systemdict.set(name, fn); }
        // stack
        def('dup', function () { var a = pop(); push(a); push(a); });
        def('pop', function () { pop(); });
        def('exch', function () { var b = pop(), a = pop(); push(b); push(a); });
        def('copy', function () {
            var dest = pop();
            if (typeof dest === 'number') {
                if (!Number.isInteger(dest) || dest < 0) throw new PSError('rangecheck');
                if (dest > ops.length) throw new PSError('stackunderflow');
                var values = ops.slice(ops.length - dest); values.forEach(push); return;
            }
            var src = pop();
            if (src.dict && dest.dict) { src.dict.forEach(function (v, k) { dest.dict.set(k, v); }); push(dest); }
            else if (src.gstate && dest.gstate) { var state = src.gstate; dest.gstate = Object.assign({}, state, { ctm: state.ctm.slice(), color: { op: state.color.op, v: state.color.v.slice() }, dash: [state.dash[0].slice(), state.dash[1]] }); push(dest); }
            else { var n = compositeLength(src); putInterval(dest, 0, src); push(interval(dest, 0, n)); }
        });
        def('index', function () { var nn = popNum(); push(ops[ops.length - 1 - nn]); });
        def('roll', function () { var j = popNum(), nn = popNum(); if (nn <= 0) return; var part = ops.splice(ops.length - nn, nn); j = ((j % nn) + nn) % nn; part = part.slice(nn - j).concat(part.slice(0, nn - j)); for (var i = 0; i < part.length; i++) ops.push(part[i]); });
        def('clear', function () { ops.length = 0; });
        def('count', function () { push(ops.length); });
        def('mark', function () { push(MARK); });
        def('cleartomark', function () { while (ops.length && pop() !== MARK) { } });
        def('counttomark', function () { var c = 0; for (var i = ops.length - 1; i >= 0; i--) { if (ops[i] === MARK) break; c++; } push(c); });
        // math
        def('add', function () { var b = popNum(), a = popNum(); push(a + b); });
        def('sub', function () { var b = popNum(), a = popNum(); push(a - b); });
        def('mul', function () { var b = popNum(), a = popNum(); push(a * b); });
        def('div', function () { var b = popNum(), a = popNum(); push(a / b); });
        def('idiv', function () { var b = popNum(), a = popNum(); push(Math.trunc(a / b)); });
        def('mod', function () { var b = popNum(), a = popNum(); push(a % b); });
        def('neg', function () { push(-popNum()); });
        def('abs', function () { push(Math.abs(popNum())); });
        def('sqrt', function () { push(Math.sqrt(popNum())); });
        def('sin', function () { push(Math.sin(popNum() * Math.PI / 180)); });
        def('cos', function () { push(Math.cos(popNum() * Math.PI / 180)); });
        def('atan', function () { var d = popNum(), nn = popNum(); var a = Math.atan2(nn, d) * 180 / Math.PI; if (a < 0) a += 360; push(a); });
        def('exp', function () { var b = popNum(), a = popNum(); push(Math.pow(a, b)); });
        def('ln', function () { push(Math.log(popNum())); });
        def('log', function () { push(Math.log10 ? Math.log10(popNum()) : Math.log(popNum()) / Math.LN10); });
        def('sqrt', function () { push(Math.sqrt(popNum())); });
        def('round', function () { push(Math.round(popNum())); });
        def('truncate', function () { push(Math.trunc(popNum())); });
        def('ceiling', function () { push(Math.ceil(popNum())); });
        def('floor', function () { push(Math.floor(popNum())); });
        def('cvi', function () { push(Math.trunc(typeof ops[ops.length - 1] === 'object' ? parseFloat(pop().str) : popNum())); });
        def('cvr', function () { var v = pop(); push(typeof v === 'object' && v.str !== undefined ? parseFloat(v.str) : Number(v)); });
        def('rand', function () { push(Math.floor(Math.random() * 0x7fffffff)); });
        def('srand', function () { popNum(); });
        def('mod', function () { var b = popNum(), a = popNum(); push(a % b); });
        // relational / boolean
        function eqVal(a, b) { if (a && a.str !== undefined && b && b.str !== undefined) return a.str === b.str; if (a && b && (a.litname !== undefined || a.exe !== undefined) && (b.litname !== undefined || b.exe !== undefined)) return keyName(a) === keyName(b); if (a && b && a.dict && b.dict) return a.dict === b.dict; if (a && b && (a.arr || a.proc) && (b.arr || b.proc)) return (a.arr || a.proc) === (b.arr || b.proc); return a === b; }
        def('eq', function () { var b = pop(), a = pop(); push(eqVal(a, b)); });
        def('ne', function () { var b = pop(), a = pop(); push(!eqVal(a, b)); });
        def('gt', function () { var b = popNum(), a = popNum(); push(a > b); });
        def('ge', function () { var b = popNum(), a = popNum(); push(a >= b); });
        def('lt', function () { var b = popNum(), a = popNum(); push(a < b); });
        def('le', function () { var b = popNum(), a = popNum(); push(a <= b); });
        def('and', function () { var b = pop(), a = pop(); push(typeof a === 'boolean' ? (a && b) : (a & b)); });
        def('or', function () { var b = pop(), a = pop(); push(typeof a === 'boolean' ? (a || b) : (a | b)); });
        def('not', function () { var a = pop(); push(typeof a === 'boolean' ? !a : ~a); });
        def('xor', function () { var b = pop(), a = pop(); push(typeof a === 'boolean' ? (a !== b) : (a ^ b)); });
        def('true', function () { push(true); });
        def('false', function () { push(false); });
        def('bitshift', function () { var s = popNum(), a = popNum(); push(s >= 0 ? a << s : a >> -s); });
        // control
        function execute(p) { if (p && p.proc) runProc(p.proc); else execObj(p); }
        def('exec', function () { execute(pop()); });
        def('if', function () { var p = pop(), c = pop(); if (c === true) runProc(p.proc); });
        def('ifelse', function () { var p2 = pop(), p1 = pop(), c = pop(); runProc((c === true ? p1 : p2).proc); });
        function inLoop(fn) { try { fn(); } catch (e) { if (e !== LOOP_EXIT) throw e; } }
        def('for', function () { var p = pop(), lim = popNum(), inc = popNum(), init = popNum(); inLoop(function () { for (var v = init; inc >= 0 ? v <= lim : v >= lim; v += inc) { tick(); push(v); runProc(p.proc); } }); });
        def('repeat', function () { var p = pop(), c = popNum(); if (!Number.isInteger(c) || c < 0) throw new PSError('rangecheck'); inLoop(function () { for (var i = 0; i < c; i++) { tick(); runProc(p.proc); } }); });
        var LOOP_EXIT = {};
        var STOP = {}, QUIT = {};
        def('loop', function () { var p = pop(); inLoop(function () { while (true) { tick(); runProc(p.proc); } }); });
        def('exit', function () { throw LOOP_EXIT; });
        def('forall', function () { var p = pop(), o = pop(); inLoop(function () { var a = o.arr || o.proc; if (a) { for (var i = 0; i < a.length; i++) { tick(); push(a[i]); runProc(p.proc); } } else if (o.str !== undefined) { for (var j = 0; j < o.str.length; j++) { tick(); push(o.str.charCodeAt(j)); runProc(p.proc); } } else if (o.dict) { o.dict.forEach(function (val, key) { tick(); push({ litname: key }); push(val); runProc(p.proc); }); } else throw new PSError('typecheck'); }); });
        def('stopped', function () { var p = pop(); try { execute(p); push(false); } catch (e) { if (e === LOOP_EXIT || e === QUIT || e.fatal) throw e; push(true); } });
        def('quit', function () { throw QUIT; });
        def('stop', function () { throw STOP; });
        // dict / def
        def('def', function () { var val = pop(), key = pop(); dictstack[dictstack.length - 1].set(keyName(key), val); });
        def('load', function () { var key = pop(); push(lookup(keyName(key))); });
        def('store', function () { var val = pop(), key = keyName(pop()); for (var i = dictstack.length - 1; i >= 0; i--) { if (dictstack[i].has(key)) { dictstack[i].set(key, val); return; } } dictstack[dictstack.length - 1].set(key, val); });
        def('bind', function () {
            var p = pop(), seen = new Set();
            function bind(proc) { if (!proc || !proc.proc || seen.has(proc)) return; seen.add(proc); for (var i = 0; i < proc.proc.length; i++) { var v = proc.proc[i]; if (v && v.exe !== undefined && typeof lookup(v.exe) === 'function') proc.proc[i] = lookup(v.exe); else if (v && v.proc) bind(v); } }
            bind(p); push(p);
        });
        def('dict', function () { popNum(); push({ dict: new Map() }); });
        def('begin', function () { var d = pop(); dictstack.push(d.dict || new Map()); });
        def('end', function () { if (dictstack.length > 2) dictstack.pop(); });
        def('currentdict', function () { push({ dict: dictstack[dictstack.length - 1] }); });
        def('known', function () { var key = pop(), d = pop(); push(!!(d && (d.__allKnown || (d.dict && d.dict.has(keyName(key)))))); });
        def('where', function () { var key = keyName(pop()); for (var k = dictstack.length - 1; k >= 0; k--) { if (dictstack[k].has(key)) { push({ dict: dictstack[k] }); push(true); return; } } push(false); });
        function compositeLength(o) { if (o && (o.arr || o.proc)) return (o.arr || o.proc).length; if (o && o.str !== undefined) return o.str.length; throw new PSError('typecheck'); }
        function checkRange(start, count, length) { if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count < 0 || start + count > length) throw new PSError('rangecheck'); }
        // Intervals share storage: font encodings and image scanline buffers rely on this.
        function stringStorage(o) {
            if (!o.storage) {
                var value = o.str; o.storage = { value: value }; o.offset = 0; o.size = value.length;
                Object.defineProperty(o, 'str', { configurable: true, get: function () { return this.storage.value.slice(this.offset, this.offset + this.size); }, set: function (s) { this.storage.value = this.storage.value.slice(0, this.offset) + s + this.storage.value.slice(this.offset + this.size); } });
            }
            return o;
        }
        function interval(o, start, count) {
            checkRange(start, count, compositeLength(o));
            if (o.str !== undefined) {
                stringStorage(o); var v = stringStorage({ str: '\0'.repeat(count) }); v.storage = o.storage; v.offset = o.offset + start; v.exec = o.exec; return v;
            }
            var a = o.arr || o.proc, view = new Array(count);
            for (var i = 0; i < count; i++) (function (i) { Object.defineProperty(view, i, { enumerable: true, configurable: true, get: function () { return a[start + i]; }, set: function (v) { a[start + i] = v; } }); })(i);
            return o.proc ? { proc: view } : { arr: view };
        }
        function putInterval(o, start, src) {
            var count = compositeLength(src); checkRange(start, count, compositeLength(o));
            if (o.str !== undefined && src.str !== undefined) { var s = src.str; o.str = o.str.slice(0, start) + s + o.str.slice(start + count); }
            else if ((o.arr || o.proc) && (src.arr || src.proc)) { var values = (src.arr || src.proc).slice(); for (var i = 0; i < count; i++) (o.arr || o.proc)[start + i] = values[i]; }
            else throw new PSError('typecheck');
        }
        def('get', function () { var idx = pop(), o = pop(); if (o.dict) { var key = keyName(idx); if (!o.dict.has(key)) throw new PSError('undefined: /' + key); push(o.dict.get(key)); } else { checkRange(idx, 1, compositeLength(o)); var v = o.str !== undefined ? o.str.charCodeAt(idx) : (o.arr || o.proc)[idx]; push(v && v.num !== undefined ? v.num : v && v.lit !== undefined ? { litname: v.lit } : v); } });
        def('put', function () { var val = pop(), idx = pop(), o = pop(); if (o.dict) o.dict.set(keyName(idx), val); else { checkRange(idx, 1, compositeLength(o)); if (o.str !== undefined) { if (!Number.isInteger(val) || val < 0 || val > 255) throw new PSError('rangecheck'); o.str = o.str.slice(0, idx) + String.fromCharCode(val) + o.str.slice(idx + 1); } else (o.arr || o.proc)[idx] = val; } });
        def('length', function () { var o = pop(); push(o.dict ? o.dict.size : o.litname !== undefined ? o.litname.length : compositeLength(o)); });
        def('getinterval', function () { var c = popNum(), s = popNum(), o = pop(); push(interval(o, s, c)); });
        def('putinterval', function () { var src = pop(), s = popNum(), o = pop(); putInterval(o, s, src); });
        def('aload', function () { var o = pop(); for (var i = 0; i < o.arr.length; i++) push(o.arr[i]); push(o); });
        def('astore', function () { var o = pop(); for (var i = o.arr.length - 1; i >= 0; i--) o.arr[i] = pop(); push(o); });
        def('array', function () { var nn = popNum(); var a = new Array(nn); for (var i = 0; i < nn; i++) a[i] = NULLOBJ; push({ arr: a }); });
        // string / convert
        def('string', function () { var nn = popNum(); if (!Number.isInteger(nn) || nn < 0 || nn > 16777216) throw new PSError('rangecheck'); push({ str: '\0'.repeat(nn) }); });
        def('cvs', function () { var dest = pop(), v = pop(), s = numToStr(v); putInterval(dest, 0, { str: s }); push(interval(dest, 0, s.length)); });
        def('cvn', function () { var v = pop(); push({ litname: v.str !== undefined ? v.str : String(v) }); });
        def('cvx', function () {
            // Convert to executable: a literal array becomes a procedure (so invoking
            // the name that holds it RUNS it), a literal name becomes an executable
            // name (so it executes when the procedure runs). PostScript font macros
            // build selectors like `[…font… /setfont cvx]cvx def`; without this the
            // selector was pushed, not executed, so the font was never set.
            var o = pop();
            if (o && o.arr) push({ proc: o.arr });
            else if (o && o.litname !== undefined) push({ exe: o.litname });
            else if (o && o.str !== undefined) { var s = interval(o, 0, o.str.length); s.exec = true; push(s); }
            else push(o);
        });
        def('cvlit', function () { var o = pop(); if (o && o.exe !== undefined) push({ litname: o.exe }); else if (o && o.proc) push({ arr: o.proc }); else if (o && o.str !== undefined) { var s = interval(o, 0, o.str.length); s.exec = false; push(s); } else push(o); });
        def('type', function () { var v = pop(); var t = typeof v === 'number' ? (Number.isInteger(v) ? 'integertype' : 'realtype') : typeof v === 'boolean' ? 'booleantype' : typeof v === 'function' ? 'operatortype' : v && v.dict ? 'dicttype' : v && v.file ? 'filetype' : v && v.save ? 'savetype' : v === MARK ? 'marktype' : v && v.str !== undefined ? 'stringtype' : v && (v.proc || v.arr) ? 'arraytype' : v && (v.litname !== undefined || v.exe !== undefined) ? 'nametype' : 'nulltype'; push({ litname: t }); });
        function numToStr(v) { if (typeof v === 'number') { if (Number.isInteger(v)) return String(v); return String(Math.round(v * 1e6) / 1e6); } if (v && v.str !== undefined) return v.str; if (v && v.litname !== undefined) return v.litname; return String(v); }
        // graphics state — mirrored to PDF q/Q so nested gsave restores CTM,
        // colour, line state AND clip exactly like PostScript.
        def('gsave', function () { emit('q'); saveGS(); });
        def('grestore', function () { emit('Q'); restoreGS(); });
        def('grestoreall', function () { while (gstack.length) { emit('Q'); restoreGS(); } });
        var vmSaves = [];
        function snapshotVM() {
            var seen = new Set(), records = [];
            function visit(o) {
                if (!o || typeof o !== 'object' || seen.has(o)) return; seen.add(o);
                if (o instanceof Map) { records.push({ map: o, entries: Array.from(o.entries()) }); o.forEach(visit); }
                else if (Array.isArray(o)) { records.push({ array: o, values: o.slice() }); o.forEach(visit); }
                else if (o.dict) visit(o.dict);
                else if (o.arr || o.proc) visit(o.arr || o.proc);
                // PostScript restore deliberately does not undo string edits.
            }
            dictstack.forEach(visit); ops.forEach(visit); visit(resources); visit(fontDirectory);
            return records;
        }
        def('save', function () { var token = { save: true, records: snapshotVM(), depth: gstack.length }; vmSaves.push(token); emit('q'); saveGS(); push(token); });
        def('restore', function () {
            var token = pop(), index = vmSaves.indexOf(token); if (index < 0) throw new PSError('invalidrestore');
            token.records.forEach(function (r) { if (r.map) { r.map.clear(); r.entries.forEach(function (e) { r.map.set(e[0], e[1]); }); } else if (r.array) { r.values.forEach(function (v, i) { r.array[i] = v; }); } });
            Object.keys(definedFonts).forEach(function (name) { delete definedFonts[name]; }); fontDirectory.forEach(function (f, name) { definedFonts[name] = f; });
            while (gstack.length > token.depth) { emit('Q'); restoreGS(); }
            vmSaves.length = index;
        });
        def('setlinewidth', function () { gs.lineWidth = popNum(); });
        def('currentlinewidth', function () { push(gs.lineWidth); });
        def('setlinecap', function () { gs.lineCap = popNum(); });
        def('setlinejoin', function () { gs.lineJoin = popNum(); });
        def('setmiterlimit', function () { gs.miter = popNum(); });
        def('setdash', function () { var ph = popNum(), a = pop(); gs.dash = [(a.arr || []).map(function (x) { return typeof x === 'number' ? x : 0; }), ph]; });
        def('setgray', function () { gs.color = { op: 'g', v: [popNum()] }; gs.cspace = 'DeviceGray'; gs.fillPattern = null; });
        def('setrgbcolor', function () { var b = popNum(), g = popNum(), r = popNum(); gs.color = { op: 'rg', v: [r, g, b] }; gs.cspace = 'DeviceRGB'; gs.fillPattern = null; });
        def('setcmykcolor', function () { var k = popNum(), y = popNum(), m = popNum(), c = popNum(); gs.color = { op: 'k', v: [c, m, y, k] }; gs.cspace = 'DeviceCMYK'; gs.fillPattern = null; });
        def('sethsbcolor', function () { var br = popNum(), s = popNum(), h = popNum(); var rgb = hsb2rgb(h, s, br); gs.color = { op: 'rg', v: rgb }; gs.fillPattern = null; });
        def('setflat', function () { popNum(); });
        def('currentflat', function () { push(1); });
        // CTM tracked internally; points are baked to device coords at construction.
        // A CTM change while a path is under construction marks it multi-CTM so its
        // stroke uses the baked path (each point already under its own CTM).
        function syncCurrentPoint() { if (haveCP) { var inv = invm(gs.ctm); if (inv) { cux = inv[0] * cpx + inv[2] * cpy + inv[4]; cuy = inv[1] * cpx + inv[3] * cpy + inv[5]; } } }
        function ctmChanged() { if (pathOps) pathMixed = true; syncCurrentPoint(); }
        function matrixDestination() { var o = ops[ops.length - 1]; return o && o.arr ? pop() : null; }
        function applyTransform(m, dest) { if (dest) { if (dest.arr.length !== 6) throw new PSError('rangecheck'); for (var i = 0; i < 6; i++) dest.arr[i] = m[i]; push(dest); } else { gs.ctm = mulm(m, gs.ctm); ctmChanged(); } }
        def('translate', function () { var dest = matrixDestination(), y = popNum(), x = popNum(); applyTransform([1, 0, 0, 1, x, y], dest); });
        def('scale', function () { var dest = matrixDestination(), y = popNum(), x = popNum(); applyTransform([x, 0, 0, y, 0, 0], dest); });
        def('rotate', function () { var dest = matrixDestination(), a = popNum() * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); applyTransform([c, s, -s, c, 0, 0], dest); });
        def('matrix', function () { push({ arr: [1, 0, 0, 1, 0, 0] }); });
        def('concat', function () { var mm = pop().arr; gs.ctm = mulm(mm, gs.ctm); ctmChanged(); });
        def('currentmatrix', function () { var o = pop(); o.arr = gs.ctm.slice(); push(o); });
        def('setmatrix', function () { gs.ctm = pop().arr.slice(); ctmChanged(); });
        function mulm(a, b) { return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]]; }
        function invm(m) { var det = m[0] * m[3] - m[1] * m[2]; if (Math.abs(det) < 1e-12) return null; var id = 1 / det; return [m[3] * id, -m[1] * id, -m[2] * id, m[0] * id, (m[2] * m[5] - m[3] * m[4]) * id, (m[1] * m[4] - m[0] * m[5]) * id]; }
        // path
        def('newpath', function () { resetPath(); });
        def('moveto', function () { var y = popNum(), x = popNum(); moveto(x, y); });
        def('rmoveto', function () { var dy = popNum(), dx = popNum(); moveto(cux + dx, cuy + dy); });
        def('lineto', function () { var y = popNum(), x = popNum(); lineto(x, y); });
        def('rlineto', function () { var dy = popNum(), dx = popNum(); lineto(cux + dx, cuy + dy); });
        def('curveto', function () { var y3 = popNum(), x3 = popNum(), y2 = popNum(), x2 = popNum(), y1 = popNum(), x1 = popNum(); curveto(x1, y1, x2, y2, x3, y3); });
        def('rcurveto', function () { var dy3 = popNum(), dx3 = popNum(), dy2 = popNum(), dx2 = popNum(), dy1 = popNum(), dx1 = popNum(); curveto(cux + dx1, cuy + dy1, cux + dx2, cuy + dy2, cux + dx3, cuy + dy3); });
        def('arc', function () { var a1 = popNum(), a0 = popNum(), r = popNum(), cy = popNum(), cx = popNum(); arc(cx, cy, r, a0, a1, false); });
        def('arcn', function () { var a1 = popNum(), a0 = popNum(), r = popNum(), cy = popNum(), cx = popNum(); arc(cx, cy, r, a0, a1, true); });
        def('closepath', function () { if (pathOps) { var re = /([-\d.]+) ([-\d.]+) m\n/g, match, last; while ((match = re.exec(pathOps))) last = match; pathOps += 'h\n'; pathUser += 'h\n'; if (last) { cpx = Number(last[1]); cpy = Number(last[2]); syncCurrentPoint(); } } });
        def('currentpoint', function () { push(cux); push(cuy); });
        // paint
        def('stroke', function () { if (pendingText) { showTextMode(pendingText, 1); pendingText = null; resetPath(); return; } flushStroke(); });
        def('fill', function () { if (pendingText) { showTextMode(pendingText, 0); pendingText = null; resetPath(); return; } flushFill(false); });
        def('eofill', function () { if (pendingText) { showTextMode(pendingText, 0); pendingText = null; resetPath(); return; } flushFill(true); });
        // showpage finalises the current page and starts a fresh one. Without this
        // EVERY page's marks pile onto a single PDF page (text overlaps into black
        // streaks). Reset the CTM + path so the next page draws from a clean slate.
        function finishPage() {
            pages.push({ content: content.join('\n'), box: curBox, images: curImages, shadings: curShadings, patterns: curPatterns });
            content = []; curImages = []; curShadings = []; curPatterns = [];
            gs.ctm = [1, 0, 0, 1, 0, 0];
            gs.clip = [];
            gs.color = { op: 'g', v: [0] }; gs.cspace = 'DeviceGray'; gs.fillPattern = null;
            gs.lineWidth = 1; gs.lineCap = 0; gs.lineJoin = 0; gs.miter = 10; gs.dash = [[], 0];
            gstack.length = 0;
            resetPath(); pendingText = null; haveCP = false;
        }
        def('showpage', function () { finishPage(); });
        def('erasepage', function () { content = []; curImages = []; curShadings = []; curPatterns = []; });
        def('copypage', function () { pages.push({ content: content.join('\n'), box: curBox, images: curImages.slice(), shadings: curShadings.slice(), patterns: curPatterns.slice() }); if (options.languageLevel >= 3) systemdict.get('erasepage')(); });
        // Clip uses the BAKED (device-coord) path, so it persists in the current
        // q scope (set by the enclosing gsave→q) until grestore→Q — matching PS.
        var doClip = function (rule) {
            if (pendingText) { showTextMode(pendingText, 7); pendingText = null; resetPath(); return; }
            if (!pathOps) return;
            gs.clip = (gs.clip || []).concat({ path: pathOps, rule: pathBandEO ? 'W*' : rule || 'W' });
        };
        def('clip', function () { doClip('W'); });
        def('eoclip', function () { doClip('W*'); });
        def('strokepath', function () {
            // Replace a charpath'd string with the device-space even-odd BAND of
            // its glyph outlines (the ~lineWidth-wide stroke), for a following
            // clip/fill. If outlines are unavailable, leave the deferred text so
            // stroke/fill still render it via a text render mode.
            if (pendingText) { var pt = pendingText; if (buildStrokeBand(pt, gs.lineWidth)) { pendingText = null; pathBandEO = true; } }
            else { replaceDevicePath(strokeOutline(pathOps)); pathBandEO = false; }
        });
        def('flattenpath', function () { });
        def('initclip', function () { });
        // font / text — real PostScript font-DICT model so findfont/reencode
        // (`dup length dict begin …forall … definefont`) / makefont work. A font
        // is a { dict:Map } with FontType/FontMatrix/Encoding(+FID) plus a hidden
        // __t1 (embedded Type 1) or __base (base-14 name). This is what dvips/TeX
        // and most real .ps use — the old {fontobj} wrapper broke reencoding.
        var definedFonts = {};      // name -> font dict {dict:Map}
        var fontDirectory = new Map();
        systemdict.set('FontDirectory', { dict: fontDirectory });
        function encArray(codeToName) { var a = new Array(256); for (var i = 0; i < 256; i++) a[i] = { litname: codeToName[i] || '.notdef' }; return { arr: a }; }
        function makeFontDict(name) {
            var t1 = t1fonts[name];
            var t42 = t42fonts[name];
            var m = new Map();
            m.set('FontType', 1); m.set('FID', { fid: true }); m.set('FontName', { litname: name });
            if (t42) {
                m.set('FontType', 42);
                m.set('__t42', t42);
                m.set('FontMatrix', { arr: [0.001, 0, 0, 0.001, 0, 0] });
                m.set('Encoding', encArray(t42.encoding));
            } else if (t1) {
                m.set('__t1', t1);
                m.set('FontMatrix', { arr: t1.fontMatrix.slice() });
                m.set('Encoding', encArray(t1.encoding));
                m.set('FontBBox', { arr: [-200, -300, 1200, 900] });
            } else {
                m.set('__base', __fauxFonts[name] ? name : normFont(name));
                m.set('FontMatrix', { arr: [0.001, 0, 0, 0.001, 0, 0] });
                m.set('Encoding', encArray(STD_ENCODING));
                // A real base-14 font carries a CharStrings dict; PostScript font
                // macros (e.g. dvips ReEncodeFont) do `CharStrings rcheck` then
                // `CharStrings /glyph known` to keep/replace glyphs. Our base fonts are
                // stubs with no CharStrings, so that name resolved to nothing, `rcheck`
                // consumed the WRONG operand, and the whole re-encode + width setup
                // corrupted (text rendered ~1.4pt in the wrong font). Give the stub a
                // CharStrings that reports every glyph as present (a base-14 font has
                // the full standard Latin complement), so those macros run correctly.
                m.set('CharStrings', { dict: new Map(), __allKnown: true });
            }
            return { dict: m };
        }
        def('findfont', function () { var name = keyName(pop()); if (definedFonts[name]) { push(definedFonts[name]); return; } var fd = makeFontDict(name); definedFonts[name] = fd; fontDirectory.set(name, fd); push(fd); });
        def('scalefont', function () { var sz = popNum(), f = pop() || {}; push({ dict: f.dict, fontobj: f.fontobj, __matrix: mulm(f.__matrix || [1, 0, 0, 1, 0, 0], [sz, 0, 0, sz, 0, 0]) }); });
        def('makefont', function () { var mm = pop().arr, f = pop(); if (!mm || mm.length !== 6) throw new PSError('typecheck'); push({ dict: f.dict, fontobj: f.fontobj, __matrix: mulm(f.__matrix || [1, 0, 0, 1, 0, 0], mm) }); });
        def('definefont', function () { var fd = pop(); var key = keyName(pop());
            // A CoolType faux font (Type 3 drawing an MM substitute) becomes the
            // real, non-embedded font with its declared widths.
            if (__fauxFonts[key] && fd && fd.dict && fd.dict.get('FontType') === 3) fd = makeFontDict(key); if (fd && fd.dict) { fd.dict.set('FontName', { litname: key }); definedFonts[key] = fd; fontDirectory.set(key, fd); } push(fd); });
        function encMapFromArray(encObj) { var map = {}; if (encObj && encObj.arr) { for (var i = 0; i < encObj.arr.length; i++) { var e = encObj.arr[i]; if (e && e.litname && e.litname !== '.notdef') map[i] = e.litname; } } return map; }
        def('setfont', function () {
            var f = pop();
            if (f && f.dict) {
                var d = f.dict, t1 = d.get('__t1') || null, t42 = d.get('__t42') || null, base = d.get('__base');
                // Type 3 font defined by the PS program itself (raw dict with
                // FontType 3 + CharProcs + BuildGlyph/BuildChar).
                var t3 = null;
                if (d.get('FontType') === 3) {
                    var cpFM = (d.get('FontMatrix') && d.get('FontMatrix').arr) || [0.001, 0, 0, 0.001, 0, 0];
                    t3 = { font: f, charProcs: d.get('CharProcs') && d.get('CharProcs').dict, encoding: encMapFromArray(d.get('Encoding')), fontMatrix: cpFM };
                }
                var fm = (d.get('FontMatrix') && d.get('FontMatrix').arr) || (t1 ? t1.fontMatrix : [0.001, 0, 0, 0.001, 0, 0]);
                var mtx = f.__matrix || [1, 0, 0, 1, 0, 0];
                var enc = encMapFromArray(d.get('Encoding'));
                var sz = Math.abs(mtx[3]) || Math.abs(mtx[0]) || 12;
                gs.font = { source: f, t1: t1, t42: t42, t3: t3, base: base || (keyName(d.get('FontName') || { litname: 'Helvetica' })), size: sz, matrix: mtx, fontMatrix: fm, encoding: enc };
            } else {
                gs.font = { base: (f && f.fontobj) || 'Helvetica', size: (f && f.size) || 12, t1: (f && f.t1) || null, matrix: (f && f.matrix) || [12, 0, 0, 12, 0, 0] };
            }
        });
        def('show', function () { var s = pop(); var str = s.str !== undefined ? s.str : String(s); anyShow(str); });
        systemdict.set('StandardEncoding', encArray(STD_ENCODING));
        var latinEncoding = Object.assign({}, STD_ENCODING), latinNames = 'space exclamdown cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot hyphen registered macron degree plusminus twosuperior threesuperior acute mu paragraph periodcentered cedilla onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown Agrave Aacute Acircumflex Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis Eth Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave iacute icircumflex idieresis eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis'.split(' ');
        latinEncoding[39] = 'quoteright'; latinEncoding[96] = 'quoteleft'; latinNames.forEach(function (name, i) { latinEncoding[160 + i] = name; });
        systemdict.set('ISOLatin1Encoding', encArray(latinEncoding));
        // $error and errordict exist in every PostScript interpreter (PLRM 3.11).
        // Adobe's CoolType procset probes $error for a printer-supplied
        // SubstituteFont (falling back to Courier when absent); without $error
        // that definition never happened and a later //SubstituteFont aborted
        // the whole import ("undefined: SubstituteFont").
        systemdict.set('$error', { dict: new Map([['newerror', false], ['errorname', NULLOBJ], ['command', NULLOBJ], ['recordstacks', false], ['binary', false]]) });
        // errordict holds a procedure per standard error plus handleerror
        // (PLRM 3.11.1). Our errors are raised natively, so these are only
        // here to be looked up / saved / replaced by procsets.
        var errorDictMap = new Map();
        ('handleerror configurationerror dictfull dictstackoverflow dictstackunderflow execstackoverflow interrupt invalidaccess invalidcontext invalidexit invalidfileaccess invalidfont invalidid invalidrestore ioerror limitcheck nocurrentpoint rangecheck stackoverflow stackunderflow syntaxerror timeout typecheck undefined undefinedfilename undefinedresource undefinedresult unmatchedmark unregistered VMerror').split(' ')
          .forEach(function (n) { errorDictMap.set(n, { proc: [] }); });
        systemdict.set('errordict', { dict: errorDictMap });
        // Level 2 VM model (PLRM 3.7): we keep one VM, but the allocation-mode
        // flag, globaldict and the shared font directory must exist — every
        // Adobe procset (AGM, CoolType) uses them in its first lines, and
        // without them the procsets' definitions failed piecemeal (img, the
        // font machinery) until inline image data ran as code.
        var vmGlobal = false, globalDict = new Map();
        systemdict.set('globaldict', { dict: globalDict });
        systemdict.set('shareddict', { dict: globalDict });
        systemdict.set('SharedFontDirectory', { dict: new Map() });
        def('currentglobal', function () { push(vmGlobal); });
        def('setglobal', function () { vmGlobal = !!pop(); });
        def('currentshared', function () { push(vmGlobal); });
        def('gcheck', function () { pop(); push(false); });
        def('currentpacking', function () { push(false); });
        def('realtime', function () { push(Math.floor(Date.now() % 2147483647)); });
        def('usertime', function () { push(Math.floor((typeof performance !== 'undefined' ? performance.now() : Date.now()) % 2147483647)); });
        def('vmstatus', function () { push(0); push(0); push(268435456); });
        systemdict.set('statusdict', { dict: new Map() });
        systemdict.set('serverdict', { dict: new Map() });
        systemdict.set('userdict', { dict: userdict });
        systemdict.set('systemdict', { dict: systemdict });
        systemdict.set('product', { str: 'KeyPDF' });
        // Type 42 (embedded TrueType) → real PDF text via a Type0/CIDFontType2 font
        // with Identity encoding: emit the glyph GIDs (2 bytes each) as the Tj string.
        function showType42(str, charSpace, wordSpace) {
            var rec = ensureT42Res(gs.font.base, gs.font.t42);
            var enc = gs.font.encoding || gs.font.t42.encoding || {};
            var cs = gs.font.t42.charstrings || {};
            var ttf = rec.ttf, upm = (ttf && ttf.unitsPerEm) || 1000;
            var sz = gs.font.size || 12, matrix = gs.font.matrix || [sz, 0, 0, sz, 0, 0], m = gs.ctm, gids = [], adv = 0;
            for (var i = 0; i < str.length; i++) {
                var code = str.charCodeAt(i);
                var gname = enc[code] || gs.font.t42.encoding[code];
                var gid = (gname && cs[gname] != null) ? cs[gname] : (ttf && ttf.charToGid ? (ttf.charToGid(code) || 0) : 0);
                var w = (ttf && ttf.advance) ? ttf.advance(gid) : upm / 2;
                rec.usedGids[gid] = Math.round(w * 1000 / upm);
                gids.push(gid & 0xffff);
                adv += w / upm;
            }
            if (gids.length) {
                emit(colorFill()); emit('BT'); emit('/' + rec.res + ' 1 Tf');
                if (charSpace) emit(num2(charSpace) + ' Tc');
                if (wordSpace) emit(num2(wordSpace) + ' Tw');
                var tm = mulm(matrix, m); tm[4] += cpx - m[4]; tm[5] += cpy - m[5]; emit(fmtCtm(tm) + ' Tm');
                var hex = ''; for (var g = 0; g < gids.length; g++) hex += ('000' + gids[g].toString(16)).slice(-4);
                emit('<' + hex + '> Tj'); emit('ET');
                if (charSpace) emit('0 Tc');
                if (wordSpace) emit('0 Tw');
            }
            setCP(cux + matrix[0] * adv, cuy + matrix[1] * adv);
        }
        // Type 3 fonts: user-defined glyph procedures. Draw each glyph inline by
        // running its CharProc under a CTM = current-CTM ∘ size ∘ FontMatrix placed
        // at the current point (so the proc's glyph-space drawing lands correctly);
        // d0/d1 in the proc report the advance width.
        function showType3(str, charSpace, wordSpace) {
            var font = gs.font, t3 = font.t3, fm = font.fontMatrix || t3.fontMatrix;
            var matrix = mulm(fm, font.matrix || [font.size, 0, 0, font.size, 0, 0]);
            var enc = font.encoding || t3.encoding || {}, base = gs.ctm.slice();
            for (var i = 0; i < str.length; i++) {
                var code = str.charCodeAt(i), name = enc[code] || '.notdef', d = t3.font.dict;
                var proc = d.get('BuildGlyph') || d.get('BuildChar') || (t3.charProcs && (t3.charProcs.get(name) || t3.charProcs.get('.notdef')));
                if (!proc || !proc.proc) throw new PSError('invalidfont: missing glyph procedure');
                var gc = mulm(matrix, base); gc[4] += cpx - base[4]; gc[5] += cpy - base[5];
                var depth = gstack.length, operands = ops.length, wx, wy;
                saveGS(); emit('q'); glyphWx = glyphWy = 0;
                try {
                    gs.ctm = gc; resetPath(); pendingText = null;
                    if (d.get('BuildGlyph') || d.get('BuildChar')) { push(t3.font); push(d.get('BuildGlyph') ? { litname: name } : code); }
                    runProc(proc.proc); wx = glyphWx; wy = glyphWy;
                } finally { ops.length = operands; while (gstack.length > depth) { emit('Q'); restoreGS(); } }
                setCP(cux + matrix[0] * wx + matrix[2] * wy + (charSpace || 0) + (code === 32 ? wordSpace || 0 : 0), cuy + matrix[1] * wx + matrix[3] * wy);
            }
        }
        function anyShow(str, cs, ws) { if (gs.font && gs.font.t3) { showType3(str, cs, ws); return; } beginPaint(); try { if (gs.font && gs.font.t42) showType42(str, cs, ws); else if (gs.font && gs.font.t1) showType1(str, cs, ws); else showText(str, cs, ws); } finally { emit('Q'); } }
        // ax ay string ashow — add (ax,ay) to every glyph's advance.
        function adjustedShow(str, ax, ay, cx, cy, code) { for (var i = 0; i < str.length; i++) { anyShow(str[i]); setCP(cux + ax + (str.charCodeAt(i) === code ? cx : 0), cuy + ay + (str.charCodeAt(i) === code ? cy : 0)); } }
        def('ashow', function () { var s = pop(), ay = popNum(), ax = popNum(); adjustedShow(s.str, ax, ay, 0, 0, -1); });
        // cx cy char string widthshow — add (cx,cy) after each `char` (a space).
        def('widthshow', function () { var s = pop(), code = popNum(), cy = popNum(), cx = popNum(); adjustedShow(s.str, 0, 0, cx, cy, code); });
        // cx cy char ax ay string awidthshow
        def('awidthshow', function () { var s = pop(), ay = popNum(), ax = popNum(), code = popNum(), cy = popNum(), cx = popNum(); adjustedShow(s.str, ax, ay, cx, cy, code); });
        def('stringwidth', function () {
            var str = pop().str, f = gs.font || { base: 'Helvetica', size: 12 }, width = 0;
            var matrix = f.matrix || [f.size, 0, 0, f.size, 0, 0], x = 0, y = 0;
            if (f.t1) {
                var enc = f.encoding || f.t1.encoding, fm = f.fontMatrix || f.t1.fontMatrix;
                for (var i = 0; i < str.length; i++) width += t1Width(f.t1, enc[str.charCodeAt(i)] || '.notdef');
                x = width * fm[0]; y = width * fm[1];
            } else if (f.t3) {
                saveGS(); muted++;
                try { setCP(0, 0); showType3(str); x = cux; y = cuy; }
                finally { muted--; restoreGS(); }
                push(x); push(y); return;
            } else {
                var tt = f.t42 ? ensureT42Res(f.base, f.t42).ttf : ttfFontBytes(f.base);
                for (var j = 0; j < str.length; j++) {
                    var code = str.charCodeAt(j), gid = tt && tt.charToGid(encodedUnicode(f.encoding, code)) || 0;
                    if (f.t42) { var name = (f.encoding || f.t42.encoding)[code]; if (f.t42.charstrings[name] != null) gid = f.t42.charstrings[name]; }
                    width += tt ? tt.advance(gid) / tt.unitsPerEm : 0.5;
                }
                x = width;
            }
            push(matrix[0] * x + matrix[2] * y); push(matrix[1] * x + matrix[3] * y);
        });
        // proc string kshow — show each glyph, running proc (with the two
        // surrounding char codes) between them. Emitted as ONE text object with a
        // colour op before each char's Tj, so PDF auto-advances via font metrics
        // and per-char colour changes (the common kshow use) are preserved.
        def('kshow', function () {
            var s = pop(), p = pop();
            var str = (s && s.str !== undefined) ? s.str : String(s);
            for (var i = 0; i < str.length; i++) {
                if (i > 0 && p && p.proc) { push(str.charCodeAt(i - 1)); push(str.charCodeAt(i)); runProc(p.proc); }
                anyShow(str[i]);
            }
        });
        // (str) bool charpath — defer glyph outlines to the next paint op so the
        // text is emitted through a PDF text render mode (stays real text).
        def('charpath', function () {
            pop(); var str = pop().str, font = gs.font || { base: 'Helvetica', size: 12 }, tt = font.t42 ? ensureT42Res(font.base, font.t42).ttf : font.t1 ? null : ttfFontBytes(font.base);
            if (!font.t1 && !tt) throw new PSError('invalidfont: outlines unavailable');
            var fm = font.t1 ? font.fontMatrix || font.t1.fontMatrix : [1 / tt.unitsPerEm, 0, 0, 1 / tt.unitsPerEm, 0, 0];
            var matrix = mulm(fm, font.matrix || [font.size, 0, 0, font.size, 0, 0]), penX = cux, penY = cuy;
            for (var i = 0; i < str.length; i++) {
                var code = str.charCodeAt(i), name = font.encoding && font.encoding[code], width;
                function point(x, y) { return [penX + matrix[0] * x + matrix[2] * y + matrix[4], penY + matrix[1] * x + matrix[3] * y + matrix[5]]; }
                if (font.t1) {
                    name = name || font.t1.encoding[code] || '.notdef'; var cs = font.t1.charStrings[name];
                    var glyph = cs ? t1Charstring(cs, font.t1.subrs, font.t1, 0) : { paths: [], width: 0 }; width = glyph.width;
                    glyph.paths.forEach(function (path) { var start = point(path.start[0], path.start[1]); moveto(start[0], start[1]); path.segs.forEach(function (seg) { var p = seg.p, a = point(p[0], p[1]); if (seg.t === 'l') lineto(a[0], a[1]); else if (seg.t === 'c') { var b = point(p[2], p[3]), c = point(p[4], p[5]); curveto(a[0], a[1], b[0], b[1], c[0], c[1]); } }); pathOps += 'h\n'; pathUser += 'h\n'; });
                } else {
                    var gid = font.t42 && name && font.t42.charstrings[name] != null ? font.t42.charstrings[name] : tt.charToGid(name ? glyphToUni(name) || code : code);
                    width = tt.advance(gid); tt.glyphPolys(gid).forEach(function (poly) { poly.forEach(function (p, j) { var v = point(p.x, p.y); if (j) lineto(v[0], v[1]); else moveto(v[0], v[1]); }); pathOps += 'h\n'; pathUser += 'h\n'; });
                }
                penX += matrix[0] * width; penY += matrix[1] * width;
            }
            setCP(penX, penY); pendingText = null;
        });
        // (definefont defined above with the font-dict model)
        def('currentfont', function () { push(gs.font && gs.font.source || { fontobj: gs.font ? gs.font.base : 'Helvetica', size: gs.font ? gs.font.size : 12 }); });
        def('selectfont', function () { var size = pop(); systemdict.get('findfont')(); push(size); systemdict.get(size && size.arr ? 'makefont' : 'scalefont')(); systemdict.get('setfont')(); });
        // misc no-ops commonly present
        ['setpagedevice', 'readonly', 'executeonly', 'noaccess', 'usertime', 'realtime', 'vmstatus', 'gc', 'undef', 'banddevice', 'framedevice', 'nulldevice', 'renderbands', 'sethalftonephase', 'currenthalftonephase', 'setscreen', 'settransfer', 'setobjectformat', 'currentpagedevice'].forEach(function (nm) { def(nm, function () { }); });
        def('countdictstack', function () { push(dictstack.length); });
        def('cleardictstack', function () { dictstack.length = 2; });

        function hsb2rgb(h, s, v) { h = ((h % 1) + 1) % 1 * 6; var i = Math.floor(h), f = h - i, p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f)); var r, g, b; switch (i % 6) { case 0: r = v; g = t; b = p; break; case 1: r = q; g = v; b = p; break; case 2: r = p; g = v; b = t; break; case 3: r = p; g = q; b = v; break; case 4: r = t; g = p; b = v; break; default: r = v; g = p; b = q; } return [r, g, b]; }
        function colorToRGB(c) { if (c.op === 'rg') return c.v.slice(); if (c.op === 'g') return [c.v[0], c.v[0], c.v[0]]; var C = c.v[0], M = c.v[1], Y = c.v[2], K = c.v[3]; return [(1 - C) * (1 - K), (1 - M) * (1 - K), (1 - Y) * (1 - K)]; }
        function rgb2hsb(r, g, b) { var mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, h = 0; if (d) { if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4; h /= 6; if (h < 0) h += 1; } return [h, mx ? d / mx : 0, mx]; }

        // ---------- colour / line-state / matrix queries ----------
        def('currentgray', function () { var r = colorToRGB(gs.color); push(0.3 * r[0] + 0.59 * r[1] + 0.11 * r[2]); });
        def('currentrgbcolor', function () { var r = colorToRGB(gs.color); push(r[0]); push(r[1]); push(r[2]); });
        def('currenthsbcolor', function () { var r = colorToRGB(gs.color), h = rgb2hsb(r[0], r[1], r[2]); push(h[0]); push(h[1]); push(h[2]); });
        def('currentcmykcolor', function () { var c = gs.color; if (c.op === 'k') { push(c.v[0]); push(c.v[1]); push(c.v[2]); push(c.v[3]); } else { var r = colorToRGB(c), k = 1 - Math.max(r[0], r[1], r[2]); push(k >= 1 ? 0 : (1 - r[0] - k) / (1 - k)); push(k >= 1 ? 0 : (1 - r[1] - k) / (1 - k)); push(k >= 1 ? 0 : (1 - r[2] - k) / (1 - k)); push(k); } });
        def('currentlinecap', function () { push(gs.lineCap); });
        def('currentlinejoin', function () { push(gs.lineJoin); });
        def('currentmiterlimit', function () { push(gs.miter); });
        def('currentdash', function () { push({ arr: gs.dash[0].slice() }); push(gs.dash[1]); });
        // ---------- matrix ops ----------
        def('identmatrix', function () { var o = pop(); o.arr = [1, 0, 0, 1, 0, 0]; push(o); });
        def('defaultmatrix', function () { var o = pop(); o.arr = [1, 0, 0, 1, 0, 0]; push(o); });
        def('initmatrix', function () { gs.ctm = [1, 0, 0, 1, 0, 0]; ctmChanged(); });
        def('concatmatrix', function () { var m3 = pop(), m2 = pop().arr, m1 = pop().arr; m3.arr = mulm(m1, m2); push(m3); });
        def('invertmatrix', function () { var m2 = pop(), m1 = pop().arr; m2.arr = invm(m1) || [1, 0, 0, 1, 0, 0]; push(m2); });
        // ---------- coordinate transforms ----------
        function popMatrixOr(defM) { var t = ops[ops.length - 1]; if (t && t.arr) { pop(); return t.arr; } return defM; }
        def('transform', function () { var mm = popMatrixOr(gs.ctm), y = popNum(), x = popNum(); push(mm[0] * x + mm[2] * y + mm[4]); push(mm[1] * x + mm[3] * y + mm[5]); });
        def('dtransform', function () { var mm = popMatrixOr(gs.ctm), y = popNum(), x = popNum(); push(mm[0] * x + mm[2] * y); push(mm[1] * x + mm[3] * y); });
        def('itransform', function () { var mm = invm(popMatrixOr(gs.ctm)) || [1, 0, 0, 1, 0, 0], y = popNum(), x = popNum(); push(mm[0] * x + mm[2] * y + mm[4]); push(mm[1] * x + mm[3] * y + mm[5]); });
        def('idtransform', function () { var mm = invm(popMatrixOr(gs.ctm)) || [1, 0, 0, 1, 0, 0], y = popNum(), x = popNum(); push(mm[0] * x + mm[2] * y); push(mm[1] * x + mm[3] * y); });
        // ---------- string search / token ----------
        def('search', function () { var seek = pop(), s = pop(); var ss = s.str || '', sk = seek.str || '', i = ss.indexOf(sk); if (i < 0) { push({ str: ss }); push(false); } else { push({ str: ss.slice(i + sk.length) }); push({ str: sk }); push({ str: ss.slice(0, i) }); push(true); } });
        def('anchorsearch', function () { var seek = pop(), s = pop(); var ss = s.str || '', sk = seek.str || ''; if (ss.indexOf(sk) === 0) { push({ str: ss.slice(sk.length) }); push({ str: sk }); push(true); } else { push({ str: ss }); push(false); } });
        def('token', function () { var s = pop(), file = s.file ? materialize(s) : inputFile(s.str), t = scanObject(file); if (t === null) { push(false); return; } if (!s.file) push(interval(s, file.pos, s.str.length - file.pos)); if (t.num !== undefined) t = t.num; else if (t.lit !== undefined) t = { litname: t.lit }; push(t); push(true); });
        // ---------- access checks (we don't enforce access) ----------
        def('rcheck', function () { pop(); push(true); });
        def('wcheck', function () { pop(); push(true); });
        def('xcheck', function () { var v = pop(); push(typeof v === 'function' || !!(v && (v.proc || v.exe !== undefined || v.exec))); });
        // ---------- rectangles (Level 2) ----------
        function rectPath() {
            // x y w h  |  numarray  |  (accept the common scalar form)
            var t = ops[ops.length - 1];
            var rects = [];
            if (t && (t.arr || t.str !== undefined)) { var a = numberArray(pop()); if (a.length % 4) throw new PSError('rangecheck'); for (var i = 0; i + 3 < a.length; i += 4) rects.push([a[i], a[i + 1], a[i + 2], a[i + 3]]); }
            else { var h = popNum(), w = popNum(), y = popNum(), x = popNum(); rects.push([x, y, w, h]); }
            resetPath();
            for (var r = 0; r < rects.length; r++) { var q = rects[r]; moveto(q[0], q[1]); lineto(q[0] + q[2], q[1]); lineto(q[0] + q[2], q[1] + q[3]); lineto(q[0], q[1] + q[3]); pathOps += 'h\n'; pathUser += 'h\n'; }
        }
        def('rectfill', function () { saveGS(); try { rectPath(); flushFill(false); } finally { restoreGS(); } });
        def('rectstroke', function () { var matrix = matrixDestination(); saveGS(); try { if (matrix && matrix.arr.length !== 6) { push(matrix); matrix = null; } rectPath(); if (matrix) gs.ctm = mulm(matrix.arr, gs.ctm); flushStroke(); } finally { restoreGS(); } });
        def('rectclip', function () { rectPath(); doClip('W'); resetPath(); });
        // Flatten only for clippath queries; actual painting retains PDF's exact
        // successive clipping operations, including cubic curves and holes.
        function clippingPath() {
            var b = curBox, page = b[0] + ' ' + b[1] + ' m\n' + b[2] + ' ' + b[1] + ' l\n' + b[2] + ' ' + b[3] + ' l\n' + b[0] + ' ' + b[3] + ' l\nh\n';
            var clips = [{ path: page, rule: 'W' }].concat(gs.clip || []); if (clips.length === 1) return page;
            var regions = clips.map(function (c) { return { paths: flattenedSubpaths(c.path), rule: c.rule }; }), edges = [];
            regions.forEach(function (r) { r.paths.forEach(function (s) { var p = s.points; for (var i = 0; i < p.length; i++) { var a = p[i], b = p[(i + 1) % p.length]; if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-8) edges.push({ a: a, b: b, cuts: [0, 1] }); } }); });
            if (edges.length > 3000) throw new PSError('limitcheck: clippath complexity');
            function cross(x, y, u, v) { return x * v - y * u; }
            for (var i = 0; i < edges.length; i++) for (var j = i + 1; j < edges.length; j++) {
                tick(); var e = edges[i], f = edges[j], ax = e.b[0] - e.a[0], ay = e.b[1] - e.a[1], bx = f.b[0] - f.a[0], by = f.b[1] - f.a[1], dx = f.a[0] - e.a[0], dy = f.a[1] - e.a[1], det = cross(ax, ay, bx, by);
                if (Math.abs(det) > 1e-10) { var t = cross(dx, dy, bx, by) / det, u = cross(dx, dy, ax, ay) / det; if (t >= 0 && t <= 1 && u >= 0 && u <= 1) { e.cuts.push(t); f.cuts.push(u); } }
                else if (Math.abs(cross(dx, dy, ax, ay)) < 1e-8) { [f.a, f.b].forEach(function (p) { var t = ((p[0] - e.a[0]) * ax + (p[1] - e.a[1]) * ay) / (ax * ax + ay * ay); if (t > 0 && t < 1) e.cuts.push(t); }); [e.a, e.b].forEach(function (p) { var u = ((p[0] - f.a[0]) * bx + (p[1] - f.a[1]) * by) / (bx * bx + by * by); if (u > 0 && u < 1) f.cuts.push(u); }); }
            }
            function inside(x, y) { return clips.every(function (c) { return pointInPath(c.path, x, y, c.rule === 'W*'); }); }
            function key(p) { return Math.round(p[0] * 1e6) + ',' + Math.round(p[1] * 1e6); }
            var segments = new Map();
            edges.forEach(function (e) { e.cuts.sort(function (a, b) { return a - b; }); for (var i = 1; i < e.cuts.length; i++) { var t = e.cuts[i - 1], u = e.cuts[i]; if (u - t < 1e-9) continue; var dx = e.b[0] - e.a[0], dy = e.b[1] - e.a[1], len = Math.hypot(dx, dy), a = [e.a[0] + dx * t, e.a[1] + dy * t], b = [e.a[0] + dx * u, e.a[1] + dy * u], x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2, nx = -dy / len * 1e-5, ny = dx / len * 1e-5; var left = inside(x + nx, y + ny), right = inside(x - nx, y - ny); if (left !== right) { if (!left) { var tmp = a; a = b; b = tmp; } segments.set(key(a) + ':' + key(b), { a: a, b: b }); } } });
            var outgoing = new Map(); segments.forEach(function (s) { var k = key(s.a); if (!outgoing.has(k)) outgoing.set(k, []); outgoing.get(k).push(s); });
            var polygons = []; segments.forEach(function (s) { if (s.used) return; var points = [], first = key(s.a), next = s; while (next && !next.used) { next.used = true; points.push(next.a); var end = key(next.b); if (end === first) break; next = (outgoing.get(end) || []).find(function (n) { return !n.used; }); } if (points.length >= 3) polygons.push({ points: points, closed: true }); });
            return polygonsToPath(polygons);
        }
        def('clippath', function () { replaceDevicePath(clippingPath()); });
        // ---------- graphics-state objects (Level 2) ----------
        function snapGS() { saveGS(); return gstack.pop(); }
        function applyGS(s) { gstack.push(Object.assign({}, s, { ctm: s.ctm.slice(), color: { op: s.color.op, v: s.color.v.slice() }, dash: [s.dash[0].slice(), s.dash[1]] })); restoreGS(); }
        def('gstate', function () { push({ gstate: snapGS() }); });
        def('currentgstate', function () { var o = pop(); o.gstate = snapGS(); push(o); });
        def('setgstate', function () { var o = pop(); if (o && o.gstate) applyGS(o.gstate); });
        // ---------- tangent arc (arcto / arct) ----------
        function arcTo(x1, y1, x2, y2, r, wantPts) {
            var x0 = cux, y0 = cuy;
            var a1x = x0 - x1, a1y = y0 - y1, a2x = x2 - x1, a2y = y2 - y1;
            var l1 = Math.hypot(a1x, a1y) || 1e-6, l2 = Math.hypot(a2x, a2y) || 1e-6;
            var ang = Math.acos(Math.max(-1, Math.min(1, (a1x * a2x + a1y * a2y) / (l1 * l2))));
            var tanDist = r / Math.tan(ang / 2);
            var t1x = x1 + a1x / l1 * tanDist, t1y = y1 + a1y / l1 * tanDist;
            var t2x = x1 + a2x / l2 * tanDist, t2y = y1 + a2y / l2 * tanDist;
            // center: along the internal bisector at distance r/sin(ang/2)
            var bx = a1x / l1 + a2x / l2, by = a1y / l1 + a2y / l2, bl = Math.hypot(bx, by) || 1e-6;
            var cd = r / Math.sin(ang / 2);
            var cxx = x1 + bx / bl * cd, cyy = y1 + by / bl * cd;
            var sa = Math.atan2(t1y - cyy, t1x - cxx), ea = Math.atan2(t2y - cyy, t2x - cxx);
            var cross = a1x * a2y - a1y * a2x; // turn direction
            lineto(t1x, t1y);
            arc(cxx, cyy, r, sa * 180 / Math.PI, ea * 180 / Math.PI, cross > 0);
            if (wantPts) { push(t1x); push(t1y); push(t2x); push(t2y); }
        }
        def('arcto', function () { var r = popNum(), y2 = popNum(), x2 = popNum(), y1 = popNum(), x1 = popNum(); arcTo(x1, y1, x2, y2, r, true); });
        def('arct', function () { var r = popNum(), y2 = popNum(), x2 = popNum(), y1 = popNum(), x1 = popNum(); arcTo(x1, y1, x2, y2, r, false); });
        // ---------- misc ----------
        def('cshow', function () { var s = pop(), p = pop(); var str = s.str || ''; for (var i = 0; i < str.length; i++) { push(str.charCodeAt(i)); push({ str: str[i] }); systemdict.get('stringwidth')(); execute(p); } });
        def('maxlength', function () { var d = pop(); push(d && d.dict ? Math.max(d.dict.size, 8) : 0); });
        def('packedarray', function () { var nn = popNum(); var a = new Array(nn); for (var i = nn - 1; i >= 0; i--) a[i] = pop(); push({ arr: a, packed: true }); });
        def('dictstack', function () { var o = pop(); push(o); });
        def('rrand', function () { push(Math.floor(Math.random() * 0x7fffffff)); });
        def('undefinefont', function () { pop(); });
        // User paths are independent of the current path when painted.
        function runUserPath() {
            var up = pop(), a = up && (up.proc || up.arr);
            if (!a) throw new PSError('typecheck');
            if (a.length === 2 && a[1] && a[1].str !== undefined) {
                var nums = numberArray(a[0]), codes = a[1].str, cursor = 0;
                var names = ['setbbox', 'moveto', 'rmoveto', 'lineto', 'rlineto', 'curveto', 'rcurveto', 'arc', 'arcn', 'arct', 'closepath', 'ucache'];
                var counts = [4, 2, 2, 2, 2, 6, 6, 5, 5, 5, 0, 0];
                for (var j = 0; j < codes.length; j++) {
                    var code = codes.charCodeAt(j), repeat = 1;
                    if (code > 32) { repeat = code - 32; code = codes.charCodeAt(++j); }
                    if (code >= names.length || !Number.isInteger(code)) throw new PSError('typecheck');
                    for (var k = 0; k < repeat; k++) {
                        tick(); if (cursor + counts[code] > nums.length) throw new PSError('typecheck');
                        for (var n = 0; n < counts[code]; n++) push(Number(nums[cursor++]));
                        systemdict.get(names[code])();
                    }
                }
                if (cursor !== nums.length) throw new PSError('typecheck');
            } else runProc(a);
        }
        function paintUserPath(mode) {
            var matrix = null;
            if (mode === 'stroke' && ops[ops.length - 1] && ops[ops.length - 1].arr && ops[ops.length - 1].arr.length === 6) matrix = pop().arr.map(Number);
            var up = pop(); saveGS();
            try { resetPath(); push(up); runUserPath(); if (matrix) gs.ctm = mulm(matrix, gs.ctm); if (mode === 'stroke') flushStroke(); else flushFill(mode === 'even'); }
            finally { restoreGS(); }
        }
        def('ufill', function () { paintUserPath('fill'); });
        def('ueofill', function () { paintUserPath('even'); });
        def('ustroke', function () { paintUserPath('stroke'); });
        def('ustrokepath', function () { var matrix = null; if (ops[ops.length - 1] && ops[ops.length - 1].arr && ops[ops.length - 1].arr.length === 6) matrix = pop().arr.map(Number); resetPath(); runUserPath(); var old = gs.ctm; try { if (matrix) gs.ctm = mulm(matrix, old); replaceDevicePath(strokeOutline(pathOps)); } finally { gs.ctm = old; syncCurrentPoint(); } });

        // ---------- additional PLRM operators ----------
        // Functionally meaningful ones:
        def('arccos', function () { push(Math.acos(Math.max(-1, Math.min(1, popNum()))) * 180 / Math.PI); });
        def('arcsin', function () { push(Math.asin(Math.max(-1, Math.min(1, popNum()))) * 180 / Math.PI); });
        def('initgraphics', function () { gs.ctm = [1, 0, 0, 1, 0, 0]; gs.clip = []; gs.cspace = 'DeviceGray'; gs.fillPattern = null; gs.color = { op: 'g', v: [0] }; gs.lineWidth = 1; gs.lineCap = 0; gs.lineJoin = 0; gs.miter = 10; gs.dash = [[], 0]; resetPath(); });
        def('initclip', function () { gs.clip = []; });
        def('clipsave', function () { gs.clipSaves = (gs.clipSaves || []).concat([gs.clip]); });
        def('cliprestore', function () { var saved = gs.clipSaves || []; if (saved.length) { gs.clip = saved[saved.length - 1]; gs.clipSaves = saved.slice(0, -1); } else gs.clip = gstack.length ? gstack[gstack.length - 1].clip : []; });
        def('setbbox', function () { popNum(); popNum(); popNum(); popNum(); });
        def('pathbbox', function () {
            var nums = (reprojectPath(pathOps, invm(gs.ctm) || [1, 0, 0, 1, 0, 0]).match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
            if (nums.length < 2) throw new PSError('nocurrentpoint');
            var xs = [], ys = [];
            for (var i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
            push(Math.min.apply(null, xs)); push(Math.min.apply(null, ys)); push(Math.max.apply(null, xs)); push(Math.max.apply(null, ys));
        });
        def('reversepath', function () {
            var paths = [], path, point;
            pathCommands(pathOps).forEach(function (c) { if (c.op === 'm') { path = { start: c.p, segments: [], closed: false }; paths.push(path); point = c.p; } else if (path && c.op === 'h') path.closed = true; else if (path) { path.segments.push({ op: c.op, p: c.p, start: point }); point = c.p.slice(-2); } });
            var out = '';
            paths.forEach(function (p) { var segments = p.segments, start = segments.length ? segments[segments.length - 1].p.slice(-2) : p.start; out += start.join(' ') + ' m\n'; for (var i = segments.length - 1; i >= 0; i--) { var s = segments[i]; out += (s.op === 'c' ? s.p.slice(2, 4).concat(s.p.slice(0, 2), s.start) : s.start).join(' ') + ' ' + s.op + '\n'; } if (p.closed) out += 'h\n'; });
            replaceDevicePath(out);
        });
        def('flattenpath', function () { replaceDevicePath(polygonsToPath(flattenedSubpaths(pathOps))); });
        def('pathforall', function () {
            var pc = pop(), cc = pop(), lc = pop(), mc = pop();
            var toks = reprojectPath(pathOps, invm(gs.ctm) || [1, 0, 0, 1, 0, 0]).trim().split(/\s+/), i = 0;
            while (i < toks.length) {
                var t = toks[i];
                if (t === 'm') { }
                else if (/^-?\d/.test(t)) {
                    // read numbers until an operator
                    var nums = []; while (i < toks.length && /^-?\d/.test(toks[i])) { nums.push(Number(toks[i])); i++; }
                    var op = toks[i];
                    if (op === 'm') { push(nums[0]); push(nums[1]); if (mc.proc) runProc(mc.proc); }
                    else if (op === 'l') { push(nums[0]); push(nums[1]); if (lc.proc) runProc(lc.proc); }
                    else if (op === 'c') { for (var k = 0; k < 6; k++) push(nums[k]); if (cc.proc) runProc(cc.proc); }
                    i++; continue;
                } else if (t === 'h') { if (pc.proc) runProc(pc.proc); }
                i++;
            }
        });
        function spaceDefinition(cs) { return cs && cs.definition || cs || 'DeviceGray'; }
        function spaceName(cs) { cs = spaceDefinition(cs); return cs.arr ? keyName(cs.arr[0]) : typeof cs === 'string' ? cs : keyName(cs); }
        function colorCount(cs) { cs = spaceDefinition(cs); var name = spaceName(cs); if (name === 'DeviceN') return cs.arr[1].arr.length; if (name === 'DeviceRGB' || name === 'CIEBasedABC') return 3; if (name === 'DeviceCMYK') return 4; return 1; }
        function tint(proc, values, count) {
            var saved = ops.slice();
            try { values.forEach(push); execute(proc); if (ops.length !== saved.length + count) throw new PSError('rangecheck: tint transform'); return ops.slice(-count).map(function (v) { if (typeof v !== 'number') throw new PSError('typecheck'); return v; }); }
            finally { ops.length = 0; saved.forEach(push); }
        }
        function convertColor(cs, values) {
            cs = spaceDefinition(cs); var name = spaceName(cs), a = cs.arr;
            if (/^Device(Gray|RGB|CMYK)$/.test(name)) return { op: name === 'DeviceRGB' ? 'rg' : name === 'DeviceCMYK' ? 'k' : 'g', v: values };
            if (name === 'Indexed') {
                var n = colorCount(a[1]), index = Math.max(0, Math.min(a[2], Math.round(values[0]))), table = a[3], v;
                if (table.str !== undefined) { v = []; for (var i = 0; i < n; i++) v.push((table.str.charCodeAt(index * n + i) || 0) / 255); }
                else v = tint(table, [index], n);
                return convertColor(a[1], v);
            }
            if (name === 'Separation' || name === 'DeviceN') return convertColor(a[2], tint(a[3], values, colorCount(a[2])));
            throw new PSError('unsupported colorspace: ' + name);
        }
        def('setcolorspace', function () {
            var cs = pop(), name = spaceName(cs), values = new Array(colorCount(cs)).fill(0);
            if (name === 'DeviceCMYK') values[3] = 1; if (name === 'Separation' || name === 'DeviceN') values.fill(1);
            gs.cspace = { definition: cs, components: values }; gs.fillPattern = null;
            gs.color = name === 'Pattern' ? { op: 'g', v: [0] } : convertColor(cs, values);
        });
        def('currentcolorspace', function () { var cs = spaceDefinition(gs.cspace); push(cs.arr ? cs : { arr: [typeof cs === 'string' ? { litname: cs } : cs] }); });
        def('setcolor', function () {
            // /Pattern setcolorspace ... <pattern> setcolor  → pattern fill
            if (ops.length && ops[ops.length - 1] && ops[ops.length - 1].patternRec) { gs.fillPattern = pop().patternRec; return; }
            var vals = []; while (ops.length && typeof ops[ops.length - 1] === 'number') vals.unshift(popNum());
            gs.fillPattern = null;
            if (vals.length === 4) gs.color = { op: 'k', v: vals }; else if (vals.length === 3) gs.color = { op: 'rg', v: vals }; else if (vals.length >= 1) gs.color = { op: 'g', v: [vals[0]] };
        });
        def('currentcolor', function () { var v = gs.cspace && gs.cspace.components || gs.color.v; for (var i = 0; i < v.length; i++) push(v[i]); });
        def('setoverprint', function () { gs.overprint = pop() === true; });
        def('currentoverprint', function () { push(!!gs.overprint); });
        def('setoverprintmode', function () { gs.opm = popNum(); });
        def('currentoverprintmode', function () { push(gs.opm || 0); });
        def('setsmoothness', function () { gs.smooth = popNum(); });
        def('currentsmoothness', function () { push(gs.smooth || 0); });
        def('setstrokeadjust', function () { gs.sa = pop() === true; });
        def('currentstrokeadjust', function () { push(!!gs.sa); });
        // Positioned show variants.
        function showChars(str, xoffs, yoffs) {
            if ((xoffs && xoffs.length < str.length) || (yoffs && yoffs.length < str.length)) throw new PSError('rangecheck');
            for (var i = 0; i < str.length; i++) {
                var x = cux, y = cuy; anyShow(str[i]);
                var dx = xoffs ? (xoffs[i] || 0) : 0, dy = yoffs ? (yoffs[i] || 0) : 0;
                setCP(x + dx, y + dy);
            }
        }
        def('xshow', function () { var xs = pop(), s = pop(); showChars(s.str || '', numberArray(xs), null); });
        def('yshow', function () { var ys = pop(), s = pop(); showChars(s.str || '', null, numberArray(ys)); });
        def('xyshow', function () { var xy = pop(), s = pop(); var a = numberArray(xy), xo = [], yo = []; if (a.length < 2 * (s.str || '').length) throw new PSError('rangecheck'); for (var i = 0; i < a.length; i += 2) { xo.push(a[i]); yo.push(a[i + 1]); } showChars(s.str || '', xo, yo); });
        var GLYPHNAMES = { space: ' ', period: '.', comma: ',', hyphen: '-', slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };
        def('glyphshow', function () { var g = pop(); var nm = keyName(g); var ch = GLYPHNAMES[nm] || (nm.length === 1 ? nm : ''); if (ch) showText(ch); });
        def('rsearch', function () { var seek = pop(), s = pop(); var ss = s.str || '', sk = seek.str || '', i = ss.lastIndexOf(sk); if (i < 0) { push({ str: ss }); push(false); } else { push({ str: ss.slice(i + sk.length) }); push({ str: sk }); push({ str: ss.slice(0, i) }); push(true); } });
        // Type3 glyph metrics (used inside CharProcs).
        // Glyph metrics for Type 3 CharProcs: capture the advance width (wx) so
        // showType3 can advance the current point. d0/setcharwidth = `wx wy`;
        // d1/setcachedevice = `wx wy llx lly urx ury`.
        def('setcachedevice', function () { popNum(); popNum(); popNum(); popNum(); glyphWy = popNum(); glyphWx = popNum(); });
        def('setcachedevice2', function () { for (var i = 0; i < 8; i++) popNum(); var wy2 = popNum(), wx2 = popNum(); glyphWx = wx2; });
        def('setcharwidth', function () { glyphWy = popNum(); glyphWx = popNum(); });
        def('d1', function () { popNum(); popNum(); popNum(); popNum(); glyphWy = popNum(); glyphWx = popNum(); });
        def('d0', function () { glyphWy = popNum(); glyphWx = popNum(); });
        def('rootfont', function () { push({ fontobj: gs.font ? gs.font.base : 'Helvetica', size: gs.font ? gs.font.size : 12 }); });
        def('currentcolor', function () { var v = gs.cspace && gs.cspace.components || gs.color.v; for (var i = 0; i < v.length; i++) push(v[i]); });
        def('countexecstack', function () { push(0); });
        def('execstack', function () { var o = pop(); push(o); });
        // Hit-testing (conservative: report no hit) — pops its operands.
        function popHit(mode) { var y = popNum(), x = popNum(), p = apply(x, y); push(pointInPath(mode === 'stroke' ? strokeOutline(pathOps) : pathOps, p[0], p[1], mode === 'even')); }
        def('infill', function () { popHit('fill'); });
        def('ineofill', function () { popHit('even'); });
        def('instroke', function () { popHit('stroke'); });
        function userHit(mode) { var path = pop(); saveGS(); try { resetPath(); push(path); runUserPath(); popHit(mode); } finally { restoreGS(); } }
        def('inufill', function () { userHit('fill'); });
        def('inueofill', function () { userHit('even'); });
        def('inustroke', function () { userHit('stroke'); });
        // Images: consume operands (dict / level-1 / colorimage forms) AND place the
        // reconstructed raster. The encoded data was captured by extractImages(); we
        // take the next block in execution order and register a PDF image XObject at
        // the current CTM. Our exporter emits ImageMatrix [w 0 0 -h 0 h] + a placement
        // concat, so the PS image fills the unit square under the CTM — exactly PDF's
        // own image placement — hence `q <ctm> cm /ImN Do Q`.
        function placeImage(blk, matrix) {
            if (!blk) { report('unsupported image data source', 'image'); return; }
            var name = 'Im' + (++imgSeq);
            curImages.push({ name: name, blk: blk });
            // PS ImageMatrix maps user coordinates to sample coordinates. PDF's
            // image occupies a unit square with its first sample at the top left.
            var placement = gs.ctm;
            if (matrix) { var inverse = invm(matrix); if (!inverse) throw new PSError('undefinedresult'); placement = mulm(mulm([blk.w, 0, 0, -blk.h, 0, blk.h], inverse), gs.ctm); }
            beginPaint(); emit(fmtCtm(placement) + ' cm');
            if (blk.isMask) emit(colorFill());     // imagemask paints in the current fill colour
            emit('/' + name + ' Do');
            emit('Q');
        }
        function readImageSource(source, count) {
            var bytes = new Uint8Array(count), offset = 0;
            if (source && source.file) { for (; offset < count; offset++) { var byte = readByte(source); if (byte < 0) throw new PSError('ioerror: short image data'); bytes[offset] = byte; } return bytes; }
            while (offset < count) {
                tick(); var chunk = source;
                if (source && source.proc) { runProc(source.proc); chunk = pop(); }
                if (!chunk || chunk.str === undefined) throw new PSError('unsupported image data source');
                if (!chunk.str.length) throw new PSError('ioerror: short image data');
                var n = Math.min(count - offset, chunk.str.length);
                for (var i = 0; i < n; i++) bytes[offset++] = chunk.str.charCodeAt(i) & 255;
            }
            return bytes;
        }
        // Multiple data sources are read ROUND-ROBIN (PLRM 4.10.7): source 0,
        // 1, …, n-1, then 0 again, each call's string going to its own plane.
        // Producers often have every source read the SAME filter one row at a
        // time (Acrobat's AGM: C row, M row, Y row, K row, …); reading each
        // plane to completion first interleaved the channels into streaks.
        function readPlanesRoundRobin(sources, perPlane, rowBytes) {
            var planes = sources.map(function () { return new Uint8Array(perPlane); });
            var offs = sources.map(function () { return 0; });
            var remaining = sources.length;
            while (remaining > 0) {
                var progressed = false;
                for (var si = 0; si < sources.length; si++) {
                    if (offs[si] >= perPlane) continue;
                    tick();
                    var src = sources[si], want = perPlane - offs[si];
                    if (src && src.file) {
                        var n = Math.min(want, rowBytes || want);
                        for (var k = 0; k < n; k++) { var byte = readByte(src); if (byte < 0) throw new PSError('ioerror: short image data'); planes[si][offs[si]++] = byte; }
                    } else {
                        var chunk = src;
                        if (src && src.proc) { runProc(src.proc); chunk = pop(); }
                        if (!chunk || chunk.str === undefined) throw new PSError('unsupported image data source');
                        if (!chunk.str.length) throw new PSError('ioerror: short image data');
                        var m = Math.min(want, chunk.str.length);
                        for (var q = 0; q < m; q++) planes[si][offs[si]++] = chunk.str.charCodeAt(q) & 255;
                        // a constant (non-procedure) string source is reused each turn
                    }
                    progressed = true;
                    if (offs[si] >= perPlane) remaining--;
                }
                if (!progressed) break;
            }
            return planes;
        }
        function paintImage(w, h, bpc, matrix, sources, components, mask, decode, cs) {
            // Preserve the existing encoded-stream path. Runtime sources cover
            // programmatically generated images, including Type 3 bitmap glyphs.
            var scanned = selectedImage; selectedImage = null;
            if (scanned) { placeImage(scanned, matrix); return; }
            if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || [1, 2, 4, 8, 12, 16].indexOf(bpc) < 0 || [1, 3, 4].indexOf(components) < 0 || (sources.length !== 1 && sources.length !== components)) throw new PSError('rangecheck');
            var rowBytes = Math.ceil(w * components * bpc / 8), count = rowBytes * h;
            if (count > 67108864) throw new PSError('limitcheck: image size');
            var bytes;
            if (sources.length === 1 && sources[0] && sources[0].file && /^(DCTDecode|CCITTFaxDecode|FlateDecode|LZWDecode)$/.test(sources[0].filter)) {
                var stream = sources[0], raw = readAll(stream.source), parms = '';
                stream.params.forEach(function (v, k) { if (typeof v === 'number' || typeof v === 'boolean') parms += '/' + k + ' ' + v + ' '; });
                placeImage({ w: w, h: h, bpc: bpc, cs: cs || (components === 4 ? 'DeviceCMYK' : components === 3 ? 'DeviceRGB' : 'DeviceGray'), bytes: raw, isMask: mask, decode: decode, filter: '/' + stream.filter, ccittParms: parms ? '<< ' + parms + '>>' : null }, matrix); return;
            }
            if (sources.length === 1) bytes = readImageSource(sources[0], count);
            else {
                var planeRow = Math.ceil(w * bpc / 8), planes = readPlanesRoundRobin(sources, planeRow * h, planeRow); bytes = new Uint8Array(count);
                for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) for (var c = 0; c < components; c++) {
                    tick();
                    for (var bit = 0; bit < bpc; bit++) { var from = x * bpc + bit, to = (x * components + c) * bpc + bit; bytes[y * rowBytes + (to >> 3)] |= ((planes[c][y * planeRow + (from >> 3)] >> (7 - (from & 7))) & 1) << (7 - (to & 7)); }
                }
            }
            // PDF does not support 12-bit image samples. Expand to 16 bits while
            // retaining normalized sample values and the original Decode mapping.
            if (bpc === 12) {
                var expanded = new Uint8Array(w * h * components * 2), dest = 0;
                for (var y = 0; y < h; y++) for (var s = 0; s < w * components; s++) { tick(); var bit = s * 12, value = 0; for (var k = 0; k < 12; k++) value = value * 2 + ((bytes[y * rowBytes + ((bit + k) >> 3)] >> (7 - ((bit + k) & 7))) & 1); value = Math.round(value * 65535 / 4095); expanded[dest++] = value >> 8; expanded[dest++] = value & 255; }
                bytes = expanded; bpc = 16;
            }
            placeImage({ w: w, h: h, bpc: bpc, cs: cs || (components === 4 ? 'DeviceCMYK' : components === 3 ? 'DeviceRGB' : 'DeviceGray'), bytes: bytes, isMask: mask, decode: decode }, matrix);
        }
        function imageOperator(mask) {
            var src = pop(), matrix, bpc, w, h, decode = null, cs = spaceName(gs.cspace), components = 1, sources;
            if (src && src.dict) {
                var d = src.dict, type = d.get('ImageType'); if (type !== 1) throw new PSError('unsupported ImageType: ' + type);
                w = d.get('Width'); h = d.get('Height'); bpc = mask ? 1 : d.get('BitsPerComponent'); matrix = d.get('ImageMatrix');
                var dec = d.get('Decode'); decode = dec && dec.arr ? dec.arr.join(' ') : null;
                components = mask ? 1 : cs === 'DeviceRGB' ? 3 : cs === 'DeviceCMYK' ? 4 : 1;
                var data = d.get('DataSource'); sources = d.get('MultipleDataSources') === true ? data.arr : [data];
            } else { matrix = pop(); var bits = pop(); bpc = mask ? 1 : bits; if (mask) decode = bits ? '1 0' : '0 1'; h = popNum(); w = popNum(); sources = [src]; cs = 'DeviceGray'; }
            if (!matrix || !matrix.arr || matrix.arr.length !== 6) throw new PSError('typecheck');
            paintImage(w, h, bpc, matrix.arr, sources, components, mask, decode, cs);
        }
        def('image', function () { imageOperator(false); });
        def('imagemask', function () { imageOperator(true); });
        def('colorimage', function () { var n = popNum(), multi = pop(), sources = []; for (var i = 0; i < (multi ? n : 1); i++) sources.unshift(pop()); var matrix = pop(), bpc = popNum(), h = popNum(), w = popNum(); paintImage(w, h, bpc, matrix.arr, sources, n, false, null); });
        imageBlocks.forEach(function (blk, i) { def('__kp_image_' + i, function () { selectedImage = blk; try { systemdict.get(blk.operator)(); } finally { selectedImage = null; } }); });
        // Shadings/patterns: consume operands.
        // shfill — smooth shading (gradient) fill. Translate the PS shading dict to a
        // PDF /Shading resource and emit `sh`; KeyPDF's PDF renderer draws axial/radial
        // shadings (and PatternType 2). Serialise inline (no streams) for the common
        // function types 2 (exponential) and 3 (stitching); bail safely on stream-only
        // function types 0/4 rather than emit a broken shading.
        // Reconstruct PostScript source from a parsed procedure (for type-4
        // calculator functions). Calc functions use a limited, faithful token set.
        function procToPS(list) {
            var out = [];
            for (var i = 0; i < list.length; i++) {
                var o = list[i];
                if (o == null) continue;
                if (typeof o === 'function' && o.psName) out.push(o.psName);
                else if (typeof o === 'number') out.push(String(o));
                else if (typeof o === 'boolean') out.push(o ? 'true' : 'false');
                else if (o.num !== undefined) out.push(String(o.num));
                else if (o.lit !== undefined) out.push('/' + o.lit);
                else if (o.exe !== undefined) out.push(o.exe);
                else if (o.proc) out.push('{ ' + procToPS(o.proc) + ' }');
            }
            return out.join(' ');
        }
        // Serialize a PS shading/function value to PDF. `add` creates indirect
        // stream objects (for function types 0 sampled and 4 calculator); types 2/3
        // and arrays/numbers/names serialize inline. Returns null if unsupported.
        function serPdfVal(v, add) {
            if (v === null || v === undefined) return null;
            if (typeof v === 'number') return num2(v);
            if (typeof v === 'boolean') return v ? 'true' : 'false';
            if (v.litname !== undefined) return '/' + v.litname;
            if (v.arr) { var parts = []; for (var i = 0; i < v.arr.length; i++) { var s = serPdfVal(v.arr[i], add); if (s === null) return null; parts.push(s); } return '[' + parts.join(' ') + ']'; }
            if (v.dict) {
                var ft = v.dict.get('FunctionType');
                if (ft === 0 || ft === 4) {
                    // stream-based function → indirect object
                    if (!add) return null;
                    var body = ''; var it0 = v.dict.entries(), e0, streamBytes = null;
                    while (!(e0 = it0.next()).done) {
                        var k0 = e0.value[0], val0 = e0.value[1];
                        if (k0 === 'DataSource' && val0 && val0.str !== undefined) { streamBytes = strBytes(val0.str); continue; }
                        if (k0 === 'Function' && val0 && val0.proc) { streamBytes = strBytes('{ ' + procToPS(val0.proc) + ' }'); continue; }
                        var sv0 = serPdfVal(val0, add); if (sv0 === null) return null;
                        body += '/' + k0 + ' ' + sv0 + ' ';
                    }
                    if (ft === 4 && streamBytes === null) return null;   // no calc proc found
                    if (ft === 0 && streamBytes === null) return null;   // no data
                    var num = add({ dict: body + '/Length ' + streamBytes.length, bytes: streamBytes });
                    return num + ' 0 R';
                }
                if (ft !== undefined && ft !== 2 && ft !== 3) return null;
                var out = '<< '; var it = v.dict.entries(), e;
                while (!(e = it.next()).done) { var k = e.value[0], vs = serPdfVal(e.value[1], add); if (vs === null) return null; out += '/' + k + ' ' + vs + ' '; }
                return out + '>>';
            }
            if (v.proc) { if (!add) return null; var sb = strBytes('{ ' + procToPS(v.proc) + ' }'); var pn = add({ dict: '/FunctionType 4 /Length ' + sb.length, bytes: sb }); return pn + ' 0 R'; }
            return null;
        }
        def('shfill', function () {
            var sh = pop();
            try {
                if (sh && sh.dict) {
                    var st = sh.dict.get('ShadingType');
                    if (st === 2 || st === 3) {
                        // Defer serialization to buildPdf so function types 0/4 can be
                        // emitted as indirect stream objects.
                        var nm = 'Sh' + (++shSeq);
                        curShadings.push({ name: nm, build: function (add) { return serPdfVal(sh, add); } });
                        beginPaint(); emit(fmtCtm(gs.ctm) + ' cm /' + nm + ' sh Q');
                    }
                }
            } catch (e) { /* unsupported shading — skip, don't break the page */ }
        });
        // makepattern — build a colored (PaintType 1) tiling pattern by running its
        // PaintProc with an identity CTM so the emitted content is in pattern (BBox)
        // space; the pattern /Matrix then places the tile. KeyPDF's PDF renderer
        // tiles it. setpattern selects it as the current fill.
        def('makepattern', function () {
            var mtx = pop(), pd = pop();
            try {
                if (pd && pd.dict && mtx && mtx.arr) {
                    var bbox = pd.dict.get('BBox'), proc = pd.dict.get('PaintProc');
                    var bb = bbox && bbox.arr ? bbox.arr.map(Number) : null;
                    if (bb && bb.length >= 4 && proc && proc.proc) {
                        var xs = Number(pd.dict.get('XStep')), ys = Number(pd.dict.get('YStep'));
                        if (!isFinite(xs) || !xs) xs = bb[2] - bb[0];
                        if (!isFinite(ys) || !ys) ys = bb[3] - bb[1];
                        var paintType = Number(pd.dict.get('PaintType')) || 1;
                        // capture the tile content in pattern space
                        var sC = content, sPath = pathOps, sPCTM = pathCTM, sCtm = gs.ctm,
                            sGN = gstack.length, sCol = { op: gs.color.op, v: gs.color.v.slice() }, sPat = gs.fillPattern;
                        content = []; pathOps = ''; pathCTM = null; gs.ctm = [1, 0, 0, 1, 0, 0]; gs.fillPattern = null;
                        // PostScript invokes PaintProc with the pattern dictionary on the
                        // operand stack (colored PaintProcs typically `pop` it). Push it,
                        // run, then hard-reset the stack depth so a proc that leaves or
                        // removes extra operands can't corrupt the caller's stack.
                        var opsBefore = ops.length; push(pd);
                        try { runProc(proc.proc); } catch (e) { }
                        flushStroke();
                        ops.length = opsBefore;
                        var tile = content.join('\n');
                        content = sC; pathOps = sPath; pathCTM = sPCTM; gs.ctm = sCtm; gstack.length = sGN; gs.color = sCol; gs.fillPattern = sPat;
                        push({ patternRec: { bbox: bb, xstep: xs, ystep: ys, matrix: mtx.arr.map(Number), paintType: paintType, content: tile } });
                        return;
                    }
                }
            } catch (e) { }
            push({ pattern: true });
        });
        def('setpattern', function () { var p = pop(); gs.fillPattern = (p && p.patternRec) ? p.patternRec : null; });
        // Userpath encode.
        def('upath', function () {
            var cache = pop(), a = [], commands = pathCommands(reprojectPath(pathOps, invm(gs.ctm) || [1, 0, 0, 1, 0, 0]));
            if (cache) a.push({ exe: 'ucache' });
            var xs = [], ys = []; commands.forEach(function (c) { for (var i = 0; i < c.p.length; i += 2) { xs.push(c.p[i]); ys.push(c.p[i + 1]); } });
            a.push(xs.length ? Math.min.apply(null, xs) : 0, ys.length ? Math.min.apply(null, ys) : 0, xs.length ? Math.max.apply(null, xs) : 0, ys.length ? Math.max.apply(null, ys) : 0, { exe: 'setbbox' });
            commands.forEach(function (c) { a.push.apply(a, c.p); a.push({ exe: { m: 'moveto', l: 'lineto', c: 'curveto', h: 'closepath' }[c.op] }); });
            push({ proc: a });
        });
        def('uappend', function () { runUserPath(); });
        def('ucache', function () { });
        def('ucachestatus', function () { push(MARK); push(0); push(0); push(0); push(0); });
        // Resources / user objects (minimal dict-backed).
        var resources = new Map(), userObjs = [];
        // Resource categories are themselves resources (PLRM 3.9.2) — procsets
        // copy /Generic to define their own categories.
        ['Generic', 'Font', 'CIDFont', 'CMap', 'Encoding', 'Form', 'Pattern', 'ProcSet', 'ColorSpace', 'Halftone', 'ColorRendering', 'Filter', 'ColorSpaceFamily', 'Emulator', 'IODevice', 'ColorRenderingType', 'FMapType', 'FontType', 'FormType', 'HalftoneType', 'ImageType', 'PatternType', 'FunctionType', 'ShadingType', 'CIDSystemInfo', 'Category']
          .forEach(function (c) { resources.set('Category\0' + c, { dict: new Map([['Category', { litname: c }]]) }); });
        def('defineresource', function () { var cat = keyName(pop()), inst = pop(), key = keyName(pop()); resources.set(cat + '\0' + key, inst); push(inst); });
        def('findresource', function () { var cat = keyName(pop()), key = keyName(pop()); var v = resources.get(cat + '\0' + key); if (v === undefined) { if (cat === 'Font') { push({ litname: key }); systemdict.get('findfont')(); return; } throw new PSError('undefinedresource: ' + cat + '/' + key); } push(v); });
        def('undefineresource', function () { var cat = keyName(pop()), key = keyName(pop()); resources.delete(cat + '\0' + key); });
        def('resourcestatus', function () { var cat = keyName(pop()), key = keyName(pop()); if (resources.has(cat + '\0' + key) || (cat === 'Font' && (definedFonts[key] || t1fonts[key] || t42fonts[key] || STD14[key]))) { push(0); push(0); push(true); } else push(false); });
        def('resourceforall', function () {
            var cat = keyName(pop()), scratch = pop(), proc = pop(), pattern = pop().str;
            var regex = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
            var keys = new Set(); resources.forEach(function (v, k) { if (k.startsWith(cat + '\0')) keys.add(k.slice(cat.length + 1)); });
            if (cat === 'Font') { Object.keys(STD14).concat(Object.keys(t1fonts), Object.keys(t42fonts), Object.keys(definedFonts)).forEach(function (k) { keys.add(k); }); }
            inLoop(function () { keys.forEach(function (key) { if (regex.test(key)) { putInterval(scratch, 0, { str: key }); push(interval(scratch, 0, key.length)); execute(proc); } }); });
        });
        def('findencoding', function () { var name = keyName(pop()), encoding = systemdict.get(name); if (!encoding || !encoding.arr) throw new PSError('undefinedresource'); push(encoding); });
        def('defineuserobject', function () { var v = pop(), idx = popNum(); userObjs[idx] = v; });
        def('execuserobject', function () { var idx = popNum(); var v = userObjs[idx]; if (v && v.proc) runProc(v.proc); else if (v !== undefined) push(v); });
        def('undefineuserobject', function () { var idx = popNum(); userObjs[idx] = undefined; });
        def('internaldict', function () { popNum(); push({ dict: new Map() }); });
        def('serialnumber', function () { push(0); });
        def('glyphshow', function () { var g = pop(); var nm = keyName(g); var ch = GLYPHNAMES[nm] || (nm.length === 1 ? nm : ''); if (ch) showText(ch); });

        // Compatibility placeholders. Several are overridden below. The remaining
        // device/VM/transfer placeholders do not establish language completeness.
        var DUMMY_FILE = { file: true };
        function stubN(names, n) { names.forEach(function (nm) { def(nm, function () { for (var i = 0; i < n; i++) pop(); }); }); }
        function stubPush(name, vals) { def(name, function () { for (var i = 0; i < vals.length; i++) push(vals[i]); }); }
        stubN(['setvmthreshold', 'vmreclaim', 'setcachelimit', 'purgedevicecache', 'uncachedevice', 'setshared', 'setpacking', 'setobjectformat', 'sethalftone', 'setblackgeneration', 'setundercolorremoval', 'setcolorrendering', 'settransfer', 'setdevparams', 'setsystemparams', 'setuserparams', 'setdistillerparams', 'setdevice', 'flushfile', 'closefile', 'resetfile', 'echo', 'run', 'runpdf', 'deletefile', 'print', 'undefinefont', 'copyscanlines', 'startjob'], 1);
        stubN(['setscreen'], 3);
        stubN(['setcolortransfer'], 4);
        stubN(['setcolorscreen'], 12);
        stubN(['renamefile', 'setfileposition', 'writestring', 'writehexstring', 'write', 'findlibfile'], 2);
        stubN(['writeobject', 'printobject'], 2);
        stubN(['execform'], 1);
        // varargs cleartomark-style
        def('pdfmark', function () { while (ops.length && pop() !== MARK) { } });
        def('setcacheparams', function () { while (ops.length && typeof ops[ops.length - 1] === 'number') pop(); if (ops.length && ops[ops.length - 1] === MARK) pop(); });
        def('setucacheparams', function () { while (ops.length && typeof ops[ops.length - 1] === 'number') pop(); if (ops.length && ops[ops.length - 1] === MARK) pop(); });
        // current* / query stubs → push sensible defaults
        stubPush('currentscreen', [60, 0, { proc: [] }]);
        stubPush('currentcolorscreen', [60, 0, { proc: [] }, 60, 0, { proc: [] }, 60, 0, { proc: [] }, 60, 0, { proc: [] }]);
        stubPush('currenttransfer', [{ proc: [] }]);
        stubPush('currentcolortransfer', [{ proc: [] }, { proc: [] }, { proc: [] }, { proc: [] }]);
        stubPush('currentblackgeneration', [{ proc: [] }]);
        stubPush('currentundercolorremoval', [{ proc: [] }]);
        var defaultHalftone = { dict: new Map([['HalftoneType', 1], ['Frequency', 60], ['Angle', 0], ['SpotFunction', { proc: [{ exe: 'pop' }] }]]) };
        def('currenthalftone', function () { push(gs.halftone || defaultHalftone); });
        def('sethalftone', function () { var h = pop(); if (!h || !h.dict) throw new PSError('typecheck'); gs.halftone = h; });
        def('setscreen', function () { var p = pop(), angle = popNum(), frequency = popNum(); gs.halftone = { dict: new Map([['HalftoneType', 1], ['Frequency', frequency], ['Angle', angle], ['SpotFunction', p]]) }; });
        def('currentscreen', function () { var h = (gs.halftone || defaultHalftone).dict; push(h.get('Frequency') || 60); push(h.get('Angle') || 0); push(h.get('SpotFunction') || { proc: [] }); });
        stubPush('currentcolorrendering', [{ dict: new Map() }]);
        stubPush('currentpacking', [false]);
        def('currentobjectformat', function () { push(objectFormat); });
        def('setobjectformat', function () { var n = popNum(); if (!Number.isInteger(n) || n < 0 || n > 4) throw new PSError('rangecheck'); objectFormat = n; });
        stubPush('currentdevice', [{ dict: new Map() }]);
        stubPush('currentdevparams', [{ dict: new Map() }]);
        stubPush('currentsystemparams', [{ dict: new Map() }]);
        // Standard Level 2 user parameters (PLRM C.3) — procsets read them with get.
        stubPush('currentuserparams', [{ dict: new Map([['MaxFontItem', 12500], ['MinFontCompress', 20], ['MaxUPathItem', 0], ['MaxFormItem', 100000], ['MaxPatternItem', 20000], ['MaxScreenItem', 48000], ['MaxOpStack', 500], ['MaxDictStack', 20], ['MaxExecStack', 250], ['MaxLocalVM', 100000000], ['VMReclaim', 0], ['VMThreshold', 40000], ['MaxPatternCache', 100000], ['MaxFormCache', 100000], ['MaxUPathCache', 300000], ['JobName', { str: '' }], ['AccurateScreens', false]]) }]);
        // currentdistillerparams is NOT defined: only Adobe Distiller has it, and
        // Adobe procsets probe it with `where` to detect Distiller, then read
        // Distiller-only keys (/CoreDistVersion) — a stub made them fail.
        stubPush('currentcacheparams', [MARK, 0, 0]);
        stubPush('cachestatus', [0, 0, 0, 0, 0, 0, 0]);
        stubPush('vmstatus', [0, 0, 0]);
        stubPush('currentfile', [DUMMY_FILE]);
        stubPush('serialnumber', [0]);
        // Access modifiers → identity (object stays on the stack, PS/PDF has no access flags to enforce).
        def('readonly', function () { });
        def('noaccess', function () { });
        def('executeonly', function () { });
        // Misc runtime/device no-ops that appear in real-world PS prologues.
        def('undef', function () { var k = pop(), d = pop(); if (d && d.dict && k) d.dict.delete(k.litname !== undefined ? k.litname : (k.str !== undefined ? k.str : k)); });
        stubN(['setpagedevice', 'getenv'], 1);
        stubPush('currentpagedevice', [{ dict: new Map() }]);
        stubPush('usertime', [0]);
        stubPush('realtime', [0]);
        def('flushpage', function () { });
        def('nulldevice', function () { });
        def('makeimagedevice', function () { pop(); push({ dict: new Map() }); });
        // cvrs: int radix string cvrs → string in the given radix.
        def('cvrs', function () { var dest = pop(), radix = popNum(), n = popNum(); if (!Number.isInteger(radix) || radix < 2 || radix > 36) throw new PSError('rangecheck'); var s = radix === 10 ? numToStr(n) : (n >>> 0).toString(radix).toUpperCase(); putInterval(dest, 0, { str: s }); push(interval(dest, 0, s.length)); });
        def('getsystemparam', function () { pop(); push(NULLOBJ); });
        def('getuserparam', function () { pop(); push(NULLOBJ); });
        def('findcolorrendering', function () { pop(); push({ litname: 'DefaultColorRendering' }); push(false); });
        def('setcolor', function () {
            if (ops.length && ops[ops.length - 1] && ops[ops.length - 1].patternRec) { gs.fillPattern = pop().patternRec; return; }
            var cs = spaceDefinition(gs.cspace), n = colorCount(cs);
            var vals = []; for (var i = 0; i < n; i++) vals.unshift(popNum()); gs.fillPattern = null;
            gs.color = convertColor(cs, vals); gs.cspace = { definition: cs, components: vals };
        });
        // Files are in-memory streams; no host filesystem access is performed.
        function asFile(o) { if (o && o.file) return o; if (o && o.str !== undefined) return inputFile(o.str); if (o && o.proc) return { file: true, proc: o.proc, data: '', pos: 0 }; throw new PSError('typecheck'); }
        function readByte(file) {
            tick(); materialize(file);
            if (file.closed) return -1;
            if (file.pos >= file.data.length && file.proc) { runProc(file.proc); var chunk = pop(); if (!chunk || chunk.str === undefined) throw new PSError('typecheck'); file.data = chunk.str; file.pos = 0; }
            return file.pos < file.data.length ? file.data.charCodeAt(file.pos++) & 255 : -1;
        }
        function readAll(file) { var out = [], b; while ((b = readByte(file)) >= 0) { if (out.length >= 67108864) throw new PSError('limitcheck: filter output'); out.push(b); } return new Uint8Array(out); }
        function undoPredictor(data, params) {
            var predictor = params.has('Predictor') ? params.get('Predictor') : 1;
            if (predictor === 1) return data;
            var colors = params.has('Colors') ? params.get('Colors') : 1, columns = params.has('Columns') ? params.get('Columns') : 1, bpc = params.has('BitsPerComponent') ? params.get('BitsPerComponent') : 8;
            if (!Number.isInteger(colors) || colors < 1 || !Number.isInteger(columns) || columns < 1 || [1, 2, 4, 8, 16].indexOf(bpc) < 0 || (predictor !== 2 && (!Number.isInteger(predictor) || predictor < 10 || predictor > 15))) throw new PSError('rangecheck: predictor parameters');
            var samples = colors * columns, rowBytes = Math.ceil(samples * bpc / 8), stride = rowBytes + (predictor === 2 ? 0 : 1);
            if (!Number.isSafeInteger(rowBytes) || rowBytes > 67108864) throw new PSError('limitcheck: predictor row');
            if (data.length % stride) throw new PSError('ioerror: truncated predictor row');
            var result = new Uint8Array(data.length / stride * rowBytes), bytesPerPixel = Math.ceil(colors * bpc / 8);
            for (var source = 0, target = 0; source < data.length; source += stride, target += rowBytes) {
                tick();
                if (predictor === 2) {
                    var previous = new Array(colors).fill(0), mask = Math.pow(2, bpc) - 1;
                    for (var sample = 0; sample < samples; sample++) {
                        tick();
                        var value = 0, bit = sample * bpc;
                        for (var k = 0; k < bpc; k++) value = value * 2 + ((data[source + ((bit + k) >> 3)] >> (7 - ((bit + k) & 7))) & 1);
                        value = (value + previous[sample % colors]) & mask; previous[sample % colors] = value;
                        for (var k = 0; k < bpc; k++) result[target + ((bit + k) >> 3)] |= ((value >> (bpc - k - 1)) & 1) << (7 - ((bit + k) & 7));
                    }
                } else {
                    var filter = data[source]; if (filter > 4) throw new PSError('ioerror: PNG predictor');
                    for (var x = 0; x < rowBytes; x++) {
                        tick();
                        var left = x >= bytesPerPixel ? result[target + x - bytesPerPixel] : 0, up = target ? result[target + x - rowBytes] : 0, corner = target && x >= bytesPerPixel ? result[target + x - rowBytes - bytesPerPixel] : 0;
                        var add = 0;
                        if (filter === 1) add = left;
                        else if (filter === 2) add = up;
                        else if (filter === 3) add = Math.floor((left + up) / 2);
                        else if (filter === 4) { var p = left + up - corner, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner); add = a <= b && a <= c ? left : b <= c ? up : corner; }
                        result[target + x] = (data[source + x + 1] + add) & 255;
                    }
                }
            }
            return result;
        }
        function materialize(file) {
            if (!file || !file.file) throw new PSError('typecheck');
            if (!file.filter || file.data !== undefined) return file;
            var src = file.source, name = file.filter, out = [], b, text = '';
            if (name === 'ASCIIHexDecode') { while ((b = readByte(src)) >= 0 && b !== 62) text += String.fromCharCode(b); out = decodeHex(text); }
            else if (name === 'ASCII85Decode') { while ((b = readByte(src)) >= 0) { if (b === 126) { if (readByte(src) !== 62) throw new PSError('ioerror'); break; } text += String.fromCharCode(b); } out = decodeA85(text); }
            else if (name === 'RunLengthDecode') { while ((b = readByte(src)) >= 0 && b !== 128) { if (b < 128) { for (var i = 0; i <= b; i++) { var v = readByte(src); if (v < 0) throw new PSError('ioerror'); out.push(v); } } else { var v = readByte(src); if (v < 0) throw new PSError('ioerror'); for (var i = 0; i < 257 - b; i++) out.push(v); } if (out.length > 67108864) throw new PSError('limitcheck'); } }
            else if (name === 'SubFileDecode') {
                var count = file.params.get('EODCount') || 0, marker = file.params.get('EODString'), end = marker && marker.str || '';
                if (!end) { while (count-- > 0 && (b = readByte(src)) >= 0) out.push(b); }
                else { var matches = 0; while ((b = readByte(src)) >= 0) { text += String.fromCharCode(b); if (text.endsWith(end) && matches++ >= count) { text = text.slice(0, -end.length); break; } if (text.length > 67108864) throw new PSError('limitcheck'); } out = strBytes(text); }
            } else if (name === 'FlateDecode') {
                var compressed = readAll(src), ff = global && global.fflate;
                if (ff && ff.unzlibSync) out = ff.unzlibSync(compressed);
                else if (typeof require === 'function') out = require('node:zlib').inflateSync(compressed, { maxOutputLength: 67108864 });
                else throw new PSError('undefined: Flate decoder unavailable');
            } else if (name === 'LZWDecode') {
                var width = 9, next = 258, previous = null, table = [], acc = 0, bits = 0, early = file.params.has('EarlyChange') ? file.params.get('EarlyChange') : 1;
                function resetTable() { table = []; for (var i = 0; i < 256; i++) table[i] = [i]; width = 9; next = 258; previous = null; }
                resetTable();
                while (true) {
                    while (bits < width) { b = readByte(src); if (b < 0) throw new PSError('ioerror: truncated LZW'); acc = (acc << 8) | b; bits += 8; }
                    bits -= width; var code = (acc >>> bits) & ((1 << width) - 1); acc &= (1 << bits) - 1;
                    if (code === 257) break; if (code === 256) { resetTable(); continue; }
                    var entry = table[code] || (code === next && previous ? previous.concat(previous[0]) : null); if (!entry) throw new PSError('ioerror: invalid LZW');
                    for (var i = 0; i < entry.length; i++) out.push(entry[i]);
                    if (previous && next < 4096) { table[next++] = previous.concat(entry[0]); if (width < 12 && next + early === 1 << width) width++; }
                    previous = entry; if (out.length > 67108864) throw new PSError('limitcheck');
                }
            } else throw new PSError('unsupported filter: ' + name);
            if (out.length > 67108864) throw new PSError('limitcheck: filter output');
            if (name === 'FlateDecode' || name === 'LZWDecode') out = undoPredictor(out, file.params);
            file.data = latin1(new Uint8Array(out)); file.pos = 0; return file;
        }
        def('currentfile', function () { push(sourceFile || DUMMY_FILE); });
        def('file', function () { var mode = pop(), name = pop(); if (name.str === '%stdin' && mode.str === 'r') push(sourceFile); else throw new PSError('undefinedfilename'); });
        def('filter', function () {
            var name = keyName(pop()), params = new Map();
            if (ops.length && ops[ops.length - 1].dict) params = pop().dict;
            else if (name === 'SubFileDecode') { var marker = pop(), count = popNum(); params.set('EODString', marker); params.set('EODCount', count); }
            var source = asFile(pop()); push({ file: true, filter: name, source: source, params: params, pos: 0 });
        });
        def('status', function () { var f = pop(); push(!!(f && f.file && !f.closed)); });
        def('bytesavailable', function () { var f = materialize(pop()); push(f.data.length - f.pos); });
        def('flush', function () { });
        def('fileposition', function () { push(pop().pos); });
        def('setfileposition', function () { var pos = popNum(), f = materialize(pop()); checkRange(pos, 0, f.data.length); f.pos = pos; });
        def('closefile', function () { pop().closed = true; });
        def('read', function () { var b = readByte(pop()); if (b >= 0) push(b); push(b >= 0); });
        function readInto(kind) {
            var dest = pop(), f = pop(), text = '', done = false, b;
            while (text.length < dest.str.length) {
                b = readByte(f); if (b < 0) break;
                if (kind === 'line' && (b === 10 || b === 13)) { if (b === 13 && materialize(f).data.charCodeAt(f.pos) === 10) f.pos++; done = true; break; }
                if (kind === 'hex') {
                    var a = String.fromCharCode(b); if (/\s/.test(a)) continue; if (!/[0-9a-f]/i.test(a)) throw new PSError('ioerror');
                    do { b = readByte(f); } while (b >= 0 && /\s/.test(String.fromCharCode(b)));
                    var second = b < 0 ? '0' : String.fromCharCode(b); if (!/[0-9a-f]/i.test(second)) throw new PSError('ioerror'); text += String.fromCharCode(parseInt(a + second, 16));
                } else text += String.fromCharCode(b);
            }
            if (kind === 'line' && !done && text.length === dest.str.length) { b = readByte(f); if (b === 10 || b === 13) { if (b === 13 && f.data.charCodeAt(f.pos) === 10) f.pos++; done = true; } else if (b >= 0) throw new PSError('rangecheck'); }
            putInterval(dest, 0, { str: text }); push(interval(dest, 0, text.length)); push(kind === 'line' ? done : text.length === dest.str.length);
        }
        def('readstring', function () { readInto('bytes'); });
        def('readhexstring', function () { readInto('hex'); });
        def('readline', function () { readInto('line'); });
        def('filenameforall', function () { pop(); pop(); pop(); });
        def('devforall', function () { pop(); pop(); });
        def('devstatus', function () { pop(); push(false); });
        def('eexec', function () { pop(); });
        def('execform', function () {
            var form = pop(), d = form && form.dict;
            if (!d || d.get('FormType') !== 1) throw new PSError('typecheck');
            var matrix = d.get('Matrix'), box = d.get('BBox'), paint = d.get('PaintProc');
            if (!matrix || !matrix.arr || matrix.arr.length !== 6 || !box || !box.arr || box.arr.length !== 4 || !paint || !paint.proc) throw new PSError('typecheck');
            emit('q'); saveGS();
            try {
                gs.ctm = mulm(matrix.arr, gs.ctm); ctmChanged(); resetPath();
                var b = box.arr; moveto(b[0], b[1]); lineto(b[2], b[1]); lineto(b[2], b[3]); lineto(b[0], b[3]); pathOps += 'h\n'; pathUser += 'h\n'; doClip('W');
                push(form); runProc(paint.proc);
            } finally { emit('Q'); restoreGS(); }
        });
        // Real setpagedevice: capture /PageSize so each page gets its true size.
        def('setpagedevice', function () {
            var d = pop();
            if (!d || !d.dict) throw new PSError('typecheck');
            var ps = d.dict.get('PageSize'); if (ps) { if (!ps.arr || ps.arr.length !== 2 || ps.arr.some(function (n) { return typeof n !== 'number' || n <= 0; })) throw new PSError('rangecheck'); curBox = [0, 0, ps.arr[0], ps.arr[1]]; }
            d.dict.forEach(function (v, k) { pageDevice.set(k, v); });
        });
        def('currentpagedevice', function () { push({ dict: new Map(pageDevice) }); });

        return {
            // Per-token isolation: one failing operator (bad operand count, an
            // unsupported feature) skips just that token, not the whole document.
            run: function (source) { sourceFile = inputFile(source); var item; while ((item = scanObject(sourceFile)) !== null) { try { execObj(item); } catch (e) { if (e === QUIT) break; report(e === STOP ? 'unhandled stop' : e === LOOP_EXIT ? 'invalidexit' : e.message || String(e), e.operator || item.exe); if (e.fatal || options.strict) throw e; if (e === STOP) break; } } },
            getContent: function () { return content.join('\n'); },
            // All pages: the finished ones plus any trailing marks not closed by a
            // showpage (many EPS/1-page files never call it).
            getPages: function () { var out = pages.slice(); if (content.length || curImages.length || curShadings.length || curPatterns.length) out.push({ content: content.join('\n'), box: curBox, images: curImages, shadings: curShadings, patterns: curPatterns }); return out; },
            getFonts: function () { return usedFontOrder.map(function (b) { return fonts[b]; }); },
            getType1Fonts: function () { var out = []; for (var k in t1res) if (t1res[k].order.length) out.push(t1res[k]); return out; },
            getType42Fonts: function () { var out = []; for (var k in t42res) if (Object.keys(t42res[k].usedGids).length) out.push(t42res[k]); return out; }
        };
    }

    // ---------- build PDF ----------
    function glyphToUni(name) {
        if (!name || name === '.notdef') return 0;
        var m = /^uni([0-9A-Fa-f]{4,6})/.exec(name); if (m) return parseInt(m[1], 16);
        m = /^u([0-9A-Fa-f]{4,6})$/.exec(name); if (m) return parseInt(m[1], 16);
        try { if (typeof window !== 'undefined' && typeof window.glyphNameToUnicode === 'function') { var u = window.glyphNameToUnicode(name); if (u) return typeof u === 'string' ? u.charCodeAt(0) : u; } } catch (e) {}
        if (name.length === 1) return name.charCodeAt(0);
        var common = { space: 32, exclam: 33, quotedbl: 34, numbersign: 35, dollar: 36, percent: 37, ampersand: 38, quoteright: 8217, parenleft: 40, parenright: 41, asterisk: 42, plus: 43, comma: 44, hyphen: 45, period: 46, slash: 47, zero: 48, one: 49, two: 50, three: 51, four: 52, five: 53, six: 54, seven: 55, eight: 56, nine: 57, colon: 58, semicolon: 59, less: 60, equal: 61, greater: 62, question: 63, at: 64, bracketleft: 91, backslash: 92, bracketright: 93, asciicircum: 94, underscore: 95, quoteleft: 8216, braceleft: 123, bar: 124, braceright: 125, asciitilde: 126, quotesingle: 39, grave: 96, AE: 198, ae: 230, OE: 338, oe: 339, Oslash: 216, oslash: 248, Lslash: 321, lslash: 322, germandbls: 223, dotlessi: 305, fi: 64257, fl: 64258, endash: 8211, emdash: 8212, bullet: 8226, ellipsis: 8230, quotedblleft: 8220, quotedblright: 8221, guillemotleft: 171, guillemotright: 187, sterling: 163, yen: 165, cent: 162, currency: 164, copyright: 169, registered: 174, degree: 176, plusminus: 177, multiply: 215, divide: 247, Euro: 8364 };
        if (common[name] !== undefined) return common[name];
        var accent = /^([A-Za-z])(acute|grave|circumflex|tilde|dieresis|ring|cedilla|caron|breve|macron|ogonek|dotaccent|hungarumlaut)$/.exec(name);
        if (accent) { var combining = { acute: 769, grave: 768, circumflex: 770, tilde: 771, dieresis: 776, ring: 778, cedilla: 807, caron: 780, breve: 774, macron: 772, ogonek: 808, dotaccent: 775, hungarumlaut: 779 }; return (accent[1] + String.fromCharCode(combining[accent[2]])).normalize('NFC').codePointAt(0); }
        return 0;
    }
    function encodedUnicode(encoding, code) { var name = encoding && encoding[code]; return name ? glyphToUni(name) || code : code; }
    function buildToUnicode(rec) {
        var lines = '';
        for (var i = 0; i < rec.order.length; i++) { var code = rec.order[i]; var uni = glyphToUni(rec.usedCodes[code]) || 0x20; lines += '<' + ('0' + code.toString(16)).slice(-2) + '> <' + ('000' + uni.toString(16)).slice(-4) + '>\n'; }
        return '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n' + rec.order.length + ' beginbfchar\n' + lines + 'endbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';
    }
    function bytesOf(s) { var a = []; for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i) & 0xff); return a; }
    function buildPdf(pageList, fontList, box, type1List, type42List) {
        type42List = type42List || [];
        type1List = type1List || [];
        // Back-compat: a bare content string = a single page.
        if (typeof pageList === 'string') pageList = [{ content: pageList, box: box }];
        var objs = [];
        function add(o) { objs.push(o); return objs.length; } // 1-based object number
        var catalog = add({ body: '' }), pages = add({ body: '' });
        // One Page object + its own content stream per page; fonts are shared.
        var pageObjNums = [], pageContentNums = [];
        pageList.forEach(function (pg) {
            var cbytes = strToBytes(pg.content || '');
            var pn = add({ body: '' }); pageObjNums.push(pn);
            var cn = add({ dict: '/Length ' + cbytes.length, bytes: cbytes }); pageContentNums.push(cn);
        });
        var resEntries = [];
        fontList.forEach(function (f) {
            // Emit an explicit /Widths from the SAME metrics used to advance the text,
            // so the renderer spaces glyphs exactly as we advanced them (a bare base
            // font uses the substitute's own hmtx, which is wider → titles overlapped).
            var wdict = '';
            try {
                var tt = ttfFontBytes(f.base), upm = tt && (tt.unitsPerEm || 1000);
                if (tt && tt.advance && tt.charToGid) {
                    var ws = [];
                    for (var c = 0; c <= 255; c++) { var gid = tt.charToGid(encodedUnicode(f.encoding, c)) || 0; ws.push(Math.round(tt.advance(gid) * 1000 / upm)); }
                    wdict = ' /FirstChar 0 /LastChar 255 /Widths [' + ws.join(' ') + ']';
                }
            } catch (_) {}
            var differences = f.encoding ? Object.keys(f.encoding).map(function (code) { return code + ' /' + f.encoding[code]; }).join(' ') : '';
            var encoding = differences ? '<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [' + differences + '] >>' : '/WinAnsiEncoding';
            var faux = __fauxFonts[f.base], fdesc = '';
            if (faux) {
                // non-embedded real font (as in the source PDF): a descriptor is
                // required, and lets viewers pick a matching substitute
                var flags = 32 | (faux.serif ? 2 : 0) | (Math.abs(faux.italicAngle) > 0.5 ? 64 : 0);
                var fdn = add({ body: '<< /Type /FontDescriptor /FontName /' + f.base + ' /Flags ' + flags + ' /FontBBox [' + faux.bbox.join(' ') + '] /ItalicAngle ' + faux.italicAngle +
                    ' /Ascent ' + faux.ascent + ' /Descent ' + faux.descent + ' /CapHeight ' + faux.capHeight + ' /XHeight ' + faux.xHeight + ' /StemV ' + faux.stemV + ' >>' });
                fdesc = ' /FontDescriptor ' + fdn + ' 0 R';
            }
            var n = add({ body: '<< /Type /Font /Subtype /Type1 /BaseFont /' + f.base + ' /Encoding ' + encoding + wdict + fdesc + ' >>' });
            resEntries.push('/' + f.res + ' ' + n + ' 0 R');
        });
        type1List.forEach(function (rec) {
            var font = rec.font, prog = font.program;
            var order = rec.order.slice().sort(function (a, b) { return a - b; });
            var first = order[0], last = order[order.length - 1];
            var widths = []; for (var c = first; c <= last; c++) { var gn = rec.usedCodes[c]; widths.push(gn ? Math.round(font.widthCache[gn] != null ? font.widthCache[gn] : 0) : 0); }
            var diffs = ''; for (var i2 = 0; i2 < order.length; i2++) diffs += order[i2] + ' /' + rec.usedCodes[order[i2]] + ' ';
            var ffBytes = [].concat(bytesOf(prog.clear), Array.prototype.slice.call(prog.bin), bytesOf(prog.trail));
            var ffNum = add({ dict: '/Length ' + ffBytes.length + ' /Length1 ' + byteLen(prog.clear) + ' /Length2 ' + prog.bin.length + ' /Length3 ' + byteLen(prog.trail), bytes: ffBytes });
            var fdNum = add({ body: '<< /Type /FontDescriptor /FontName /' + rec.name + ' /Flags 4 /FontBBox [-200 -300 1200 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile ' + ffNum + ' 0 R >>' });
            var encNum = add({ body: '<< /Type /Encoding /Differences [ ' + diffs + '] >>' });
            var tuBytes = strToBytes(buildToUnicode(rec));
            var tuNum = add({ dict: '/Length ' + tuBytes.length, bytes: tuBytes });
            var fontNum = add({ body: '<< /Type /Font /Subtype /Type1 /BaseFont /' + rec.name + ' /FirstChar ' + first + ' /LastChar ' + last + ' /Widths [' + widths.join(' ') + '] /FontDescriptor ' + fdNum + ' 0 R /Encoding ' + encNum + ' 0 R /ToUnicode ' + tuNum + ' 0 R >>' });
            resEntries.push('/' + rec.res + ' ' + fontNum + ' 0 R');
        });
        // Type 42 (embedded TrueType) → Type0 / CIDFontType2 with the sfnt as
        // FontFile2 and Identity CID=GID. Content emits 2-byte GIDs (see showType42).
        type42List.forEach(function (rec) {
            var sfnt = rec.sfnt, ttf = rec.ttf;
            var upm = (ttf && ttf.unitsPerEm) || 1000;
            var gids = Object.keys(rec.usedGids).map(Number).sort(function (a, b) { return a - b; });
            // W array: [gid [w]] runs — keep it simple, one entry per used gid
            var wParts = gids.map(function (g) { return g + ' [' + (rec.usedGids[g] || Math.round(upm / 2)) + ']'; });
            var maxGid = gids.length ? gids[gids.length - 1] : 0;
            var ffBytes = Array.prototype.slice.call(sfnt);
            var ffNum = add({ dict: '/Length ' + ffBytes.length + ' /Length1 ' + ffBytes.length, bytes: ffBytes });
            var bbox = (ttf && ttf.bbox) ? ttf.bbox : [0, -200, 1000, 900];
            var fdNum = add({ body: '<< /Type /FontDescriptor /FontName /' + rec.name + ' /Flags 4 /FontBBox [' + bbox.join(' ') + '] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 ' + ffNum + ' 0 R >>' });
            var cidNum = add({ body: '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /' + rec.name + ' /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ' + fdNum + ' 0 R /CIDToGIDMap /Identity /DW ' + Math.round(1000 * (ttf && ttf.advance ? ttf.advance(0) : upm / 2) / upm) + ' /W [' + wParts.join(' ') + '] >>' });
            var fontNum = add({ body: '<< /Type /Font /Subtype /Type0 /BaseFont /' + rec.name + ' /Encoding /Identity-H /DescendantFonts [' + cidNum + ' 0 R] >>' });
            resEntries.push('/' + rec.res + ' ' + fontNum + ' 0 R');
        });
        var fontRes = '/Font << ' + resEntries.join(' ') + ' >>';
        // Per-page image XObjects: emit each page's captured images as PDF image
        // streams (data repackaged with PDF filters) and add them to that page's
        // /XObject resource, so the `/ImN Do` placements in the content resolve.
        var pageResStrs = pageObjNums.map(function () { return '<< ' + fontRes + ' >>'; });
        pageList.forEach(function (pg, idx) {
            var extra = '';
            if (pg.images && pg.images.length) {
                var xobjEntries = [];
                pg.images.forEach(function (im) {
                    var blk = im.blk;
                    var d = '/Type /XObject /Subtype /Image /Width ' + blk.w + ' /Height ' + blk.h + ' /BitsPerComponent ' + blk.bpc;
                    if (blk.isMask) d += ' /ImageMask true'; else d += ' /ColorSpace /' + (blk.cs || 'DeviceRGB');
                    if (blk.decode) d += ' /Decode [' + blk.decode + ']'; else if (blk.isMask) d += ' /Decode [0 1]';
                    if (blk.filter) d += ' /Filter ' + blk.filter;
                    if (blk.ccittParms) d += ' /DecodeParms ' + blk.ccittParms;
                    var dbytes = blk.bytes;
                    var xn = add({ dict: d + ' /Length ' + dbytes.length, bytes: dbytes });
                    xobjEntries.push('/' + im.name + ' ' + xn + ' 0 R');
                });
                extra += ' /XObject << ' + xobjEntries.join(' ') + ' >>';
            }
            if (pg.shadings && pg.shadings.length) {
                var shEntries = [];
                pg.shadings.forEach(function (s) { var body = s.body || (s.build ? s.build(add) : null); if (body) shEntries.push('/' + s.name + ' ' + body); });
                if (shEntries.length) extra += ' /Shading << ' + shEntries.join(' ') + ' >>';
            }
            if (pg.patterns && pg.patterns.length) {
                var patEntries = [];
                pg.patterns.forEach(function (p) {
                    var rec = p.rec;
                    var pfmt = function (v) { return String(Math.round((Number(v) || 0) * 1000) / 1000); };
                    var pd = '/Type /Pattern /PatternType 1 /PaintType ' + (rec.paintType || 1) + ' /TilingType 1'
                        + ' /BBox [' + rec.bbox.map(pfmt).join(' ') + '] /XStep ' + pfmt(rec.xstep) + ' /YStep ' + pfmt(rec.ystep)
                        + ' /Matrix [' + rec.matrix.map(pfmt).join(' ') + '] /Resources << >>';
                    var cb = strToBytes(rec.content || '');
                    var pnum = add({ dict: pd + ' /Length ' + cb.length, bytes: cb });
                    patEntries.push('/' + p.name + ' ' + pnum + ' 0 R');
                });
                extra += ' /Pattern << ' + patEntries.join(' ') + ' >>';
            }
            if (extra) pageResStrs[idx] = '<< ' + fontRes + extra + ' >>';
        });
        objs[catalog - 1].body = '<< /Type /Catalog /Pages ' + pages + ' 0 R >>';
        objs[pages - 1].body = '<< /Type /Pages /Kids [' + pageObjNums.map(function (n) { return n + ' 0 R'; }).join(' ') + '] /Count ' + pageObjNums.length + ' >>';
        pageObjNums.forEach(function (pn, idx) {
            var pbox = (pageList[idx].box && pageList[idx].box.length >= 4) ? pageList[idx].box : box;
            objs[pn - 1].body = '<< /Type /Page /Parent ' + pages + ' 0 R /MediaBox [' + pbox.join(' ') + '] /Contents ' + pageContentNums[idx] + ' 0 R /Resources ' + pageResStrs[idx] + ' >>';
        });
        var bytes = []; pushStr(bytes, '%PDF-1.7\n');
        var offs = [];
        for (var i = 0; i < objs.length; i++) {
            offs.push(bytes.length);
            var o = objs[i];
            if (o.bytes) { pushStr(bytes, (i + 1) + ' 0 obj\n<< ' + (o.dict || '') + ' >>\nstream\n'); for (var b = 0; b < o.bytes.length; b++) bytes.push(o.bytes[b] & 0xff); pushStr(bytes, '\nendstream\nendobj\n'); }
            else pushStr(bytes, (i + 1) + ' 0 obj\n' + o.body + '\nendobj\n');
        }
        var xref = bytes.length;
        pushStr(bytes, 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n');
        for (var q = 0; q < offs.length; q++) pushStr(bytes, ('0000000000' + offs[q]).slice(-10) + ' 00000 n \n');
        pushStr(bytes, 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root ' + catalog + ' 0 R >>\nstartxref\n' + xref + '\n%%EOF');
        return new Uint8Array(bytes);
    }
    function pushStr(arr, s) { for (var i = 0; i < s.length; i++) arr.push(s.charCodeAt(i) & 0xff); }
    function byteLen(s) { return s.length; }
    function strToBytes(s) { var a = new Uint8Array(s.length); for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff; return a; }

    // ---------- TrueType glyph outlines (for charpath) ----------
    // Minimal glyf/loca/cmap(4)/head reader → flattened contours in EM units,
    // used so `charpath`+`strokepath`+`clip` can build the real stroke band.
    var __ttfCache = {};
    function ttfFontBytes(base) {
        if (__fauxFonts[base]) return fauxTtf(__fauxFonts[base]);
        if (Object.prototype.hasOwnProperty.call(__ttfCache, base)) return __ttfCache[base];
        var bytes = null;
        var file = ({
            'Helvetica': 'LiberationSans-Regular', 'Helvetica-Bold': 'LiberationSans-Bold',
            'Helvetica-Oblique': 'LiberationSans-Italic', 'Helvetica-BoldOblique': 'LiberationSans-BoldItalic',
            'Times-Roman': 'LiberationSerif-Regular', 'Times-Bold': 'LiberationSerif-Bold',
            'Times-Italic': 'LiberationSerif-Italic', 'Times-BoldItalic': 'LiberationSerif-BoldItalic',
            'Courier': 'LiberationMono-Regular', 'Courier-Bold': 'LiberationMono-Bold'
        })[base] || 'LiberationSans-Regular';
        try {
            if (typeof window !== 'undefined' && window.__psFontBytes && window.__psFontBytes[base]) bytes = window.__psFontBytes[base];
        } catch (_) {}
        if (!bytes && typeof require === 'function' && typeof process !== 'undefined') {
            try {
                var fs = require('fs'), path = require('path');
                var roots = [path.join(__dirname, '../../../basettffonts/LiberationSans'), path.join(process.cwd(), 'basettffonts/LiberationSans')];
                for (var r = 0; r < roots.length && !bytes; r++) {
                    try { bytes = new Uint8Array(fs.readFileSync(path.join(roots[r], file + '.ttf'))); } catch (_) {}
                }
            } catch (_) {}
        }
        var parsed = bytes ? parseTTF(bytes) : null;
        __ttfCache[base] = parsed;
        return parsed;
    }
    function parseTTF(b) {
        try {
            var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
            var numTables = dv.getUint16(4), tables = {};
            for (var i = 0; i < numTables; i++) { var o = 12 + i * 16; var tag = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); tables[tag] = dv.getUint32(o + 8); }
            var head = tables.head, upm = dv.getUint16(head + 18), locFmt = dv.getInt16(head + 50);
            var loca = tables.loca, glyf = tables.glyf, cmap = tables.cmap;
            // cmap: find a Unicode format-4 subtable
            var nSub = dv.getUint16(cmap + 2), sub4 = 0;
            for (var s = 0; s < nSub; s++) { var so = cmap + 4 + s * 8; var off = dv.getUint32(so + 4); if (dv.getUint16(cmap + off) === 4) { sub4 = cmap + off; } }
            function charToGid(cp) {
                if (!sub4) return 0;
                var segX2 = dv.getUint16(sub4 + 6), segC = segX2 / 2;
                var endO = sub4 + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
                for (var k = 0; k < segC; k++) {
                    var end = dv.getUint16(endO + k * 2);
                    if (cp <= end) {
                        var start = dv.getUint16(startO + k * 2);
                        if (cp < start) return 0;
                        var delta = dv.getUint16(deltaO + k * 2), rng = dv.getUint16(rangeO + k * 2);
                        if (rng === 0) return (cp + delta) & 0xffff;
                        var gi = dv.getUint16(rangeO + k * 2 + rng + (cp - start) * 2);
                        return gi === 0 ? 0 : (gi + delta) & 0xffff;
                    }
                }
                return 0;
            }
            function glyphRange(gid) { return locFmt ? [dv.getUint32(loca + gid * 4), dv.getUint32(loca + gid * 4 + 4)] : [dv.getUint16(loca + gid * 2) * 2, dv.getUint16(loca + gid * 2 + 2) * 2]; }
            function glyphContours(gid, depth) {
                depth = depth || 0; if (depth > 5) return [];
                var rg = glyphRange(gid); if (rg[1] <= rg[0]) return [];
                var g = glyf + rg[0], nc = dv.getInt16(g);
                if (nc < 0) { // composite
                    var out = [], p = g + 10, more = true;
                    while (more) {
                        var flags = dv.getUint16(p), cgid = dv.getUint16(p + 2); p += 4;
                        var a1, a2;
                        if (flags & 1) { a1 = dv.getInt16(p); a2 = dv.getInt16(p + 2); p += 4; } else { a1 = (dv.getInt8(p) << 24) >> 24; a2 = (dv.getInt8(p + 1) << 24) >> 24; p += 2; }
                        var e = (flags & 2) ? a1 : 0, f = (flags & 2) ? a2 : 0;
                        if (flags & 8) p += 2; else if (flags & 0x40) p += 4; else if (flags & 0x80) p += 8;
                        var cs = glyphContours(cgid, depth + 1);
                        for (var ci = 0; ci < cs.length; ci++) out.push(cs[ci].map(function (pt) { return { x: pt.x + e, y: pt.y + f, on: pt.on }; }));
                        more = !!(flags & 0x20);
                    }
                    return out;
                }
                var endPts = [], o2 = g + 10;
                for (var c = 0; c < nc; c++) { endPts.push(dv.getUint16(o2)); o2 += 2; }
                var nPts = nc ? endPts[nc - 1] + 1 : 0;
                var il = dv.getUint16(o2); o2 += 2 + il;
                var flags = new Uint8Array(nPts);
                for (var fi = 0; fi < nPts;) { var fl = b[o2++]; flags[fi++] = fl; if (fl & 8) { var rep = b[o2++]; while (rep-- > 0) flags[fi++] = fl; } }
                var xs = new Int16Array(nPts), ys = new Int16Array(nPts), x = 0, y = 0;
                for (var xi = 0; xi < nPts; xi++) { var fx = flags[xi]; if (fx & 2) { var dx = b[o2++]; x += (fx & 16) ? dx : -dx; } else if (!(fx & 16)) { x += dv.getInt16(o2); o2 += 2; } xs[xi] = x; }
                for (var yi = 0; yi < nPts; yi++) { var fy = flags[yi]; if (fy & 4) { var dy = b[o2++]; y += (fy & 32) ? dy : -dy; } else if (!(fy & 32)) { y += dv.getInt16(o2); o2 += 2; } ys[yi] = y; }
                var contours = [], start = 0;
                for (var cc = 0; cc < nc; cc++) { var pts = []; for (var pi = start; pi <= endPts[cc]; pi++) pts.push({ x: xs[pi], y: ys[pi], on: !!(flags[pi] & 1) }); contours.push(pts); start = endPts[cc] + 1; }
                return contours;
            }
            // Flatten a glyph's quadratic contours into polylines (EM units).
            function glyphPolys(gid) {
                var cs = glyphContours(gid), out = [];
                for (var i = 0; i < cs.length; i++) {
                    var pts = cs[i]; if (!pts.length) continue;
                    // ensure starts on-curve
                    if (!pts[0].on) { if (pts[pts.length - 1].on) pts = pts.slice(pts.length - 1).concat(pts.slice(0, pts.length - 1)); else pts = [{ x: (pts[0].x + pts[pts.length - 1].x) / 2, y: (pts[0].y + pts[pts.length - 1].y) / 2, on: true }].concat(pts); }
                    var poly = [{ x: pts[0].x, y: pts[0].y }], n = pts.length;
                    for (var j = 1; j <= n; j++) {
                        var cur = pts[j % n], prev = poly[poly.length - 1];
                        if (cur.on) { poly.push({ x: cur.x, y: cur.y }); }
                        else {
                            var next = pts[(j + 1) % n];
                            var endp = next.on ? next : { x: (cur.x + next.x) / 2, y: (cur.y + next.y) / 2 };
                            for (var t = 1; t <= 8; t++) { var u = t / 8, iu = 1 - u; poly.push({ x: iu * iu * prev.x + 2 * iu * u * cur.x + u * u * endp.x, y: iu * iu * prev.y + 2 * iu * u * cur.y + u * u * endp.y }); }
                            if (next.on) j++;
                        }
                    }
                    out.push(poly);
                }
                return out;
            }
            function advance(gid) { try { var hhea = tables.hhea, nHM = dv.getUint16(hhea + 34), hmtx = tables.hmtx; return dv.getUint16(hmtx + (gid < nHM ? gid * 4 : (nHM - 1) * 4)); } catch (_) { return upm * 0.5; } }
            return { unitsPerEm: upm, charToGid: charToGid, glyphPolys: glyphPolys, advance: advance };
        } catch (_) { return null; }
    }

    function findBoundingBox(src) {
        var m = /%%HiResBoundingBox:\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/.exec(src) || /%%BoundingBox:\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/.exec(src);
        if (m) { var b = [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), parseFloat(m[4])]; if (b[2] > b[0] && b[3] > b[1]) return b; }
        return null;
    }

    // --- Ghostscript ps2write / DSC_OPDFREAD wrapper unwrap --------------------
    // Files "printed to PostScript" by Ghostscript's ps2write device are really a
    // PDF pasted inside a PostScript program (an 8000-line DSC_OPDFREAD prolog that
    // reimplements a PDF reader in PostScript + literal `N 0 obj … endobj` objects
    // and PDF content streams w/ inline images). Interpreting that as drawing PS is
    // hopeless (and hangs on multi-MB inline-image tokens). Instead we detect the
    // wrapper and extract the embedded PDF objects verbatim, synthesizing the
    // runtime-generated Catalog + Pages tree, and hand back a real PDF.
    function toBytes(input) {
        if (input instanceof Uint8Array) return input;
        if (typeof input === 'string') { var b = new Uint8Array(input.length); for (var i = 0; i < input.length; i++) b[i] = input.charCodeAt(i) & 0xff; return b; }
        return new Uint8Array(0);
    }
    function latin1(bytes) { var s = ''; for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return s; }
    function tryUnwrapPs2Write(input) {
        var bytes = toBytes(input);
        var head = latin1(bytes.subarray(0, Math.min(bytes.length, 200000)));
        // Signature: a Ghostscript ps2write / OPDFREAD wrapper carrying embedded PDF objects.
        if (!/ps2write|DSC_OPDFREAD|pdfwrite/.test(head)) return null;
        var s = latin1(bytes);
        if (!/[\r\n]\d+ 0 obj/.test(s) || s.indexOf('>>stream') < 0) return null;
        // Pass 1: locate every "N 0 obj" header.
        var heads = [], re = /(^|[\r\n])(\d+) 0 obj/g, m;
        while ((m = re.exec(s))) heads.push({ num: parseInt(m[2], 10), start: m.index + m[1].length, after: m.index + m[0].length });
        // Pass 2: bound each object to the region before the next header so a stream's
        // dict/keywords can't leak into a neighbouring object.
        var objs = [];              // {num, start, end}
        for (var hi = 0; hi < heads.length; hi++) {
            var h = heads[hi];
            var regionEnd = (hi + 1 < heads.length) ? heads[hi + 1].start : s.length;
            var region = s.slice(h.after, regionEnd);
            var isStream = /^\s*<<[^]*?>>\s*stream[\r\n]/.test(region);
            var eo;
            if (isStream) { var es = s.indexOf('endstream', h.after); eo = (es >= 0 && es < regionEnd) ? s.indexOf('endobj', es) : s.indexOf('endobj', h.after); }
            else { eo = s.indexOf('endobj', h.after); }
            if (eo < 0 || eo >= regionEnd) { eo = regionEnd - 'endobj'.length; }  // best-effort
            objs.push({ num: h.num, start: h.start, end: eo + 'endobj'.length });
        }
        if (!objs.length) return null;
        // Identify page objects and the shared Pages (/Parent) node number.
        var pageNums = [], parentNum = null, maxNum = 0;
        objs.forEach(function (o) {
            var body = s.slice(o.start, o.end);
            if (o.num > maxNum) maxNum = o.num;
            if (/\/Type\s*\/Page(?![a-zA-Z])/.test(body)) {
                pageNums.push(o.num);
                var pm = body.match(/\/Parent\s+(\d+)\s+0\s+R/);
                if (pm && parentNum == null) parentNum = parseInt(pm[1], 10);
            }
        });
        if (!pageNums.length) return null;
        var existing = {}; objs.forEach(function (o) { existing[o.num] = true; });
        var pagesNum = (parentNum != null && !existing[parentNum]) ? parentNum : (++maxNum);
        var catalogNum = ++maxNum;
        // Assemble the output PDF (binary-safe).
        var chunks = [], offsets = {}, total = 0;
        function push(u8) { chunks.push(u8); total += u8.length; }
        function pushStr(str) { push(toBytes(str)); }
        pushStr('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n');
        objs.forEach(function (o) {
            if (o.num === pagesNum || o.num === catalogNum) return; // don't collide with synthesized
            offsets[o.num] = total;
            push(bytes.subarray(o.start, o.end)); pushStr('\n');
        });
        offsets[catalogNum] = total;
        pushStr(catalogNum + ' 0 obj\n<</Type/Catalog/Pages ' + pagesNum + ' 0 R>>\nendobj\n');
        offsets[pagesNum] = total;
        pushStr(pagesNum + ' 0 obj\n<</Type/Pages/Kids [' + pageNums.map(function (n) { return n + ' 0 R'; }).join(' ') + ']/Count ' + pageNums.length + '>>\nendobj\n');
        var size = maxNum + 1;
        var xrefPos = total;
        var xref = 'xref\n0 ' + size + '\n0000000000 65535 f \n';
        for (var n = 1; n < size; n++) { var off = offsets[n] || 0; xref += ('0000000000' + off).slice(-10) + ' 00000 n \n'; }
        xref += 'trailer\n<</Size ' + size + '/Root ' + catalogNum + ' 0 R>>\nstartxref\n' + xrefPos + '\n%%EOF';
        pushStr(xref);
        var out = new Uint8Array(total), p = 0;
        chunks.forEach(function (c) { out.set(c, p); p += c.length; });
        return out;
    }

    function postscriptToPdfBytes(psText, opts) {
        opts = opts || {};
        // Fast path: Ghostscript ps2write / OPDFREAD wrappers are embedded PDFs — unwrap directly.
        try { var unwrapped = tryUnwrapPs2Write(psText); if (unwrapped) return unwrapped; } catch (e) { console.warn('[postscript] ps2write unwrap failed, falling back to interpreter:', e && e.message); }
        // TextDecoder('latin1') is Windows-1252 and corrupts bytes 0x80–0x9f.
        var src = typeof psText === 'string' ? psText : latin1(psText instanceof Uint8Array ? psText : new Uint8Array(psText));
        if (src.slice(0, 4) === '\xc5\xd0\xd3\xc6') {
            function u32(i) { return ((src.charCodeAt(i) | src.charCodeAt(i + 1) << 8 | src.charCodeAt(i + 2) << 16 | src.charCodeAt(i + 3) << 24) >>> 0); }
            var offset = u32(4), length = u32(8); if (offset < 12 || offset + length > src.length) throw new PSError('syntaxerror: EPS preview header'); src = src.slice(offset, offset + length);
        }
        var eps = /^%!PS[^\r\n]*EPSF/.test(src), bbox = findBoundingBox(src);
        var media = /%%DocumentMedia:\s*\S+\s+([\d.]+)\s+([\d.]+)/.exec(src);
        var paper = /%%(?:DocumentPaperSizes|PaperSize):\s*(A4|A3|Letter|Legal)\b/i.exec(src);
        var papers = { a4: [595, 842], a3: [842, 1191], letter: [612, 792], legal: [612, 1008] };
        var size = media ? [Number(media[1]), Number(media[2])] : paper ? papers[paper[1].toLowerCase()] : [612, 792];
        var defBox = (opts.box || (eps && bbox) || [0, 0, size[0], size[1]]).map(function (n) { return Math.round(n * 100) / 100; });
        // Pull embedded Type 1 fonts out of the source (decrypt eexec+charstrings)
        // and strip their blocks so the tokenizer doesn't choke on the binary.
        var t1 = { fonts: {}, cleaned: src };
        try { t1 = extractType1Fonts(src); } catch (e) { console.warn('[postscript] Type1 extract failed:', e && e.message); }
        try {
            var ct1 = extractCleartextType1Fonts(t1.cleaned);
            Object.keys(ct1.fonts).forEach(function (k) { if (!t1.fonts[k]) t1.fonts[k] = ct1.fonts[k]; });
            t1.cleaned = ct1.cleaned;
        } catch (e) { console.warn('[postscript] cleartext Type1 extract failed:', e && e.message); }
        // Pull embedded Type 42 (TrueType) fonts out too.
        __fauxFonts = {};
        try { __fauxFonts = extractFauxFonts(t1.cleaned).fonts; } catch (e) { console.warn('[postscript] faux font extract failed:', e && e.message); }
        var t42 = { fonts: {}, cleaned: t1.cleaned };
        try { t42 = extractType42Fonts(t1.cleaned); t1.cleaned = t42.cleaned; } catch (e) { console.warn('[postscript] Type42 extract failed:', e && e.message); }
        // Extract recognized encoded images and attach each block to its source
        // operator, so loops and conditional execution do not reorder the data.
        var imageBlocks = [];
        src = t1.cleaned;
        try { var ie = extractImages(t1.cleaned); imageBlocks = ie.images; src = ie.cleaned; } catch (e) { console.warn('[postscript] image extract failed:', e && e.message); }
        var diagnostics = opts.diagnostics || [];
        var interp = createInterp(t1.fonts, imageBlocks, t42.fonts, { diagnostics: diagnostics, onWarning: opts.onWarning, strict: opts.strict, maxSteps: opts.maxSteps, srcLength: src.length, box: defBox, languageLevel: opts.languageLevel });
        interp.run(src);
        if (diagnostics.length && !opts.diagnostics && !opts.onWarning) console.warn('[postscript] Import may be incomplete:', diagnostics);
        var fonts = interp.getFonts();
        var type1Fonts = interp.getType1Fonts();
        var type42Fonts = interp.getType42Fonts();
        var pageList = interp.getPages();
        if (!pageList.length) pageList = [{ content: interp.getContent(), box: null }];
        // Give every page a box: its own /PageSize if set, else the doc BoundingBox.
        pageList.forEach(function (p) { if (!p.box || p.box.length < 4) p.box = defBox; else p.box = p.box.map(function (n) { return Math.round(n * 100) / 100; }); });
        return buildPdf(pageList, fonts, defBox, type1Fonts, type42Fonts);
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = { postscriptToPdfBytes: postscriptToPdfBytes };
    if (global) global.__pdfPostscriptToPdf = postscriptToPdfBytes;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
