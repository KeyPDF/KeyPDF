"use strict";
// CFF standard strings and predefined charsets are STANDARD DATA from the Adobe
// Compact Font Format specification (Technical Note #5176) — Appendix A "Standard
// Strings" and Appendix C "Predefined Charsets". A fixed part of the CFF standard,
// transcribed from the Adobe spec (the same authoritative source every CFF
// implementation shares) — not taken from any third-party library.
const MAIN_CFF_STANDARD_STRINGS = [
  ".notdef", "space", "exclam", "quotedbl", "numbersign", "dollar", "percent", "ampersand", "quoteright", "parenleft", "parenright", "asterisk", "plus", "comma", "hyphen", "period", "slash", "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "colon", "semicolon", "less", "equal", "greater", "question", "at", "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "bracketleft", "backslash", "bracketright", "asciicircum", "underscore", "quoteleft", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "braceleft", "bar", "braceright", "asciitilde", "exclamdown", "cent", "sterling", "fraction", "yen", "florin", "section", "currency", "quotesingle", "quotedblleft", "guillemotleft", "guilsinglleft", "guilsinglright", "fi", "fl", "endash", "dagger", "daggerdbl", "periodcentered", "paragraph", "bullet", "quotesinglbase", "quotedblbase", "quotedblright", "guillemotright", "ellipsis", "perthousand", "questiondown", "grave", "acute", "circumflex", "tilde", "macron", "breve", "dotaccent", "dieresis", "ring", "cedilla", "hungarumlaut", "ogonek", "caron", "emdash", "AE", "ordfeminine", "Lslash", "Oslash", "OE", "ordmasculine", "ae", "dotlessi", "lslash", "oslash", "oe", "germandbls", "onesuperior", "logicalnot", "mu", "trademark", "Eth", "onehalf", "plusminus", "Thorn", "onequarter", "divide", "brokenbar", "degree", "thorn", "threequarters", "twosuperior", "registered", "minus", "eth", "multiply", "threesuperior", "copyright", "Aacute", "Acircumflex", "Adieresis", "Agrave", "Aring", "Atilde", "Ccedilla", "Eacute", "Ecircumflex", "Edieresis", "Egrave", "Iacute", "Icircumflex", "Idieresis", "Igrave", "Ntilde", "Oacute", "Ocircumflex", "Odieresis", "Ograve", "Otilde", "Scaron", "Uacute", "Ucircumflex", "Udieresis", "Ugrave", "Yacute", "Ydieresis", "Zcaron", "aacute", "acircumflex", "adieresis", "agrave", "aring", "atilde", "ccedilla", "eacute", "ecircumflex", "edieresis", "egrave", "iacute", "icircumflex", "idieresis", "igrave", "ntilde", "oacute", "ocircumflex", "odieresis", "ograve", "otilde", "scaron", "uacute", "ucircumflex", "udieresis", "ugrave", "yacute", "ydieresis", "zcaron", "exclamsmall", "Hungarumlautsmall", "dollaroldstyle", "dollarsuperior", "ampersandsmall", "Acutesmall", "parenleftsuperior", "parenrightsuperior", "twodotenleader", "onedotenleader", "zerooldstyle", "oneoldstyle", "twooldstyle", "threeoldstyle", "fouroldstyle", "fiveoldstyle", "sixoldstyle", "sevenoldstyle", "eightoldstyle", "nineoldstyle", "commasuperior", "threequartersemdash", "periodsuperior", "questionsmall", "asuperior", "bsuperior", "centsuperior", "dsuperior", "esuperior", "isuperior", "lsuperior", "msuperior", "nsuperior", "osuperior", "rsuperior", "ssuperior", "tsuperior", "ff", "ffi", "ffl", "parenleftinferior", "parenrightinferior", "Circumflexsmall", "hyphensuperior", "Gravesmall", "Asmall", "Bsmall", "Csmall", "Dsmall", "Esmall", "Fsmall", "Gsmall", "Hsmall", "Ismall", "Jsmall", "Ksmall", "Lsmall", "Msmall", "Nsmall", "Osmall", "Psmall", "Qsmall", "Rsmall", "Ssmall", "Tsmall", "Usmall", "Vsmall", "Wsmall", "Xsmall", "Ysmall", "Zsmall", "colonmonetary", "onefitted", "rupiah", "Tildesmall", "exclamdownsmall", "centoldstyle", "Lslashsmall", "Scaronsmall", "Zcaronsmall", "Dieresissmall", "Brevesmall", "Caronsmall", "Dotaccentsmall", "Macronsmall", "figuredash", "hypheninferior", "Ogoneksmall", "Ringsmall", "Cedillasmall", "questiondownsmall", "oneeighth", "threeeighths", "fiveeighths", "seveneighths", "onethird", "twothirds", "zerosuperior", "foursuperior", "fivesuperior", "sixsuperior", "sevensuperior", "eightsuperior", "ninesuperior", "zeroinferior", "oneinferior", "twoinferior", "threeinferior", "fourinferior", "fiveinferior", "sixinferior", "seveninferior", "eightinferior", "nineinferior", "centinferior", "dollarinferior", "periodinferior", "commainferior", "Agravesmall", "Aacutesmall", "Acircumflexsmall", "Atildesmall", "Adieresissmall", "Aringsmall", "AEsmall", "Ccedillasmall", "Egravesmall", "Eacutesmall", "Ecircumflexsmall", "Edieresissmall", "Igravesmall", "Iacutesmall", "Icircumflexsmall", "Idieresissmall", "Ethsmall", "Ntildesmall", "Ogravesmall", "Oacutesmall", "Ocircumflexsmall", "Otildesmall", "Odieresissmall", "OEsmall", "Oslashsmall", "Ugravesmall", "Uacutesmall", "Ucircumflexsmall", "Udieresissmall", "Yacutesmall", "Thornsmall", "Ydieresissmall", "001.000", "001.001", "001.002", "001.003", "Black", "Bold", "Book", "Light", "Medium", "Regular", "Roman", "Semibold"
];
const MAIN_CFF_ISO_ADOBE_CHARSET = [
  ".notdef", "space", "exclam", "quotedbl", "numbersign", "dollar", "percent", "ampersand", "quoteright", "parenleft", "parenright", "asterisk", "plus", "comma", "hyphen", "period", "slash", "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "colon", "semicolon", "less", "equal", "greater", "question", "at", "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z", "bracketleft", "backslash", "bracketright", "asciicircum", "underscore", "quoteleft", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z", "braceleft", "bar", "braceright", "asciitilde", "exclamdown", "cent", "sterling", "fraction", "yen", "florin", "section", "currency", "quotesingle", "quotedblleft", "guillemotleft", "guilsinglleft", "guilsinglright", "fi", "fl", "endash", "dagger", "daggerdbl", "periodcentered", "paragraph", "bullet", "quotesinglbase", "quotedblbase", "quotedblright", "guillemotright", "ellipsis", "perthousand", "questiondown", "grave", "acute", "circumflex", "tilde", "macron", "breve", "dotaccent", "dieresis", "ring", "cedilla", "hungarumlaut", "ogonek", "caron", "emdash", "AE", "ordfeminine", "Lslash", "Oslash", "OE", "ordmasculine", "ae", "dotlessi", "lslash", "oslash", "oe", "germandbls", "onesuperior", "logicalnot", "mu", "trademark", "Eth", "onehalf", "plusminus", "Thorn", "onequarter", "divide", "brokenbar", "degree", "thorn", "threequarters", "twosuperior", "registered", "minus", "eth", "multiply", "threesuperior", "copyright", "Aacute", "Acircumflex", "Adieresis", "Agrave", "Aring", "Atilde", "Ccedilla", "Eacute", "Ecircumflex", "Edieresis", "Egrave", "Iacute", "Icircumflex", "Idieresis", "Igrave", "Ntilde", "Oacute", "Ocircumflex", "Odieresis", "Ograve", "Otilde", "Scaron", "Uacute", "Ucircumflex", "Udieresis", "Ugrave", "Yacute", "Ydieresis", "Zcaron", "aacute", "acircumflex", "adieresis", "agrave", "aring", "atilde", "ccedilla", "eacute", "ecircumflex", "edieresis", "egrave", "iacute", "icircumflex", "idieresis", "igrave", "ntilde", "oacute", "ocircumflex", "odieresis", "ograve", "otilde", "scaron", "uacute", "ucircumflex", "udieresis", "ugrave", "yacute", "ydieresis", "zcaron"
];
const MAIN_CFF_EXPERT_CHARSET = [
  ".notdef", "space", "exclamsmall", "Hungarumlautsmall", "dollaroldstyle", "dollarsuperior", "ampersandsmall", "Acutesmall", "parenleftsuperior", "parenrightsuperior", "twodotenleader", "onedotenleader", "comma", "hyphen", "period", "fraction", "zerooldstyle", "oneoldstyle", "twooldstyle", "threeoldstyle", "fouroldstyle", "fiveoldstyle", "sixoldstyle", "sevenoldstyle", "eightoldstyle", "nineoldstyle", "colon", "semicolon", "commasuperior", "threequartersemdash", "periodsuperior", "questionsmall", "asuperior", "bsuperior", "centsuperior", "dsuperior", "esuperior", "isuperior", "lsuperior", "msuperior", "nsuperior", "osuperior", "rsuperior", "ssuperior", "tsuperior", "ff", "fi", "fl", "ffi", "ffl", "parenleftinferior", "parenrightinferior", "Circumflexsmall", "hyphensuperior", "Gravesmall", "Asmall", "Bsmall", "Csmall", "Dsmall", "Esmall", "Fsmall", "Gsmall", "Hsmall", "Ismall", "Jsmall", "Ksmall", "Lsmall", "Msmall", "Nsmall", "Osmall", "Psmall", "Qsmall", "Rsmall", "Ssmall", "Tsmall", "Usmall", "Vsmall", "Wsmall", "Xsmall", "Ysmall", "Zsmall", "colonmonetary", "onefitted", "rupiah", "Tildesmall", "exclamdownsmall", "centoldstyle", "Lslashsmall", "Scaronsmall", "Zcaronsmall", "Dieresissmall", "Brevesmall", "Caronsmall", "Dotaccentsmall", "Macronsmall", "figuredash", "hypheninferior", "Ogoneksmall", "Ringsmall", "Cedillasmall", "onequarter", "onehalf", "threequarters", "questiondownsmall", "oneeighth", "threeeighths", "fiveeighths", "seveneighths", "onethird", "twothirds", "zerosuperior", "onesuperior", "twosuperior", "threesuperior", "foursuperior", "fivesuperior", "sixsuperior", "sevensuperior", "eightsuperior", "ninesuperior", "zeroinferior", "oneinferior", "twoinferior", "threeinferior", "fourinferior", "fiveinferior", "sixinferior", "seveninferior", "eightinferior", "nineinferior", "centinferior", "dollarinferior", "periodinferior", "commainferior", "Agravesmall", "Aacutesmall", "Acircumflexsmall", "Atildesmall", "Adieresissmall", "Aringsmall", "AEsmall", "Ccedillasmall", "Egravesmall", "Eacutesmall", "Ecircumflexsmall", "Edieresissmall", "Igravesmall", "Iacutesmall", "Icircumflexsmall", "Idieresissmall", "Ethsmall", "Ntildesmall", "Ogravesmall", "Oacutesmall", "Ocircumflexsmall", "Otildesmall", "Odieresissmall", "OEsmall", "Oslashsmall", "Ugravesmall", "Uacutesmall", "Ucircumflexsmall", "Udieresissmall", "Yacutesmall", "Thornsmall", "Ydieresissmall"
];
const MAIN_CFF_EXPERT_SUBSET_CHARSET = [
  ".notdef", "space", "dollaroldstyle", "dollarsuperior", "parenleftsuperior", "parenrightsuperior", "twodotenleader", "onedotenleader", "comma", "hyphen", "period", "fraction", "zerooldstyle", "oneoldstyle", "twooldstyle", "threeoldstyle", "fouroldstyle", "fiveoldstyle", "sixoldstyle", "sevenoldstyle", "eightoldstyle", "nineoldstyle", "colon", "semicolon", "commasuperior", "threequartersemdash", "periodsuperior", "asuperior", "bsuperior", "centsuperior", "dsuperior", "esuperior", "isuperior", "lsuperior", "msuperior", "nsuperior", "osuperior", "rsuperior", "ssuperior", "tsuperior", "ff", "fi", "fl", "ffi", "ffl", "parenleftinferior", "parenrightinferior", "hyphensuperior", "colonmonetary", "onefitted", "rupiah", "centoldstyle", "figuredash", "hypheninferior", "onequarter", "onehalf", "threequarters", "oneeighth", "threeeighths", "fiveeighths", "seveneighths", "onethird", "twothirds", "zerosuperior", "onesuperior", "twosuperior", "threesuperior", "foursuperior", "fivesuperior", "sixsuperior", "sevensuperior", "eightsuperior", "ninesuperior", "zeroinferior", "oneinferior", "twoinferior", "threeinferior", "fourinferior", "fiveinferior", "sixinferior", "seveninferior", "eightinferior", "nineinferior", "centinferior", "dollarinferior", "periodinferior", "commainferior"
];

