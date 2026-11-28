'use strict';
// Code-point tables for the subset of characters exercised by the suite.
// Each map is { unicodeChar -> byteCode } for a given PDF text encoding, so the
// generator can turn a human string into the correct bytes for that encoding.
// expectedText (what an editor should recover) is always the human string;
// only the on-the-wire bytes differ between encodings.

// Basic ASCII (0x20..0x7e) is identical across WinAnsi/MacRoman/Standard, so we
// only enumerate the "interesting" high characters here and fall back to
// charCodeAt for plain ASCII.

const WINANSI_HIGH = {
  'é': 0xe9, // é eacute
  'ï': 0xef, // ï idieresis
  '“': 0x93, // " quotedblleft
  '”': 0x94, // " quotedblright
  '–': 0x96, // – endash
  '—': 0x97, // — emdash
  '•': 0x95, // • bullet
  '©': 0xa9, // © copyright
  '…': 0x85, // … ellipsis
  '€': 0x80, // € euro
  '™': 0x99, // ™ trademark
};

const MACROMAN_HIGH = {
  'é': 0x8e,
  'ï': 0x95,
  '“': 0xd2,
  '”': 0xd3,
  '–': 0xd0,
  '—': 0xd1,
  '•': 0xa5,
  '©': 0xa9,
  '…': 0xc9,
  '™': 0xaa,
};

const STANDARD_HIGH = {
  '‘': 0x60, // ' quoteleft
  '’': 0x27, // ' quoteright
  'ﬁ': 0xae, // fi ligature
  'ﬂ': 0xaf, // fl ligature
  '•': 0xb7, // • bullet
  '–': 0xb1, // – endash
  '—': 0xd0, // — emdash
  '…': 0xbc, // … ellipsis
  '“': 0xaa, // "
  '”': 0xba, // "
  'Æ': 0xe1, // AE
  'æ': 0xf1, // ae
};

// Symbol font built-in encoding: ASCII code -> rendered glyph (Greek/math).
const SYMBOL_CODE_TO_UNICODE = {
  0x61: 'α', // a -> alpha
  0x62: 'β', // b -> beta
  0x67: 'γ', // g -> gamma
  0x6c: 'λ', // l -> lambda
  0x6d: 'μ', // m -> mu
  0x70: 'π', // p -> pi
  0x53: 'Σ', // S -> Sigma
  0x57: 'Ω', // W -> Omega
  0x20: ' ',
};

// ZapfDingbats built-in encoding: a few well-known dingbats.
const ZAPF_CODE_TO_UNICODE = {
  0x34: '✔', // 4 -> heavy check mark
  0x38: '✘', // 8 -> heavy ballot X
  0x6c: '●', // l -> black circle
  0x6e: '■', // n -> black square
  0x73: '♠', // s -> spade
  0x20: ' ',
};

// Glyph name -> unicode, for /Differences arrays and Type3 ToUnicode.
const GLYPH_TO_UNICODE = {
  bullet: '•',
  eacute: 'é',
  copyright: '©',
  trademark: '™',
  euro: '€',
  emdash: '—',
  endash: '–',
  ellipsis: '…',
};

// Encode a human string into bytes for a simple-font encoding.
// highMap supplies codes for non-ASCII characters; ASCII passes through.
function encodeSimple(text, highMap) {
  const bytes = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) {
      bytes.push(code);
    } else if (highMap[ch] !== undefined) {
      bytes.push(highMap[ch]);
    } else {
      throw new Error(`Character ${JSON.stringify(ch)} (U+${code.toString(16)}) not in encoding`);
    }
  }
  return bytes;
}

module.exports = {
  WINANSI_HIGH,
  MACROMAN_HIGH,
  STANDARD_HIGH,
  SYMBOL_CODE_TO_UNICODE,
  ZAPF_CODE_TO_UNICODE,
  GLYPH_TO_UNICODE,
  encodeSimple,
};
