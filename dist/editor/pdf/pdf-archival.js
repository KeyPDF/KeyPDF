// PDF/A + PDF/UA finishing pass (veraPDF-verified).
//
// makeArchival(bytes, opts) parses a KeyPDF-saved (or any) PDF with
// NativePDFWriter and adds everything the ISO 19005 (PDF/A) and ISO 14289
// (PDF/UA) machine-checkable rules demand that a normal save omits:
//   - trailer /ID file identifiers                       (PDF/A 6.1.3)
//   - XMP /Metadata packet with pdfaid / pdfuaid + title  (6.6.2.1, UA 5)
//   - /OutputIntents with an embedded sRGB ICC profile    (6.2.4.3 DeviceRGB)
//   - [UA] /MarkInfo Marked, /Lang, DisplayDocTitle, a structure tree over
//     the page content: every BT..ET becomes a /P marked-content sequence,
//     remaining painting segments become /Artifact. Flat but complete —
//     every content byte is either tagged or an artifact.
//
// opts: { pdfa: '2B'|false, pdfua: true|false, title, lang }
// Returns Promise<Uint8Array>.
(function () {
  var SRGB_ICC_B64 =
    'AAAKEAAAAAACEAAAbW50clJHQiBYWVogAAAAAAAAAAAAAAAAYWNzcEFQUEwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y0AAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKZGVzYwAAAPwAAAB8Y3BydAAAAXgAAAAod3RwdAAAAaAAAAAUYmtwdAAAAbQAAAAU' +
    'clhZWgAAAcgAAAAUZ1hZWgAAAdwAAAAUYlhZWgAAAfAAAAAUclRSQwAAAgQAAAgMZ1RSQwAAAgQAAAgMYlRSQwAAAgQAAAgMZGVzYwAAAAAAAAAiQXJ0aWZl' +
    'eCBTb2Z0d2FyZSBzUkdCIElDQyBQcm9maWxlAAAAAAAAAAAAAAAiQXJ0aWZleCBTb2Z0d2FyZSBzUkdCIElDQyBQcm9maWxlAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAHRleHQAAAAAQ29weXJpZ2h0IEFydGlmZXggU29mdHdhcmUgMjAxMQBYWVogAAAAAAAA81EAAQAAAAEWzFhZWiAAAAAAAAAAAAAA' +
    'AAAAAAAAWFlaIAAAAAAAAG+iAAA49QAAA5BYWVogAAAAAAAAYpkAALeFAAAY2lhZWiAAAAAAAAAkoAAAD4QAALbPY3VydgAAAAAAAAQAAAAABQAKAA8AFAAZ' +
    'AB4AIwAoAC0AMgA3ADsAQABFAEoATwBUAFkAXgBjAGgAbQByAHcAfACBAIYAiwCQAJUAmgCfAKQAqQCuALIAtwC8AMEAxgDLANAA1QDbAOAA5QDrAPAA9gD7' +
    'AQEBBwENARMBGQEfASUBKwEyATgBPgFFAUwBUgFZAWABZwFuAXUBfAGDAYsBkgGaAaEBqQGxAbkBwQHJAdEB2QHhAekB8gH6AgMCDAIUAh0CJgIvAjgCQQJL' +
    'AlQCXQJnAnECegKEAo4CmAKiAqwCtgLBAssC1QLgAusC9QMAAwsDFgMhAy0DOANDA08DWgNmA3IDfgOKA5YDogOuA7oDxwPTA+AD7AP5BAYEEwQgBC0EOwRI' +
    'BFUEYwRxBH4EjASaBKgEtgTEBNME4QTwBP4FDQUcBSsFOgVJBVgFZwV3BYYFlgWmBbUFxQXVBeUF9gYGBhYGJwY3BkgGWQZqBnsGjAadBq8GwAbRBuMG9QcH' +
    'BxkHKwc9B08HYQd0B4YHmQesB78H0gflB/gICwgfCDIIRghaCG4IggiWCKoIvgjSCOcI+wkQCSUJOglPCWQJeQmPCaQJugnPCeUJ+woRCicKPQpUCmoKgQqY' +
    'Cq4KxQrcCvMLCwsiCzkLUQtpC4ALmAuwC8gL4Qv5DBIMKgxDDFwMdQyODKcMwAzZDPMNDQ0mDUANWg10DY4NqQ3DDd4N+A4TDi4OSQ5kDn8Omw62DtIO7g8J' +
    'DyUPQQ9eD3oPlg+zD88P7BAJECYQQxBhEH4QmxC5ENcQ9RETETERTxFtEYwRqhHJEegSBxImEkUSZBKEEqMSwxLjEwMTIxNDE2MTgxOkE8UT5RQGFCcUSRRq' +
    'FIsUrRTOFPAVEhU0FVYVeBWbFb0V4BYDFiYWSRZsFo8WshbWFvoXHRdBF2UXiReuF9IX9xgbGEAYZRiKGK8Y1Rj6GSAZRRlrGZEZtxndGgQaKhpRGncanhrF' +
    'GuwbFBs7G2MbihuyG9ocAhwqHFIcexyjHMwc9R0eHUcdcB2ZHcMd7B4WHkAeah6UHr4e6R8THz4faR+UH78f6iAVIEEgbCCYIMQg8CEcIUghdSGhIc4h+yIn' +
    'IlUigiKvIt0jCiM4I2YjlCPCI/AkHyRNJHwkqyTaJQklOCVoJZclxyX3JicmVyaHJrcm6CcYJ0kneierJ9woDSg/KHEooijUKQYpOClrKZ0p0CoCKjUqaCqb' +
    'Ks8rAis2K2krnSvRLAUsOSxuLKIs1y0MLUEtdi2rLeEuFi5MLoIuty7uLyQvWi+RL8cv/jA1MGwwpDDbMRIxSjGCMbox8jIqMmMymzLUMw0zRjN/M7gz8TQr' +
    'NGU0njTYNRM1TTWHNcI1/TY3NnI2rjbpNyQ3YDecN9c4FDhQOIw4yDkFOUI5fzm8Ofk6Njp0OrI67zstO2s7qjvoPCc8ZTykPOM9Ij1hPaE94D4gPmA+oD7g' +
    'PyE/YT+iP+JAI0BkQKZA50EpQWpBrEHuQjBCckK1QvdDOkN9Q8BEA0RHRIpEzkUSRVVFmkXeRiJGZ0arRvBHNUd7R8BIBUhLSJFI10kdSWNJqUnwSjdKfUrE' +
    'SwxLU0uaS+JMKkxyTLpNAk1KTZNN3E4lTm5Ot08AT0lPk0/dUCdQcVC7UQZRUFGbUeZSMVJ8UsdTE1NfU6pT9lRCVI9U21UoVXVVwlYPVlxWqVb3V0RXklfg' +
    'WC9YfVjLWRpZaVm4WgdaVlqmWvVbRVuVW+VcNVyGXNZdJ114XcleGl5sXr1fD19hX7NgBWBXYKpg/GFPYaJh9WJJYpxi8GNDY5dj62RAZJRk6WU9ZZJl52Y9' +
    'ZpJm6Gc9Z5Nn6Wg/aJZo7GlDaZpp8WpIap9q92tPa6dr/2xXbK9tCG1gbbluEm5rbsRvHm94b9FwK3CGcOBxOnGVcfByS3KmcwFzXXO4dBR0cHTMdSh1hXXh' +
    'dj52m3b4d1Z3s3gReG54zHkqeYl553pGeqV7BHtje8J8IXyBfOF9QX2hfgF+Yn7CfyN/hH/lgEeAqIEKgWuBzYIwgpKC9INXg7qEHYSAhOOFR4Wrhg6GcobX' +
    'hzuHn4gEiGmIzokziZmJ/opkisqLMIuWi/yMY4zKjTGNmI3/jmaOzo82j56QBpBukNaRP5GokhGSepLjk02TtpQglIqU9JVflcmWNJaflwqXdZfgmEyYuJkk' +
    'mZCZ/JpomtWbQpuvnByciZz3nWSd0p5Anq6fHZ+Ln/qgaaDYoUehtqImopajBqN2o+akVqTHpTilqaYapoum/adup+CoUqjEqTepqaocqo+rAqt1q+msXKzQ' +
    'rUStuK4trqGvFq+LsACwdbDqsWCx1rJLssKzOLOutCW0nLUTtYq2AbZ5tvC3aLfguFm40blKucK6O7q1uy67p7whvJu9Fb2Pvgq+hL7/v3q/9cBwwOzBZ8Hj' +
    'wl/C28NYw9TEUcTOxUvFyMZGxsPHQce/yD3IvMk6ybnKOMq3yzbLtsw1zLXNNc21zjbOts83z7jQOdC60TzRvtI/0sHTRNPG1EnUy9VO1dHWVdbY11zX4Nhk' +
    '2OjZbNnx2nba+9uA3AXcit0Q3ZbeHN6i3ynfr+A24L3hROHM4lPi2+Nj4+vkc+T85YTmDeaW5x/nqegy6LzpRunQ6lvq5etw6/vshu0R7ZzuKO6070DvzPBY' +
    '8OXxcvH/8ozzGfOn9DT0wvVQ9d72bfb794r4Gfio+Tj5x/pX+uf7d/wH/Jj9Kf26/kv+3P9t//8=';

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function xmlEscape(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 32 hex chars derived from the bytes — FNV-1a over samples; uniqueness of
  // the pair (not cryptographic strength) is all ISO 32000 asks of /ID.
  function fileIdHex(bytes, salt) {
    var h1 = 0x811c9dc5 ^ salt, h2 = 0xcbf29ce4 ^ (salt * 2654435761 >>> 0);
    var step = Math.max(1, Math.floor(bytes.length / 65536));
    for (var i = 0; i < bytes.length; i += step) {
      h1 = ((h1 ^ bytes[i]) * 16777619) >>> 0;
      h2 = ((h2 ^ bytes[(bytes.length - 1 - i)]) * 16777619) >>> 0;
    }
    var hex = '';
    [h1, h2, (h1 * 31 + bytes.length) >>> 0, (h2 * 37 + salt) >>> 0].forEach(function (v) {
      hex += ('00000000' + (v >>> 0).toString(16)).slice(-8);
    });
    return '<' + hex.toUpperCase() + '>';
  }

  function xmpPacket(opts) {
    var now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    var title = xmlEscape(opts.title || 'Document');
    var parts = [];
    parts.push('<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>');
    parts.push('<x:xmpmeta xmlns:x="adobe:ns:meta/">');
    parts.push('<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">');
    parts.push('<rdf:Description rdf:about=""');
    parts.push(' xmlns:dc="http://purl.org/dc/elements/1.1/"');
    parts.push(' xmlns:xmp="http://ns.adobe.com/xap/1.0/"');
    parts.push(' xmlns:pdf="http://ns.adobe.com/pdf/1.3/"');
    if (opts.pdfa) parts.push(' xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"');
    if (opts.pdfua) parts.push(' xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"');
    parts.push('>');
    if (opts.pdfa) {
      var m = String(opts.pdfa).match(/^(\d)([ABU])$/i) || [null, '2', 'B'];
      parts.push('<pdfaid:part>' + m[1] + '</pdfaid:part>');
      parts.push('<pdfaid:conformance>' + m[2].toUpperCase() + '</pdfaid:conformance>');
    }
    if (opts.pdfua) parts.push('<pdfuaid:part>1</pdfuaid:part>');
    parts.push('<dc:title><rdf:Alt><rdf:li xml:lang="x-default">' + title + '</rdf:li></rdf:Alt></dc:title>');
    parts.push('<dc:format>application/pdf</dc:format>');
    parts.push('<xmp:CreatorTool>KeyPDF</xmp:CreatorTool>');
    parts.push('<xmp:CreateDate>' + now + '</xmp:CreateDate>');
    parts.push('<xmp:ModifyDate>' + now + '</xmp:ModifyDate>');
    parts.push('<pdf:Producer>KeyPDF Engine</pdf:Producer>');
    parts.push('</rdf:Description>');
    if (opts.pdfa && opts.pdfua) {
      // PDF/A only admits predefined XMP schemas unless declared through the
      // pdfaExtension mechanism — pdfuaid is not predefined, so combining
      // the two standards requires this schema description block.
      parts.push('<rdf:Description rdf:about=""');
      parts.push(' xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/"');
      parts.push(' xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#"');
      parts.push(' xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">');
      parts.push('<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource">');
      parts.push('<pdfaSchema:schema>PDF/UA Universal Accessibility Schema</pdfaSchema:schema>');
      parts.push('<pdfaSchema:namespaceURI>http://www.aiim.org/pdfua/ns/id/</pdfaSchema:namespaceURI>');
      parts.push('<pdfaSchema:prefix>pdfuaid</pdfaSchema:prefix>');
      parts.push('<pdfaSchema:property><rdf:Seq><rdf:li rdf:parseType="Resource">');
      parts.push('<pdfaProperty:name>part</pdfaProperty:name>');
      parts.push('<pdfaProperty:valueType>Integer</pdfaProperty:valueType>');
      parts.push('<pdfaProperty:category>internal</pdfaProperty:category>');
      parts.push('<pdfaProperty:description>PDF/UA version identifier</pdfaProperty:description>');
      parts.push('</rdf:li></rdf:Seq></pdfaSchema:property>');
      parts.push('</rdf:li></rdf:Bag></pdfaExtension:schemas>');
      parts.push('</rdf:Description>');
    }
    parts.push('</rdf:RDF>');
    parts.push('</x:xmpmeta>');
    // XMP spec asks for trailing padding so the packet can be updated in place.
    parts.push(new Array(21).join('                                                                                                    \n'));
    parts.push('<?xpacket end="w"?>');
    return parts.join('\n');
  }

  // Scan one PDF value starting at `pos` (after any whitespace): handles refs,
  // numbers, names, booleans, literal/hex strings, and BALANCED arrays and
  // dictionaries — a regex cannot, and half-matched values corrupted catalogs
  // that already carried /StructParents (numbers) or /ViewerPreferences
  // (nested dicts). Returns the end index (exclusive).
  function scanPdfValue(s, pos) {
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    if (pos >= s.length) return pos;
    var refM = /^(\d+)\s+(\d+)\s+R(?![A-Za-z])/.exec(s.slice(pos, pos + 32));
    if (refM) return pos + refM[0].length;
    var c = s[pos];
    if (c === '<' && s[pos + 1] === '<') {
      var depth = 0, i = pos;
      while (i < s.length) {
        if (s[i] === '<' && s[i + 1] === '<') { depth++; i += 2; continue; }
        if (s[i] === '>' && s[i + 1] === '>') { depth--; i += 2; if (!depth) return i; continue; }
        if (s[i] === '(') { i = scanPdfValue(s, i); continue; }
        i++;
      }
      return i;
    }
    if (c === '[') {
      var d2 = 0, j = pos;
      while (j < s.length) {
        if (s[j] === '[') { d2++; j++; continue; }
        if (s[j] === ']') { d2--; j++; if (!d2) return j; continue; }
        if (s[j] === '(') { j = scanPdfValue(s, j); continue; }
        if (s[j] === '<' && s[j + 1] === '<') { j = scanPdfValue(s, j); continue; }
        j++;
      }
      return j;
    }
    if (c === '(') {
      var k = pos + 1, par = 1;
      while (k < s.length && par > 0) {
        if (s[k] === '\\') { k += 2; continue; }
        if (s[k] === '(') par++;
        else if (s[k] === ')') par--;
        k++;
      }
      return k;
    }
    if (c === '<') {
      var h = s.indexOf('>', pos + 1);
      return h < 0 ? s.length : h + 1;
    }
    if (c === '/') {
      var m = /^\/[^\s\/<>\[\]()]*/.exec(s.slice(pos));
      return pos + (m ? m[0].length : 1);
    }
    var t = /^[^\s\/<>\[\]()]+/.exec(s.slice(pos));
    return pos + (t ? t[0].length : 1);
  }

  function spliceIntoDict(dictStr, additions) {
    // additions: { '/Key': 'serialized value' } — replaces an existing key's
    // value (of ANY type, balanced) or appends before the final >>.
    var out = dictStr;
    Object.keys(additions).forEach(function (key) {
      var val = additions[key];
      var keyRe = new RegExp(key.replace('/', '\\/') + '(?![A-Za-z0-9._-])');
      var km = keyRe.exec(out);
      if (km) {
        var valStart = km.index + km[0].length;
        var valEnd = scanPdfValue(out, valStart);
        out = out.slice(0, km.index) + key + ' ' + val + out.slice(valEnd);
      } else {
        var idx = out.lastIndexOf('>>');
        out = out.slice(0, idx) + ' ' + key + ' ' + val + ' ' + out.slice(idx);
      }
    });
    return out;
  }

  function getDictStr(obj) {
    if (!obj) return null;
    if (typeof obj.dictStr === 'string' && obj.dictStr) return obj.dictStr;
    if (typeof obj.raw === 'string') {
      var m = obj.raw.match(/<<[\s\S]*>>/);
      if (m) return m[0];
    }
    return null;
  }

  function setDictStr(writer, key, obj, dictStr) {
    writer.objects.set(key, { num: obj.num, gen: obj.gen || 0, dict: null, dictStr: dictStr, stream: obj.stream || null, raw: null });
    writer.modifiedObjects.add(key);
  }

  // ── PDF/UA content tagging ─────────────────────────────────────────────────
  // Rewrite a page content stream so every BT..ET block is a /P marked-content
  // sequence (sequential MCIDs) and every remaining painting segment is an
  // /Artifact. Flat, order-preserving, and complete: afterwards no content
  // operator is outside a marked-content sequence. Returns the new stream text
  // and the number of MCIDs used.
  var PAINT_OPS = /(^|[\s>\]])(Do|f\*?|F|B\*?|b\*?|S|s|sh|EI)\s/;
  // Remove any EXISTING marked-content operators before re-tagging: wrapping a
  // source's own /P<</MCID>>BDC sequences produced nested MCIDs and "tagged
  // content inside Artifact" violations. Properties dicts in the wild are flat
  // (<</MCID n>>), so a non-greedy dict match suffices.
  function stripMarkedContent(text) {
    return text
      .replace(/\/[A-Za-z0-9#_.]+\s*<<[\s\S]*?>>\s*BDC/g, '')
      .replace(/\/[A-Za-z0-9#_.]+\s*\/[A-Za-z0-9#_.]+\s*BDC/g, '')
      .replace(/\/[A-Za-z0-9#_.]+\s*BMC/g, '')
      .replace(/(^|[\s>\]])EMC(\s|$)/g, '$1$2');
  }
  // Repair pass for sources that carry their OWN structure tree but leave
  // some content untagged (backgrounds, rules): wrap every painting/text
  // segment OUTSIDE existing marked-content sequences in /Artifact, leaving
  // the tagged regions byte-identical (MCIDs unchanged).
  var MC_TOKEN = /(\/[A-Za-z0-9#_.]+\s*(?:<<[\s\S]*?>>|\/[A-Za-z0-9#_.]+)?\s*BDC|\/[A-Za-z0-9#_.]+\s*BMC|(?:^|[\s>\]])EMC(?![A-Za-z]))/g;
  var SHOW_OPS = /(^|[\s>\)\]])(Tj|TJ|'|")\s/;
  function artifactizeUntagged(text) {
    var out = [], last = 0, depth = 0, m;
    var emit = function (seg) {
      if (!seg) return;
      if (depth > 0) { out.push(seg); return; }
      if (PAINT_OPS.test(seg) || SHOW_OPS.test(seg)) {
        out.push('/Artifact BMC\n' + seg + '\nEMC\n');
      } else {
        out.push(seg);
      }
    };
    MC_TOKEN.lastIndex = 0;
    while ((m = MC_TOKEN.exec(text))) {
      emit(text.slice(last, m.index));
      out.push(m[0]);
      if (/EMC(?![A-Za-z])$/.test(m[0]) && !/B[DM]C$/.test(m[0])) depth = Math.max(0, depth - 1);
      else depth++;
      last = m.index + m[0].length;
    }
    emit(text.slice(last));
    return out.join('');
  }

  function tagContentStream(text, firstMcid) {
    var out = [];
    var mcid = firstMcid;
    var i = 0;
    var n = text.length;
    var pending = '';
    var flushArtifact = function () {
      if (!pending) return;
      if (PAINT_OPS.test(pending)) {
        out.push('/Artifact BMC\n' + pending + '\nEMC\n');
      } else {
        out.push(pending); // pure state ops — no marking needed
      }
      pending = '';
    };
    while (i < n) {
      var bt = text.indexOf('BT', i);
      // token check: standalone BT
      while (bt >= 0) {
        var before = bt === 0 ? ' ' : text[bt - 1];
        var after = bt + 2 < n ? text[bt + 2] : ' ';
        if (/[\s>\]]/.test(before) || bt === 0) { if (/[\s\/<\[]/.test(after) || bt + 2 >= n) break; }
        bt = text.indexOf('BT', bt + 2);
      }
      if (bt < 0) { pending += text.slice(i); break; }
      var et = text.indexOf('ET', bt + 2);
      while (et >= 0) {
        var eb = text[et - 1], ea = et + 2 < n ? text[et + 2] : ' ';
        if (/\s/.test(eb) && (/\s/.test(ea) || et + 2 >= n)) break;
        et = text.indexOf('ET', et + 2);
      }
      if (et < 0) { pending += text.slice(i); break; }
      pending += text.slice(i, bt);
      flushArtifact();
      out.push('/P <</MCID ' + mcid + '>> BDC\n');
      out.push(text.slice(bt, et + 2));
      out.push('\nEMC\n');
      mcid++;
      i = et + 2;
    }
    flushArtifact();
    return { text: out.join(''), count: mcid - firstMcid };
  }

  // ── base-14 font embedding ─────────────────────────────────────────────────
  // Both standards require every font used for rendering to be embedded; the
  // editor's fallback runs reference bare /Helvetica etc. Replace each
  // unembedded standard font with its metric-compatible bundled face
  // (Helvetica→Arimo, Times→Tinos, Courier→CourierPrime), embedding the full
  // TTF and deriving /Widths from its own hmtx — PDF/A checks declared widths
  // against the embedded program, so borrowed AFM numbers would fail.
  var BASE14_FILES = {
    'Helvetica':             ['basettffonts/sans/Arimo-Regular.ttf', 'Arimo', 0],
    'Helvetica-Bold':        ['basettffonts/sans/Arimo-Bold.ttf', 'Arimo-Bold', 0],
    'Helvetica-Oblique':     ['basettffonts/sans/Arimo-Italic.ttf', 'Arimo-Italic', -12],
    'Helvetica-BoldOblique': ['basettffonts/sans/Arimo-BoldItalic.ttf', 'Arimo-BoldItalic', -12],
    'Arial':                 ['basettffonts/sans/Arimo-Regular.ttf', 'Arimo', 0],
    'Arial-Bold':            ['basettffonts/sans/Arimo-Bold.ttf', 'Arimo-Bold', 0],
    'ArialMT':               ['basettffonts/sans/Arimo-Regular.ttf', 'Arimo', 0],
    'Arial-BoldMT':          ['basettffonts/sans/Arimo-Bold.ttf', 'Arimo-Bold', 0],
    'Times-Roman':           ['basettffonts/serif/Tinos-Regular.ttf', 'Tinos', 0],
    'Times-Bold':            ['basettffonts/serif/Tinos-Bold.ttf', 'Tinos-Bold', 0],
    'Times-Italic':          ['basettffonts/serif/Tinos-Italic.ttf', 'Tinos-Italic', -12],
    'Times-BoldItalic':      ['basettffonts/serif/Tinos-BoldItalic.ttf', 'Tinos-BoldItalic', -12],
    'Courier':               ['basettffonts/mono/CourierPrime-Regular.ttf', 'CourierPrime', 0],
    'Courier-Bold':          ['basettffonts/mono/CourierPrime-Bold.ttf', 'CourierPrime-Bold', 0],
    'Courier-Oblique':       ['basettffonts/mono/CourierPrime-Italic.ttf', 'CourierPrime-Italic', -12],
    'Courier-BoldOblique':   ['basettffonts/mono/CourierPrime-BoldItalic.ttf', 'CourierPrime-BoldItalic', -12],
    // Symbolic clones: LeviSymbol carries a (3,0) symbol cmap (glyphs at
    // 0xF000+code); Levibats maps dingbats at their real Unicode points. Both
    // get a generated /ToUnicode from the ISO 32000 Annex D tables the app
    // already ships (builtin-font-encodings.js).
    'Symbol':                ['basettffonts/symbol/LeviSymbol-Regular.ttf', 'LeviSymbol', 0, 'symbol'],
    'ZapfDingbats':          ['basettffonts/symbol/Levibats-Regular.ttf', 'Levibats', 0, 'zapf']
  };
  // cp1252 specials for 0x80–0x9F; 0x20–0x7E ASCII; 0xA0–0xFF Latin-1.
  var WINANSI_HIGH = { 128: 0x20AC, 130: 0x201A, 131: 0x0192, 132: 0x201E, 133: 0x2026, 134: 0x2020,
    135: 0x2021, 136: 0x02C6, 137: 0x2030, 138: 0x0160, 139: 0x2039, 140: 0x0152, 142: 0x017D,
    145: 0x2018, 146: 0x2019, 147: 0x201C, 148: 0x201D, 149: 0x2022, 150: 0x2013, 151: 0x2014,
    152: 0x02DC, 153: 0x2122, 154: 0x0161, 155: 0x203A, 156: 0x0153, 158: 0x017E, 159: 0x0178 };
  function winAnsiToUnicode(code) {
    if (code >= 0x20 && code <= 0x7E) return code;
    if (code >= 0xA0) return code;
    return WINANSI_HIGH[code] || 0;
  }

  // Minimal TTF metrics reader: unitsPerEm + bbox (head), ascent/descent
  // (hhea), advances (hmtx via hhea numHMetrics), unicode→glyph (cmap 4/12).
  function readTtfMetrics(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var numTables = dv.getUint16(4);
    var tables = {};
    for (var i = 0; i < numTables; i++) {
      var off = 12 + i * 16;
      var tag = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
      tables[tag] = { off: dv.getUint32(off + 8), len: dv.getUint32(off + 12) };
    }
    var head = tables.head, hhea = tables.hhea, hmtx = tables.hmtx, cmap = tables.cmap;
    if (!head || !hhea || !hmtx || !cmap) throw new Error('ttf tables missing');
    var upem = dv.getUint16(head.off + 18);
    var bbox = [dv.getInt16(head.off + 36), dv.getInt16(head.off + 38), dv.getInt16(head.off + 40), dv.getInt16(head.off + 42)];
    var ascent = dv.getInt16(hhea.off + 4), descent = dv.getInt16(hhea.off + 6);
    var numH = dv.getUint16(hhea.off + 34);
    var capHeight = Math.round(ascent * 0.9);
    if (tables['OS/2']) {
      try { var ch = dv.getInt16(tables['OS/2'].off + 88); if (ch > 0) capHeight = ch; } catch (_) {}
    }
    // cmap subtable readers (format 4 and 12) shared by unicode + symbol maps.
    var makeLookup = function (subOff) {
      var fmt = dv.getUint16(subOff);
      if (fmt === 4) {
        var segX2 = dv.getUint16(subOff + 6);
        var endO = subOff + 14, startO = endO + segX2 + 2, deltaO = startO + segX2, rangeO = deltaO + segX2;
        return function (u) {
          for (var seg = 0; seg < segX2 / 2; seg++) {
            var end = dv.getUint16(endO + seg * 2);
            if (u > end) continue;
            var start = dv.getUint16(startO + seg * 2);
            if (u < start) return 0;
            var delta = dv.getInt16(deltaO + seg * 2);
            var ro = dv.getUint16(rangeO + seg * 2);
            if (ro === 0) return (u + delta) & 0xFFFF;
            var gi = dv.getUint16(rangeO + seg * 2 + ro + (u - start) * 2);
            return gi === 0 ? 0 : (gi + delta) & 0xFFFF;
          }
          return 0;
        };
      }
      if (fmt === 12) {
        var nGroups = dv.getUint32(subOff + 12);
        return function (u) {
          for (var g = 0; g < nGroups; g++) {
            var go = subOff + 16 + g * 12;
            var sc = dv.getUint32(go), ec = dv.getUint32(go + 4);
            if (u >= sc && u <= ec) return dv.getUint32(go + 8) + (u - sc);
          }
          return 0;
        };
      }
      return null;
    };
    var nSub = dv.getUint16(cmap.off + 2), uniOff = -1, symOff = -1;
    for (var s = 0; s < nSub; s++) {
      var pid = dv.getUint16(cmap.off + 4 + s * 8), eid = dv.getUint16(cmap.off + 6 + s * 8);
      var so = dv.getUint32(cmap.off + 8 + s * 8);
      if (pid === 3 && (eid === 1 || eid === 10)) { if (uniOff < 0 || eid === 1) uniOff = cmap.off + so; }
      if (pid === 3 && eid === 0) symOff = cmap.off + so;
    }
    var glyphFor = (uniOff >= 0 && makeLookup(uniOff)) || function () { return 0; };
    var glyphForSym = (symOff >= 0 && makeLookup(symOff)) || null;
    if (uniOff < 0 && !glyphForSym) throw new Error('no usable cmap');
    var advanceFor = function (gid) {
      var idx = Math.min(gid, numH - 1);
      return dv.getUint16(hmtx.off + idx * 4);
    };
    return {
      upem: upem, bbox: bbox, ascent: ascent, descent: descent, capHeight: capHeight,
      glyphForUnicode: glyphFor,
      widthForUnicode: function (u) { return advanceFor(glyphFor(u)); },
      // symbol fonts publish glyphs at 0xF000+code in their (3,0) cmap
      widthForSymbolCode: glyphForSym
        ? function (code) { var g = glyphForSym(0xF000 | code) || glyphForSym(code); return advanceFor(g); }
        : null
    };
  }

  // ToUnicode CMap stream for symbolic simple fonts (code -> Unicode via the
  // ISO 32000 Annex D tables) — required for PDF/A level U/A and PDF/UA.
  function toUnicodeStream(codeToUni) {
    var pairs = [];
    Object.keys(codeToUni).forEach(function (code) {
      var u = codeToUni[code];
      if (!u) return;
      pairs.push('<' + ('0' + Number(code).toString(16)).slice(-2).toUpperCase() + '> <' +
        ('000' + u.toString(16)).slice(-4).toUpperCase() + '>');
    });
    return [
      '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
      '/CIDSystemInfo <</Registry (Adobe) /Ordering (UCS) /Supplement 0>> def',
      '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
      '1 begincodespacerange', '<00> <FF>', 'endcodespacerange',
      pairs.length + ' beginbfchar', pairs.join('\n'), 'endbfchar',
      'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end'
    ].join('\n');
  }

  // Rewrite a TTF's cmap to EXACTLY ONE (3,0) Microsoft Symbol subtable that
  // maps 0xF000+code -> the glyph the font's unicode cmap gives for the Annex D
  // unicode of that code. PDF/A 6.2.11.6 requires a symbolic TrueType's cmap
  // to be exactly-one-encoding or contain (3,0); fonts like Levibats ship five
  // unicode-flavoured subtables, and validators/renderers then resolve glyphs
  // by different rules than the declared /Widths were computed with.
  function rebuildSymbolCmap(bytes, codeToUni) {
    var met = readTtfMetrics(bytes);
    var gidFor = {};
    Object.keys(codeToUni).forEach(function (code) {
      // Clone fonts come in two layouts: real Unicode points (U+27xx), or —
      // like Levibats — the dingbat glyphs sitting AT the byte codes ("a" is
      // a flower). Try the Annex D unicode first, then the raw code.
      var g = met.glyphForUnicode(codeToUni[code]) || met.glyphForUnicode(Number(code));
      if (g) gidFor[code] = g;
    });
    var codes = Object.keys(gidFor).map(Number).sort(function (a, b) { return a - b; });
    if (!codes.length) throw new Error('no glyphs resolvable for symbol cmap');
    // one single-code segment per mapped code + the required 0xFFFF terminator
    var segCount = codes.length + 1;
    var subLen = 16 + segCount * 8;
    var sub = new DataView(new ArrayBuffer(subLen));
    sub.setUint16(0, 4);            // format 4
    sub.setUint16(2, subLen);
    sub.setUint16(4, 0);            // language
    sub.setUint16(6, segCount * 2); // segCountX2
    var pow = Math.pow(2, Math.floor(Math.log2(segCount)));
    sub.setUint16(8, pow * 2);                          // searchRange
    sub.setUint16(10, Math.floor(Math.log2(pow)));      // entrySelector
    sub.setUint16(12, segCount * 2 - pow * 2);          // rangeShift
    var endO = 14, startO = endO + segCount * 2 + 2, deltaO = startO + segCount * 2, rangeO = deltaO + segCount * 2;
    codes.forEach(function (code, i) {
      var cc = 0xF000 | code;
      sub.setUint16(endO + i * 2, cc);
      sub.setUint16(startO + i * 2, cc);
      sub.setUint16(deltaO + i * 2, (gidFor[code] - cc) & 0xFFFF);
      sub.setUint16(rangeO + i * 2, 0);
    });
    sub.setUint16(endO + codes.length * 2, 0xFFFF);
    sub.setUint16(startO + codes.length * 2, 0xFFFF);
    sub.setUint16(deltaO + codes.length * 2, 1);
    sub.setUint16(rangeO + codes.length * 2, 0);
    var cmap = new Uint8Array(12 + subLen);
    var cv = new DataView(cmap.buffer);
    cv.setUint16(0, 0);   // version
    cv.setUint16(2, 1);   // ONE subtable
    cv.setUint16(4, 3);   // platform 3
    cv.setUint16(6, 0);   // encoding 0 (Symbol)
    cv.setUint32(8, 12);  // offset
    cmap.set(new Uint8Array(sub.buffer), 12);
    // append the new table, patch the directory entry
    var out = new Uint8Array(((bytes.length + 3) & ~3) + cmap.length);
    out.set(bytes, 0);
    var newOff = (bytes.length + 3) & ~3;
    out.set(cmap, newOff);
    var dv = new DataView(out.buffer);
    var numTables = dv.getUint16(4);
    for (var i = 0; i < numTables; i++) {
      var off = 12 + i * 16;
      var tag = String.fromCharCode(out[off], out[off + 1], out[off + 2], out[off + 3]);
      if (tag === 'cmap') {
        dv.setUint32(off + 8, newOff);
        dv.setUint32(off + 12, cmap.length);
        break;
      }
    }
    return out;
  }

  var __ttfCache = {};
  async function fetchTtf(path) {
    if (__ttfCache[path]) return __ttfCache[path];
    var res = await fetch(path);
    if (!res.ok) throw new Error('font fetch failed: ' + path);
    var bytes = new Uint8Array(await res.arrayBuffer());
    __ttfCache[path] = bytes;
    return bytes;
  }

  async function embedBase14Fonts(writer) {
    var targets = [];
    writer.objects.forEach(function (obj, key) {
      var ds = getDictStr(obj);
      if (!ds || !/\/Type\s*\/Font(?![A-Za-z])/.test(ds) || !/\/Subtype\s*\/Type1(?![A-Za-z])/.test(ds)) return;
      if (/\/FontFile/.test(ds)) return; // inline-described embedded program
      // A /FontDescriptor alone is NOT embedding — the save path adds metric
      // descriptors to base-14 fonts without any font program. Only skip when
      // the referenced descriptor actually carries a /FontFile*.
      var fdm = ds.match(/\/FontDescriptor\s+(\d+)\s+(\d+)\s+R/);
      if (fdm) {
        var fdObj = writer.objects.get(fdm[1] + ' ' + fdm[2]) || writer.objects.get(fdm[1] + ' 0');
        var fdStr = fdObj ? (getDictStr(fdObj) || '') : '';
        if (/\/FontFile/.test(fdStr)) return;
      }
      var bm = ds.match(/\/BaseFont\s*\/([A-Za-z0-9+.-]+)/);
      if (!bm) return;
      var base = bm[1].replace(/^[A-Z]{6}\+/, '');
      if (BASE14_FILES[base]) targets.push({ key: key, obj: obj, ds: ds, base: base });
    });
    for (var t = 0; t < targets.length; t++) {
      var tg = targets[t];
      var spec = BASE14_FILES[tg.base];
      var kind = spec[3] || 'winansi';
      try {
        var ttf = await fetchTtf(spec[0]);
        var met = readTtfMetrics(ttf);
        var symTable = kind === 'symbol'
          ? ((typeof window !== 'undefined' && window.SYMBOL_ENCODING_TO_UNICODE) || {})
          : kind === 'zapf'
            ? ((typeof window !== 'undefined' && window.ZAPF_DINGBATS_ENCODING_TO_UNICODE) || {})
            : null;
        if (kind !== 'winansi' && !met.widthForSymbolCode) {
          // The clone lacks a (3,0) cmap — synthesize one so the embedded
          // program satisfies PDF/A's symbolic-cmap rule AND resolves each
          // code to the same glyph the /Widths were measured from.
          ttf = rebuildSymbolCmap(ttf, symTable || {});
          met = readTtfMetrics(ttf);
        }
        var scale = 1000 / met.upem;
        var widths = [];
        for (var code = 32; code <= 255; code++) {
          var w = 0;
          if (kind === 'winansi') {
            var u = winAnsiToUnicode(code);
            w = u ? met.widthForUnicode(u) : 0;
          } else {
            // symbol clone: prefer its (3,0) map at 0xF000+code, else the
            // Annex D unicode for the code through the unicode cmap
            if (met.widthForSymbolCode) w = met.widthForSymbolCode(code);
            if (!w && symTable && symTable[code]) w = met.widthForUnicode(symTable[code]);
          }
          widths.push(Math.round(w * scale));
        }
        var ffRef = writer.addObject({ '/Length1': ttf.length }, ttf);
        var fdRef = writer.addObject({
          '/Type': '/FontDescriptor',
          '/FontName': '/' + spec[1],
          '/Flags': kind !== 'winansi' ? 4 : (/Courier/.test(tg.base) ? 33 : 32),
          '/FontBBox': met.bbox.map(function (v) { return Math.round(v * scale); }),
          '/ItalicAngle': spec[2],
          '/Ascent': Math.round(met.ascent * scale),
          '/Descent': Math.round(met.descent * scale),
          '/CapHeight': Math.round(met.capHeight * scale),
          '/StemV': /Bold/.test(tg.base) ? 140 : 80,
          '/FontFile2': { ref: ffRef.objNum, gen: 0 }
        });
        var fontDict = {
          '/Type': '/Font',
          '/Subtype': '/TrueType',
          '/BaseFont': '/' + spec[1],
          '/FirstChar': 32,
          '/LastChar': 255,
          '/Widths': widths,
          '/FontDescriptor': { ref: fdRef.objNum, gen: 0 }
        };
        if (kind === 'winansi') {
          fontDict['/Encoding'] = '/WinAnsiEncoding';
        } else {
          // symbolic: NO /Encoding (the font's own (3,0)/unicode cmap rules);
          // ToUnicode supplies the text semantics PDF/A-u and PDF/UA demand.
          var tu = toUnicodeStream(symTable || {});
          var tuRef = writer.addObject({}, new TextEncoder().encode(tu));
          fontDict['/ToUnicode'] = { ref: tuRef.objNum, gen: 0 };
        }
        writer.modifyObject(tg.obj.num, tg.obj.gen || 0, fontDict);
        console.log('[Archival] embedded ' + spec[1] + ' for unembedded /' + tg.base);
      } catch (fontErr) {
        console.warn('[Archival] could not embed substitute for /' + tg.base + ':', fontErr && fontErr.message);
      }
    }
  }

  async function makeArchival(bytes, opts) {
    opts = opts || {};
    if (!window.NativePDFWriter) throw new Error('NativePDFWriter unavailable');
    var writer = new window.NativePDFWriter(bytes);
    await writer.init();
    var rootNum = writer.rootNum;
    var catKey = rootNum + ' 0';
    var catObj = writer.objects.get(catKey);
    if (!catObj) throw new Error('no catalog');

    // 0. Embed substitutes for unembedded base-14 fonts (both standards
    // require every rendering font embedded; the editor's fallback runs
    // reference bare /Helvetica etc.).
    await embedBase14Fonts(writer);

    // 1. sRGB OutputIntent (covers every DeviceRGB use).
    var iccBytes = b64ToBytes(SRGB_ICC_B64);
    var iccRef = writer.addObject({ '/N': 3 }, iccBytes);
    var oiRef = writer.addObject({
      '/Type': '/OutputIntent',
      '/S': '/GTS_PDFA1',
      '/OutputConditionIdentifier': '(sRGB IEC61966-2.1)',
      '/Info': '(sRGB IEC61966-2.1)',
      '/RegistryName': '(http://www.color.org)',
      '/DestOutputProfile': { ref: iccRef.objNum, gen: 0 }
    });

    // 2. XMP metadata — MUST be uncompressed.
    var xmp = new TextEncoder().encode(xmpPacket(opts));
    var mdRef = writer.addObject({ '/Type': '/Metadata', '/Subtype': '/XML', __kpNoFilter: true }, xmp);

    var catAdditions = {
      '/Metadata': mdRef.objNum + ' 0 R',
      '/OutputIntents': '[' + oiRef.objNum + ' 0 R]'
    };

    // 3. PDF/UA: tag all page content + structure tree + viewer prefs.
    // LIGHT TOUCH when the source already carries a structure tree (Word/
    // Chrome/Skia exports): keep their tagging — it is semantically richer
    // than a flat rebuild — and only add the UA metadata/catalog entries.
    var catStrEarly = getDictStr(catObj) || '';
    var hasSourceTree = /\/StructTreeRoot\s+\d+\s+\d+\s+R/.test(catStrEarly);
    // PDF/A level A ('2A') requires the same logical structure as PDF/UA.
    var needTags = !!opts.pdfua || /A$/i.test(String(opts.pdfa || ''));
    if (needTags && hasSourceTree) {
      catAdditions['/MarkInfo'] = '<</Marked true>>';
      catAdditions['/Lang'] = '(' + (opts.lang || 'en-US') + ')';
      catAdditions['/ViewerPreferences'] = '<</DisplayDocTitle true>>';
      // Repair the source's tagging gaps: artifact-wrap untagged content…
      var ltPageKeys = [];
      writer.objects.forEach(function (obj, key) {
        var ds0 = getDictStr(obj) || '';
        if (/\/Type\s*\/Page[^s]/.test(ds0 + ' ')) ltPageKeys.push(key);
      });
      for (var lpi = 0; lpi < ltPageKeys.length; lpi++) {
        var lpk = ltPageKeys[lpi];
        var lpObj = writer.objects.get(lpk);
        var lds = getDictStr(lpObj);
        if (!lds) continue;
        var lcm = lds.match(/\/Contents\s+(\d+)\s+(\d+)\s+R/);
        var lca = lds.match(/\/Contents\s*\[([\s\S]*?)\]/);
        var lrefs = [];
        if (lca) {
          (lca[1].match(/(\d+)\s+(\d+)\s+R/g) || []).forEach(function (rr) {
            var mm = rr.match(/(\d+)\s+(\d+)/); lrefs.push([+mm[1], +mm[2]]);
          });
        } else if (lcm) lrefs.push([+lcm[1], +lcm[2]]);
        if (!lrefs.length) continue;
        var lfull = '';
        for (var lci = 0; lci < lrefs.length; lci++) {
          var lco = writer.objects.get(lrefs[lci][0] + ' ' + lrefs[lci][1]) || writer.objects.get(lrefs[lci][0] + ' 0');
          if (!lco || !lco.stream) continue;
          if (!lco.dict && typeof lco.dictStr === 'string') { try { lco.dict = writer.parseDict(lco.dictStr); } catch (_) {} }
          if (!lco.dict && typeof lco.raw === 'string') {
            var lrm = lco.raw.match(/<<[\s\S]*?>>/);
            if (lrm) { try { lco.dict = writer.parseDict(lrm[0]); } catch (_) {} }
          }
          var ldata = null;
          try { ldata = await writer.decodeStream(lco); } catch (_) {}
          if (ldata) lfull += (typeof ldata === 'string' ? ldata : new TextDecoder('latin1').decode(ldata)) + '\n';
        }
        if (!lfull.trim()) continue;
        var repaired = artifactizeUntagged(lfull);
        if (repaired === lfull) continue;
        var lNew = writer.addObject({}, new TextEncoder().encode(repaired));
        var lnds = lca
          ? lds.replace(lca[0], '/Contents ' + lNew.objNum + ' 0 R')
          : lds.replace(lcm[0], '/Contents ' + lNew.objNum + ' 0 R');
        setDictStr(writer, lpk, lpObj, lnds);
      }
      // …give alt text to Figure elements that have none…
      writer.objects.forEach(function (obj, key) {
        var ds1 = getDictStr(obj);
        if (!ds1 || !/\/S\s*\/Figure(?![A-Za-z])/.test(ds1)) return;
        if (/\/Alt(?![A-Za-z])/.test(ds1)) return;
        setDictStr(writer, key, obj, spliceIntoDict(ds1, { '/Alt': '(Figure)' }));
      });
      // …and give table header cells a /Scope so their association is
      // determinable (UA 7.5). Column scope is the correct default for the
      // top-row THs that word processors emit.
      writer.objects.forEach(function (obj, key) {
        var ds2 = getDictStr(obj);
        if (!ds2 || !/\/S\s*\/TH(?![A-Za-z])/.test(ds2)) return;
        if (/\/Scope(?![A-Za-z])/.test(ds2)) return;
        var am = /\/A(?![A-Za-z0-9._-])/.exec(ds2);
        if (!am) {
          setDictStr(writer, key, obj, spliceIntoDict(ds2, { '/A': '<</O /Table /Scope /Column>>' }));
        } else {
          var vs = am.index + am[0].length;
          var ve = scanPdfValue(ds2, vs);
          var existing = ds2.slice(vs, ve).trim();
          var inner = existing.charAt(0) === '[' ? existing.slice(1, -1) : existing;
          setDictStr(writer, key, obj,
            ds2.slice(0, am.index) + '/A [' + inner + ' <</O /Table /Scope /Column>>]' + ds2.slice(ve));
        }
      });
    }
    if (needTags && !hasSourceTree) {
      var pageKeys = [];
      writer.objects.forEach(function (obj, key) {
        var ds = getDictStr(obj) || '';
        if (/\/Type\s*\/Page[^s]/.test(ds + ' ')) pageKeys.push(key);
      });
      var structKids = [];
      var parentTreeNums = [];
      var docRef = null;
      var structRootRef = writer.addObject({ '/Type': '/StructTreeRoot' }); // filled below
      docRef = writer.addObject({
        '/Type': '/StructElem', '/S': '/Document',
        '/P': { ref: structRootRef.objNum, gen: 0 },
        '/K': []
      });
      var docKids = [];
      for (var pgi = 0; pgi < pageKeys.length; pgi++) {
        var pk = pageKeys[pgi];
        var pageIndex = pgi;
        var pageObj = writer.objects.get(pk);
        var ds = getDictStr(pageObj);
        if (!ds) continue;
        // resolve /Contents (single ref or array — concatenate)
        var contentRefs = [];
        var cm = ds.match(/\/Contents\s+(\d+)\s+(\d+)\s+R/);
        var ca = ds.match(/\/Contents\s*\[([\s\S]*?)\]/);
        if (ca) {
          var rr = ca[1].match(/(\d+)\s+(\d+)\s+R/g) || [];
          rr.forEach(function (r) { var mm = r.match(/(\d+)\s+(\d+)/); contentRefs.push([+mm[1], +mm[2]]); });
        } else if (cm) contentRefs.push([+cm[1], +cm[2]]);
        if (!contentRefs.length) continue;
        var full = '';
        for (var cri = 0; cri < contentRefs.length; cri++) {
          var r = contentRefs[cri];
          var co = writer.objects.get(r[0] + ' ' + r[1]) || writer.objects.get(r[0] + ' 0');
          if (!co || !co.stream) continue;
          if (!co.dict && typeof co.dictStr === 'string') {
            try { co.dict = writer.parseDict(co.dictStr); } catch (_) {}
          }
          if (!co.dict && typeof co.raw === 'string') {
            var rm = co.raw.match(/<<[\s\S]*?>>/);
            if (rm) { try { co.dict = writer.parseDict(rm[0]); } catch (_) {} }
          }
          var data = null;
          try { data = await writer.decodeStream(co); } catch (_) {}
          if (data) full += (typeof data === 'string' ? data : new TextDecoder('latin1').decode(data)) + '\n';
        }
        if (!full.trim()) continue;
        var tagged = tagContentStream(stripMarkedContent(full), 0);
        var newContent = writer.addObject({}, new TextEncoder().encode(tagged.text));
        // per-page structure elements — one /P per MCID
        var pageStructRefs = [];
        var pageRefMatch = pk.match(/^(\d+)\s+(\d+)$/);
        for (var m2 = 0; m2 < tagged.count; m2++) {
          var pRef = writer.addObject({
            '/Type': '/StructElem', '/S': '/P',
            '/P': { ref: docRef.objNum, gen: 0 },
            '/Pg': { ref: +pageRefMatch[1], gen: +pageRefMatch[2] },
            '/K': m2
          });
          pageStructRefs.push(pRef);
          docKids.push({ ref: pRef.objNum, gen: 0 });
        }
        parentTreeNums.push({ pageIndex: pageIndex, refs: pageStructRefs });
        // page dict: new /Contents, /StructParents, /Tabs
        var nds = spliceIntoDict(ds, {
          '/StructParents': String(pageIndex),
          '/Tabs': '/S'
        });
        // replace Contents with the tagged single stream
        if (ca) nds = nds.replace(ca[0], '/Contents ' + newContent.objNum + ' 0 R');
        else nds = nds.replace(cm[0], '/Contents ' + newContent.objNum + ' 0 R');
        setDictStr(writer, pk, pageObj, nds);
      }
      // ParentTree number tree
      var ptNums = [];
      parentTreeNums.forEach(function (e) {
        var arrRef = writer.addObject({}, null);
        // store array object as raw dictStr-less array — simplest: modify to raw array
        writer.objects.set(arrRef.objNum + ' 0', {
          num: arrRef.objNum, gen: 0, dict: null, stream: null, raw: null,
          dictStr: '[' + e.refs.map(function (r) { return r.objNum + ' 0 R'; }).join(' ') + ']'
        });
        writer.modifiedObjects.add(arrRef.objNum + ' 0');
        ptNums.push(e.pageIndex + ' ' + arrRef.objNum + ' 0 R');
      });
      var parentTreeRef = writer.addObject({ '/Nums': '[' + ptNums.join(' ') + ']' });
      writer.modifyObject(docRef.objNum, 0, {
        '/Type': '/StructElem', '/S': '/Document',
        '/P': { ref: structRootRef.objNum, gen: 0 },
        '/K': docKids
      });
      writer.modifyObject(structRootRef.objNum, 0, {
        '/Type': '/StructTreeRoot',
        '/K': { ref: docRef.objNum, gen: 0 },
        '/ParentTree': { ref: parentTreeRef.objNum, gen: 0 },
        '/ParentTreeNextKey': parentTreeNums.length
      });
      catAdditions['/StructTreeRoot'] = structRootRef.objNum + ' 0 R';
      catAdditions['/MarkInfo'] = '<</Marked true>>';
      catAdditions['/Lang'] = '(' + (opts.lang || 'en-US') + ')';
      catAdditions['/ViewerPreferences'] = '<</DisplayDocTitle true>>';
    }

    // 4. Catalog updates.
    var catStr = getDictStr(catObj);
    if (catStr) {
      setDictStr(writer, catKey, catObj, spliceIntoDict(catStr, catAdditions));
    } else if (catObj.dict) {
      catObj.dict['/Metadata'] = { ref: mdRef.objNum, gen: 0 };
      catObj.dict['/OutputIntents'] = [{ ref: oiRef.objNum, gen: 0 }];
      writer.modifiedObjects.add(catKey);
    }

    // 5. Trailer /ID.
    writer.fileID = [fileIdHex(bytes, 1), fileIdHex(bytes, 2)];

    return writer.build();
  }

  // Protect-pane toggles: PDF/A (archival) and PDF/UA (accessible) apply as a
  // finishing pass on the next save (see runSave in main-viewer-ui.js).
  function bindArchivalControls() {
    document.querySelectorAll('[data-pdf-action="toggle-pdfa"], [data-pdf-action="toggle-pdfua"]').forEach(function (el) {
      if (el.dataset.kpArchBound === '1') return;
      el.dataset.kpArchBound = '1';
      el.addEventListener('click', function (ev) {
        ev.preventDefault();
        var isUa = el.dataset.pdfAction === 'toggle-pdfua';
        if (isUa) {
          window.__KEYPDF_PDFUA = !window.__KEYPDF_PDFUA;
        } else {
          // PDF/A cycles through its conformance levels:
          //   off -> 2B (visual) -> 2U (unicode) -> 2A (tagged) -> off
          var order = [false, '2B', '2U', '2A'];
          var cur = order.indexOf(window.__KEYPDF_PDFA || false);
          window.__KEYPDF_PDFA = order[(cur + 1) % order.length];
        }
        var on = isUa ? !!window.__KEYPDF_PDFUA : !!window.__KEYPDF_PDFA;
        var levelText = isUa ? 'PDF/UA' : (window.__KEYPDF_PDFA ? 'PDF/A-' + String(window.__KEYPDF_PDFA).toLowerCase() : 'PDF/A');
        document.querySelectorAll('[data-pdf-action="' + el.dataset.pdfAction + '"]').forEach(function (peer) {
          peer.classList.toggle('active', on);
          var lbl = peer.querySelector('span');
          if (lbl) lbl.textContent = levelText;
          peer.title = on
            ? (isUa ? 'PDF/UA-1 accessibility will be applied on save — click to cancel'
                    : levelText.toUpperCase() + ' archival will be applied on save — click to change level')
            : (isUa ? 'Make Accessible (PDF/UA-1)' : 'Make Archival (PDF/A: click cycles 2b / 2u / 2a)');
        });
        if (on) {
          var saveBtn = document.getElementById('savePdfBtn');
          if (saveBtn) saveBtn.style.display = '';
          window.__pdfHasUnsavedStructuralChanges = true;
        }
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindArchivalControls);
  else bindArchivalControls();

  window.__pdfArchival = {
    makeArchival: makeArchival,
    __tagContentStream: tagContentStream,
    __artifactizeUntagged: artifactizeUntagged,
    __readTtfMetrics: readTtfMetrics,
    __rebuildSymbolCmap: rebuildSymbolCmap
  };
})();