const __CFF_TABLES = {
  STANDARD_STRINGS: MAIN_CFF_STANDARD_STRINGS,
  ISO_ADOBE_CHARSET: MAIN_CFF_ISO_ADOBE_CHARSET,
  EXPERT_CHARSET: MAIN_CFF_EXPERT_CHARSET,
  EXPERT_SUBSET_CHARSET: MAIN_CFF_EXPERT_SUBSET_CHARSET
};

// MD5 constants (sine-derived table) used by legacy security handler
const SECURITY_MD5_T = [
  -680876936, -389564586, 606105819, -1044525330, -176418897, 1200080426, -1473231341, -45705983, 1770035416, -1958414417, -42063, -1990404162, 1804603682, -40341101, -1502002290, 1236535329,
  -165796510, -1069501632, 643717713, -373897302, -701558691, 38016083, -660478335, -405537848, 568446438, -1019803690, -187363961, 1163531501, -1444681467, -51403784, 1735328473, -1926607734,
  -378558, -2022574463, 1839030562, -35309556, -1530992060, 1272893353, -155497632, -1094730640, 681279174, -358537222, -722521979, 76029189, -640364487, -421815835, 530742520, -995338651,
  -198630844, 1126891415, -1416354905, -57434055, 1700485571, -1894986606, -1051523, -2054922799, 1873313359, -30611744, -1560198380, 1309151649, -145523070, -1120210379, 718787259, -343485551
];

function securityMd5Bytes(input) {
  function toBytes(s) {
    if (s instanceof Uint8Array)
      return s;
    if (typeof s === 'string') {
      const u8 = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++)
        u8[i] = s.charCodeAt(i) & 255;
      return u8;
    }
    return new Uint8Array(0);
  }
  const x = (function (u8) {
    const len = u8.length;
    const n = ((len + 8) >>> 6 << 4) + 16;
    const out = new Uint32Array(n);
    for (let i = 0; i < len; i++)
      out[i >> 2] |= u8[i] << ((i % 4) << 3);
    out[len >> 2] |= 0x80 << ((len % 4) << 3);
    out[n - 2] = len << 3;
    out[n - 1] = (len >>> 29);
    return out;
  })(toBytes(input));
  let a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
  function ff(a, b, c, d, x, s, t) { a = a + ((b & c) | (~b & d)) + x + t; return ((a << s) | (a >>> (32 - s))) + b; }
  function gg(a, b, c, d, x, s, t) { a = a + ((b & d) | (c & ~d)) + x + t; return ((a << s) | (a >>> (32 - s))) + b; }
  function hh(a, b, c, d, x, s, t) { a = a + (b ^ c ^ d) + x + t; return ((a << s) | (a >>> (32 - s))) + b; }
  function ii(a, b, c, d, x, s, t) { a = a + (c ^ (b | ~d)) + x + t; return ((a << s) | (a >>> (32 - s))) + b; }
  const T = SECURITY_MD5_T;
  for (let i = 0; i < x.length; i += 16) {
    let oa = a, ob = b, oc = c, od = d;
    a = ff(a, b, c, d, x[i + 0], 7, T[0]);
    d = ff(d, a, b, c, x[i + 1], 12, T[1]);
    c = ff(c, d, a, b, x[i + 2], 17, T[2]);
    b = ff(b, c, d, a, x[i + 3], 22, T[3]);
    a = ff(a, b, c, d, x[i + 4], 7, T[4]);
    d = ff(d, a, b, c, x[i + 5], 12, T[5]);
    c = ff(c, d, a, b, x[i + 6], 17, T[6]);
    b = ff(b, c, d, a, x[i + 7], 22, T[7]);
    a = ff(a, b, c, d, x[i + 8], 7, T[8]);
    d = ff(d, a, b, c, x[i + 9], 12, T[9]);
    c = ff(c, d, a, b, x[i + 10], 17, T[10]);
    b = ff(b, c, d, a, x[i + 11], 22, T[11]);
    a = ff(a, b, c, d, x[i + 12], 7, T[12]);
    d = ff(d, a, b, c, x[i + 13], 12, T[13]);
    c = ff(c, d, a, b, x[i + 14], 17, T[14]);
    b = ff(b, c, d, a, x[i + 15], 22, T[15]);
    a = gg(a, b, c, d, x[i + 1], 5, T[16]);
    d = gg(d, a, b, c, x[i + 6], 9, T[17]);
    c = gg(c, d, a, b, x[i + 11], 14, T[18]);
    b = gg(b, c, d, a, x[i + 0], 20, T[19]);
    a = gg(a, b, c, d, x[i + 5], 5, T[20]);
    d = gg(d, a, b, c, x[i + 10], 9, T[21]);
    c = gg(c, d, a, b, x[i + 15], 14, T[22]);
    b = gg(b, c, d, a, x[i + 4], 20, T[23]);
    a = gg(a, b, c, d, x[i + 9], 5, T[24]);
    d = gg(d, a, b, c, x[i + 14], 9, T[25]);
    c = gg(c, d, a, b, x[i + 3], 14, T[26]);
    b = gg(b, c, d, a, x[i + 8], 20, T[27]);
    a = gg(a, b, c, d, x[i + 13], 5, T[28]);
    d = gg(d, a, b, c, x[i + 2], 9, T[29]);
    c = gg(c, d, a, b, x[i + 7], 14, T[30]);
    b = gg(b, c, d, a, x[i + 12], 20, T[31]);
    a = hh(a, b, c, d, x[i + 5], 4, T[32]);
    d = hh(d, a, b, c, x[i + 8], 11, T[33]);
    c = hh(c, d, a, b, x[i + 11], 16, T[34]);
    b = hh(b, c, d, a, x[i + 14], 23, T[35]);
    a = hh(a, b, c, d, x[i + 1], 4, T[36]);
    d = hh(d, a, b, c, x[i + 4], 11, T[37]);
    c = hh(c, d, a, b, x[i + 7], 16, T[38]);
    b = hh(b, c, d, a, x[i + 10], 23, T[39]);
    a = hh(a, b, c, d, x[i + 13], 4, T[40]);
    d = hh(d, a, b, c, x[i + 0], 11, T[41]);
    c = hh(c, d, a, b, x[i + 3], 16, T[42]);
    b = hh(b, c, d, a, x[i + 6], 23, T[43]);
    a = hh(a, b, c, d, x[i + 9], 4, T[44]);
    d = hh(d, a, b, c, x[i + 12], 11, T[45]);
    c = hh(c, d, a, b, x[i + 15], 16, T[46]);
    b = hh(b, c, d, a, x[i + 2], 23, T[47]);
    a = ii(a, b, c, d, x[i + 0], 6, T[48]);
    d = ii(d, a, b, c, x[i + 7], 10, T[49]);
    c = ii(c, d, a, b, x[i + 14], 15, T[50]);
    b = ii(b, c, d, a, x[i + 5], 21, T[51]);
    a = ii(a, b, c, d, x[i + 12], 6, T[52]);
    d = ii(d, a, b, c, x[i + 3], 10, T[53]);
    c = ii(c, d, a, b, x[i + 10], 15, T[54]);
    b = ii(b, c, d, a, x[i + 1], 21, T[55]);
    a = ii(a, b, c, d, x[i + 8], 6, T[56]);
    d = ii(d, a, b, c, x[i + 15], 10, T[57]);
    c = ii(c, d, a, b, x[i + 6], 15, T[58]);
    b = ii(b, c, d, a, x[i + 13], 21, T[59]);
    // Final four MD5 round-4 operations (RFC 1321). Omitting these produced a
    // non-MD5 digest and made every Standard-security password/key check fail.
    a = ii(a, b, c, d, x[i + 4], 6, T[60]);
    d = ii(d, a, b, c, x[i + 11], 10, T[61]);
    c = ii(c, d, a, b, x[i + 2], 15, T[62]);
    b = ii(b, c, d, a, x[i + 9], 21, T[63]);
    a = (a + oa) | 0;
    b = (b + ob) | 0;
    c = (c + oc) | 0;
    d = (d + od) | 0;
  }
  const out = new Uint8Array(16);
  const arr = [a, b, c, d];
  for (let i = 0; i < 4; i++) {
    const v = arr[i];
    out[i * 4] = v & 255;
    out[i * 4 + 1] = (v >>> 8) & 255;
    out[i * 4 + 2] = (v >>> 16) & 255;
    out[i * 4 + 3] = (v >>> 24) & 255;
  }
  return out;
}

const CHARSTRING_OPERATOR_MAP = {
  1: 'hstem', 3: 'vstem', 4: 'vmoveto', 5: 'rlineto', 6: 'hlineto', 7: 'vlineto',
  8: 'rrcurveto', 9: 'closepath', 10: 'callsubr', 11: 'return', 13: 'hsbw',
  14: 'endchar', 18: 'hstemhm', 19: 'hintmask', 20: 'cntrmask', 21: 'rmoveto',
  22: 'hmoveto', 23: 'vstemhm', 24: 'rcurveline', 25: 'rlinecurve',
  26: 'vvcurveto', 27: 'hhcurveto', 28: 'shortint', 29: 'callgsubr',
  30: 'vhcurveto', 31: 'hvcurveto'
};

const CHARSTRING_ESCAPE_MAP = {
  0: 'dotsection', 1: 'vstem3', 2: 'hstem3', 6: 'seac', 7: 'sbw',
  12: 'div', 16: 'callothersubr', 17: 'pop', 33: 'setcurrentpoint',
  34: 'hflex', 35: 'flex', 36: 'hflex1', 37: 'flex1'
};

const STANDARD_ADOBE_FONT_PATHS = {
  'Times-Roman': 'basettffonts/serif/Tinos-Regular.ttf',
  'Times-Bold': 'basettffonts/serif/Tinos-Bold.ttf',
  'Times-Italic': 'basettffonts/serif/Tinos-Italic.ttf',
  'Times-BoldItalic': 'basettffonts/serif/Tinos-BoldItalic.ttf',
  'Helvetica': 'basettffonts/sans/Arimo-Regular.ttf',
  'Helvetica-Bold': 'basettffonts/sans/Arimo-Bold.ttf',
  'Helvetica-Oblique': 'basettffonts/sans/Arimo-Italic.ttf',
  'Helvetica-BoldOblique': 'basettffonts/sans/Arimo-BoldItalic.ttf',
  'Courier': 'basettffonts/mono/CourierPrime-Regular.ttf',
  'Courier-Bold': 'basettffonts/mono/CourierPrime-Bold.ttf',
  'Courier-Oblique': 'basettffonts/mono/CourierPrime-Italic.ttf',
  'Courier-BoldOblique': 'basettffonts/mono/CourierPrime-BoldItalic.ttf',
  'CMR6': 'basettffonts/tex/CMR6.otf',
  'CMR8': 'basettffonts/tex/CMR8.otf',
  'CMR9': 'basettffonts/tex/CMR9.otf',
  'CMSY6': 'basettffonts/tex/CMSY6.otf',
  'CMSY7': 'basettffonts/tex/CMSY7.otf',
  'CMSY8': 'basettffonts/tex/CMSY8.otf',
  'CMSY9': 'basettffonts/tex/CMSY9.otf',
  'CMMI6': 'basettffonts/tex/CMMI6.otf',
  'CMMI9': 'basettffonts/tex/CMMI9.otf',
  'CMTT9': 'basettffonts/tex/CMTT9.otf',
  'Symbol': 'basettffonts/symbol/LeviSymbol-Regular.ttf',
  'ZapfDingbats': 'basettffonts/symbol/D050000L.pfa'
};

const ZAPF_DINGBATS_MAP = [
  "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
  "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
  " ", "✁", "✂", "✃", "✄", "☎", "✆", "✇", "✈", "✉", "☛", "☞", "✌", "✍", "✎", "✏",
  "✐", "✑", "✒", "✓", "✔", "✕", "✖", "✗", "✘", "✙", "✚", "✛", "✜", "✝", "✞", "✟",
  "✠", "✡", "✢", "✣", "✤", "✥", "✦", "✧", "★", "✩", "✪", "✫", "✬", "✭", "✮", "✯",
  "✰", "✱", "✲", "✳", "✴", "✵", "✶", "✷", "✸", "✹", "✺", "✻", "✼", "✽", "✾", "✿",
  "❀", "❁", "❂", "❃", "❄", "❅", "❆", "❇", "❈", "❉", "❊", "❋", "●", "❍", "■", "❏",
  "❐", "❑", "❒", "▲", "▼", "◆", "❖", "◗", "❘", "❙", "❚", "❛", "❜", "❝", "❞", "",
  "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
  "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "",
  "", "", "", "❡", "❢", "❣", "❤", "❥", "❦", "❧", "♣", "♦", "♥", "♠", "①", "②",
  "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "❶", "❷", "❸", "❹", "❺", "❻", "❼", "❽",
  "❾", "❿", "➀", "➁", "➂", "➃", "➄", "➅", "➆", "➇", "➈", "➉", "➊", "➋", "➌", "➍",
  "➎", "➏", "➐", "➑", "➒", "➓", "➔", "→", "↔", "↕", "➘", "➙", "➚", "➛", "➜", "➝",
  "➞", "➟", "➠", "➡", "➢", "➣", "➤", "➥", "➦", "➧", "➨", "➩", "➪", "➫", "➬", "➭",
  "➮", "➯", "", "➱", "➲", "➳", "➴", "➵", "➶", "➷", "➸", "➹", "➺", "➻", "➼", "➽",
  "➾", ""
];

const TYPE1_CHAR_NAME_MAP = {
  ' ': 'space', '!': 'exclam', '"': 'quotedbl', '#': 'numbersign', '$': 'dollar', '%': 'percent', '&': 'ampersand', '\'': 'quotesingle',
  '(': 'parenleft', ')': 'parenright', '*': 'asterisk', '+': 'plus', ',': 'comma', '-': 'hyphen', '.': 'period', '/': 'slash',
  ':': 'colon', ';': 'semicolon', '<': 'less', '=': 'equal', '>': 'greater', '?': 'question', '@': 'at', '[': 'bracketleft',
  '\\': 'backslash', ']': 'bracketright', '^': 'asciicircum', '_': 'underscore', '`': 'grave', '{': 'braceleft', '|': 'bar',
  '}': 'braceright', '~': 'asciitilde',
  '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four', '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine'
};

if (typeof globalThis !== 'undefined') {
  globalThis.__CFF_TABLES = __CFF_TABLES;
  globalThis.__SECURITY_TABLES = {
    MD5_T: SECURITY_MD5_T,
    md5Bytes: securityMd5Bytes
  };
  globalThis.__CFF_CHARSTRING_TABLES = {
    CHARSTRING_OPERATOR_MAP,
    CHARSTRING_ESCAPE_MAP
  };
  globalThis.__PDF_MAIN_TABLES = {
    STANDARD_ADOBE_FONT_PATHS,
    ZAPF_DINGBATS_MAP,
    TYPE1_CHAR_NAME_MAP
  };
}
