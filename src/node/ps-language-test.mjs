// Run: node --test src/node/ps-language-test.mjs
// Optional PS_IMPORTER points at a baseline implementation for before/after checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { PNG } from 'pngjs';
import { deflateSync } from 'node:zlib';
const require = createRequire(import.meta.url);
const { postscriptToPdfBytes: convert } = require(process.env.PS_IMPORTER || '../../dist/editor/import/postscript.js');
const header = '%!PS\n<< /PageSize [64 64] >> setpagedevice\n';
const assertions = {
  'dictionary copy': '<< /x 42 >> 3 dict copy /x get 42 eq',
  'array copy': '[7 8] 4 array copy dup length 2 eq exch 1 get 8 eq and',
  'string copy': '(abc) 8 string copy (abc) eq',
  'string allocation': '8 string length 8 eq',
  'string put': '/s (abc) def s 1 90 put s (aZc) eq',
  'string putinterval': '/s (abcdef) def s 2 (XY) putinterval s (abXYef) eq',
  'shared string interval': '/s (abc) def s 1 2 getinterval 0 90 put s (aZc) eq',
  'shared array interval': '/a [1 2 3] def a 1 2 getinterval 0 9 put a 1 get 9 eq',
  'overlapping interval copy': '/a [1 2 3 4] def a 1 a 0 3 getinterval putinterval a 3 get 3 eq',
  'astore preserves aliases': '/a 2 array def 7 8 a astore pop a 0 get 7 eq',
  'cvs writes destination': '/s 4 string def 123 s cvs pop s 0 3 getinterval (123) eq',
  'cvrs writes destination': '/s 4 string def 255 16 s cvrs pop s 0 2 getinterval (FF) eq',
  'store searches dictionaries': '/x 1 def 2 dict begin /x 9 store end x 9 eq',
  'bind captures operators': '/p {add} bind def /add {sub} def 5 2 p 7 eq',
  'exec operator object': '2 3 /add load exec 5 eq',
  'exec string': '(2 3 add) cvx exec 5 eq',
  'binary int32 big endian': '\x84\xff\xff\xff\xd6 -42 eq',
  'binary int32 little endian': '\x85\xd6\xff\xff\xff -42 eq',
  'binary int16 big endian': '\x86\xff\xd6 -42 eq',
  'binary int16 little endian': '\x87\xd6\xff -42 eq',
  'binary int8': '\x88\xd6 -42 eq',
  'binary fixed16': '\x89\x21\xff\xfd -1.5 eq',
  'binary IEEE big endian': '\x8a\x3f\xc0\x00\x00 1.5 eq',
  'binary IEEE little endian': '\x8b\x00\x00\xc0\x3f 1.5 eq',
  'binary boolean': '\x8d\x01\x8d\x00 not and',
  'binary string': '\x8e\x03a)b (a\\)b) eq',
  'binary long string big endian': '\x8f\x00\x03abc (abc) eq',
  'binary long string little endian': '\x90\x03\x00abc (abc) eq',
  'binary token delimits ASCII number': '5\x88\x03 add 8 eq',
  'binary numbers inside procedure': '{\x88\x02\x88\x03 add} exec 5 eq',
  'binary homogeneous array': '\x95\x20\x00\x02\x00\x0a\x00\x14 aload pop add 30 eq',
  'binary array little endian': '\x95\xa0\x02\x00\x0a\x00\x14\x00 aload pop add 30 eq',
  'object format query': '0 setobjectformat currentobjectformat 0 eq 2 setobjectformat',
  'binary token operator': '<8807> token exch 7 eq and exch pop',
  'binary literal system name': '\x91\x01 /add eq',
  'binary executable system name': '2 3\x92\x01 5 eq',
  'binary system name late binding': '/add {sub} def 7 3\x92\x01 4 eq',
  'binary final system name': '\x91\xe1 /setpattern eq',
  'binary decoding disabled': '0 setobjectformat /\x88foo 7 def \x88foo 7 eq 2 setobjectformat',
  'encoded xshow': '/Helvetica findfont 12 scalefont setfont 0 0 moveto (ab) <95200002000a0014> xshow currentpoint 0 eq exch 30 eq and newpath',
  'encoded xyshow': '/Helvetica findfont 12 scalefont setfont 0 0 moveto (ab) <95a004000a00020014000300> xyshow currentpoint 5 eq exch 30 eq and newpath',
  'short xshow is catchable': '/Helvetica findfont 12 scalefont setfont 0 0 moveto mark {(ab) [1] xshow} stopped /caught exch def cleartomark caught newpath',
  'exec string immediate lookup': '/x 7 def (//x) cvx exec 7 eq',
  'userpath preserves current path': '10 20 moveto {0 0 30 30 setbbox 2 2 moveto 8 2 lineto 8 8 lineto closepath} ufill currentpoint 20 eq exch 10 eq and newpath',
  'upath roundtrip': '10 20 moveto 30 40 lineto false upath newpath uappend currentpoint 40 eq exch 30 eq and newpath',
  'font resource is a dictionary': '/Helvetica /Font findresource /FontType known',
  'halftone dictionary shape': 'currenthalftone /HalftoneType known',
  'screen state restored': '60 0 {pop} setscreen gsave 90 45 {pop} setscreen grestore currentscreen pop 0 eq exch 60 eq and',
  'strokeadjust state restored': 'false setstrokeadjust gsave true setstrokeadjust grestore currentstrokeadjust not',
  'executable name lookup': '/p /add cvx def 2 3 p 5 eq',
  'stop unwinds procedure': '{stop 999} stopped count 1 eq exch and',
  'undefined is catchable': '{missing_operator} stopped',
  'exit from repeat': '/x 0 def 5 {/x x 1 add def exit} repeat x 1 eq',
  'exit from for': '/x 0 def 1 1 5 {pop /x x 1 add def exit} for x 1 eq',
  'exit from forall': '/x 0 def [1 2 3] {pop /x x 1 add def exit} forall x 1 eq',
  'dictionary type': '1 dict type /dicttype eq',
  'real type': '1.25 type /realtype eq',
  'executable name xcheck': '/add cvx xcheck',
  'matrix translate': '10 20 matrix translate 4 get 10 eq',
  'matrix scale': '2 3 matrix scale 3 get 3 eq',
  'matrix rotate': '90 matrix rotate 1 get 1 sub abs 0.0001 lt',
  'matrix variant leaves CTM alone': '20 30 matrix translate pop matrix currentmatrix 4 get 0 eq',
  'currentpoint after CTM change': '20 30 moveto 10 10 translate currentpoint 20 eq exch 10 eq and newpath',
  'setcolor preserves operands': '/DeviceRGB setcolorspace 42 1 0 0 setcolor 42 eq',
  'colorspace restored by grestore': '/DeviceRGB setcolorspace gsave 0 setgray grestore currentcolorspace 0 get /DeviceRGB eq',
  'closepath currentpoint': '10 20 moveto 30 40 lineto closepath currentpoint 20 eq exch 10 eq and newpath',
  'clip preserves path': '10 20 moveto 30 40 lineto 40 20 lineto closepath clip currentpoint 20 eq exch 10 eq and newpath',
  'rectfill preserves path': '10 20 moveto 0 0 1 1 rectfill currentpoint 20 eq exch 10 eq and newpath',
  'proportional stringwidth': '/Helvetica findfont 12 scalefont setfont (WWW) stringwidth pop (iii) stringwidth pop gt',
  'ashow vertical advance': '/Helvetica findfont 12 scalefont setfont 0 0 moveto 0 3 (ab) ashow currentpoint 6 eq exch pop newpath',
  'widthshow matching character': '/Helvetica findfont 12 scalefont setfont 0 0 moveto 0 3 97 (aba) widthshow currentpoint 6 eq exch pop newpath',
  'xshow replaces width': '/Helvetica findfont 12 scalefont setfont 0 0 moveto (ab) [10 20] xshow currentpoint 0 eq exch 30 eq and newpath',
  'yshow replaces width': '/Helvetica findfont 12 scalefont setfont 0 0 moveto (ab) [10 20] yshow currentpoint 30 eq exch 0 eq and newpath',
  'xyshow replaces width': '/Helvetica findfont 12 scalefont setfont 0 0 moveto (ab) [10 2 20 3] xyshow currentpoint 5 eq exch 30 eq and newpath',
  'immediate name freezes value': '/x 4 def /p { //x } def /x 9 def p 4 eq',
  'ASCII85 literal': '<~87cURD]j7BEbo80~> (Hello world!) eq',
  'token parses balanced strings': '((a b) 99) token exch (a b) eq and exch pop',
  'token parses procedure': '({2 3 add}) token exch exec 5 eq and exch pop',
  'ASCIIHex stream': '(414243>) /ASCIIHexDecode filter 3 string readstring exch (ABC) eq and',
  'ASCII85 stream': '(87cURD]j7BEbo80~>) /ASCII85Decode filter 12 string readstring exch (Hello world!) eq and',
  'RunLength stream': '<0241424380> /RunLengthDecode filter 3 string readstring exch (ABC) eq and',
  'SubFile stream': '(abcdef) 3 () /SubFileDecode filter 3 string readstring exch (abc) eq and',
  'currentfile reads inline bytes': 'currentfile 3 string readstring\nABC exch (ABC) eq and',
  'currentfile skips non-code line': 'currentfile 64 string readline\nunknown ) ignored data\nexch (unknown \\) ignored data) eq and',
  'FontDirectory is populated': '/Helvetica findfont pop FontDirectory /Helvetica known',
  'resource absence': '/no_such_font /Font resourcestatus not',
  'dictionary identity': 'currentdict currentdict eq',
  'save restores dictionaries': '/x 4 def save /x 9 def restore x 4 eq',
  'save restores arrays': '/a [1 2] def save a 0 9 put restore a 0 get 1 eq',
  'save preserves string edits': '/a (abc) def /b a 1 2 getinterval def save b 0 90 put restore a (aZc) eq',
  'save removes new definitions': 'save /newname 42 def restore /newname where {pop false} {true} ifelse',
  'indexed color query': '[/Indexed /DeviceRGB 1 <ff000000ff00>] setcolorspace 1 setcolor currentcolor 1 eq',
  'separation tint': '[/Separation /Spot /DeviceRGB {dup 0 exch}] setcolorspace 0.5 setcolor currentrgbcolor 0.5 eq exch 0 eq and exch 0.5 eq and',
  'DeviceN tint': '[/DeviceN [/A /B] /DeviceRGB {0}] setcolorspace 0.25 0.75 setcolor currentrgbcolor 0 eq exch 0.75 eq and exch 0.25 eq and',
  'pathbbox uses current coordinates': '10 20 moveto 30 40 lineto 2 2 scale pathbbox 20 eq exch 15 eq and exch 10 eq and exch 5 eq and newpath',
  'fill hit testing': '8 8 moveto 48 8 lineto 48 48 lineto closepath 32 16 infill 4 4 infill not and newpath',
  'stroke hit testing': '8 setlinewidth 8 32 moveto 56 32 lineto 20 34 instroke 20 40 instroke not and newpath',
  'clippath rectangle intersection': '0 0 40 40 rectclip 20 20 40 40 rectclip clippath pathbbox 40 eq exch 40 eq and exch 20 eq and exch 20 eq and newpath',
  'clippath triangular intersection': '0 0 moveto 60 0 lineto 0 60 lineto closepath clip newpath 10 10 40 40 rectclip clippath 20 20 infill 45 45 infill not and newpath',
  'gstate saves paths and colorspace': '10 20 moveto /DeviceRGB setcolorspace /g gstate def newpath 0 setgray g setgstate currentpoint 20 eq exch 10 eq and currentcolorspace 0 get /DeviceRGB eq and newpath',
  'flattenpath removes curves': '0 0 moveto 0 20 20 20 20 0 curveto flattenpath /curves 0 def {pop pop} {pop pop} {/curves curves 1 add def 6 {pop} repeat} {} pathforall curves 0 eq newpath',
  'reversepath reverses open endpoints': '10 20 moveto 30 40 lineto reversepath currentpoint 20 eq exch 10 eq and newpath',
  'currentpagedevice size': 'currentpagedevice /PageSize get 0 get 64 eq',
};
function render(bytes, page = 1) {
  return PNG.sync.read(execFileSync('gs', ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-dLanguageLevel=2', '-dFirstPage=' + page, '-dLastPage=' + page, '-sDEVICE=png16m', '-r72', '-sOutputFile=%stdout', '-'], { input: bytes, timeout: 15000, maxBuffer: 8 * 1024 * 1024 }));
}
for (const [name, body] of Object.entries(assertions)) {
  test(name, () => {
    const ps = header + body + '\ninitclip {0 setgray} {1 setgray} ifelse 8 8 48 48 rectfill showpage';
    const reference = render(Buffer.from(ps, 'latin1'));
    assert.equal(reference.data[(32 * 64 + 32) * 4], 0, 'fixture must pass in Ghostscript');
    const diagnostics = [];
    const pdf = convert(ps, { diagnostics });
    const actual = render(pdf);
    assert.equal(actual.data[(32 * 64 + 32) * 4], 0, JSON.stringify(diagnostics));
    assert.deepEqual(diagnostics, []);
  });
}
test('execform paints with matrix and BBox and restores state', () => {
  const ps = header + `
    0 setgray
    << /FormType 1 /BBox [0 0 20 20] /Matrix [1 0 0 1 10 10]
       /PaintProc {pop -10 -10 40 40 rectfill} >> execform
    40 40 8 8 rectfill showpage`;
  const expected = render(Buffer.from(ps));
  const actual = render(convert(ps, { strict: true }));
  assert.deepEqual(actual.data, expected.data);
});
for (const builder of ['BuildChar', 'BuildGlyph']) test('Type 3 ' + builder + ' and stringwidth', () => {
  const ps = header + `
    /Square << /FontType 3 /FontMatrix [1 0 0 1 0 0] /FontBBox [0 0 10 10]
      /Encoding StandardEncoding /${builder} { pop pop 12 0 setcharwidth 0 0 10 10 rectfill } >> definefont pop
    /Square 1 selectfont 8 8 moveto (AA) show
    (AA) stringwidth pop 24 ne {1 setgray 0 0 64 64 rectfill} if showpage`;
  const expected = render(Buffer.from(ps)), diagnostics = [];
  const actual = render(convert(ps, { diagnostics, strict: true }));
  assert.deepEqual(actual.data, expected.data);
  assert.deepEqual(diagnostics, []);
});
test('unpainted paths are not implicitly stroked at showpage or EOF', () => {
  for (const end of ['', 'showpage']) {
    const ps = header + '0 setgray 20 setlinewidth 0 32 moveto 64 32 lineto ' + end;
    const actual = render(convert(ps));
    assert.equal(actual.data[(32 * 64 + 32) * 4], 255);
  }
});
const graphics = {
  'encoded number rectangle': '<952000040008000800300030> rectfill',
  'encoded little endian rectangle': '<95a004000800080030003000> rectfill',
  'encoded IEEE rectangle': '<9530000441000000410000004240000042400000> rectfill',
  'encoded number userpath': '[<9520000c000800080038003800080008003800080038003800080038> <000123030a>] ufill',
  'encoded array userpath': '[[8 8 56 56 8 8 56 8 56 56 8 56] <00010303030a>] ufill',
  'repeated encoded userpath operator': '[[8 8 56 56 8 8 56 8 56 56 8 56] <000123030a>] ufill',
  'userpath stroke matrix': '2 setlinewidth {8 8 56 56 setbbox 8 32 moveto 56 32 lineto} [1 0 0 3 0 0] ustroke',
  'ustrokepath outline': 'false setstrokeadjust 8 setlinewidth {8 8 56 56 setbbox 8 32 moveto 56 32 lineto} ustrokepath fill',
  'stroke-time CTM': '8 32 moveto 56 32 lineto 1 3 scale 4 setlinewidth stroke',
  'rectstroke matrix': '2 setlinewidth 12 12 32 32 [2 0 0 1 0 0] rectstroke',
  'initclip expands clip': '0 0 8 8 rectclip initclip 8 8 48 48 rectfill',
  'cliprestore default': '8 8 8 8 rectclip cliprestore 8 8 48 48 rectfill',
  'clipsave survives gsave': '8 8 48 48 rectclip clipsave gsave initclip clipsave grestore 0 0 8 8 rectclip cliprestore 0 0 64 64 rectfill',
  'grestore restores clip': '8 8 48 48 rectclip gsave 0 0 12 12 rectclip grestore 0 0 64 64 rectfill',
  'setgstate restores clip': '8 8 48 48 rectclip /g gstate def initclip 0 0 4 4 rectclip g setgstate 0 0 64 64 rectfill',
  'strokepath rectangle': 'false setstrokeadjust 8 setlinewidth 8 32 moveto 56 32 lineto strokepath fill',
  'strokepath square caps': 'false setstrokeadjust 2 setlinecap 8 setlinewidth 12 32 moveto 52 32 lineto strokepath fill',
  'strokepath dashes': 'false setstrokeadjust [8 8] 0 setdash 8 setlinewidth 8 32 moveto 56 32 lineto strokepath fill',
  'clippath hole': '0 0 64 64 rectclip 8 8 moveto 56 8 lineto 56 56 lineto 8 56 lineto closepath 20 20 moveto 44 20 lineto 44 44 lineto 20 44 lineto closepath eoclip clippath initclip eofill',
  'indexed vector color': '[/Indexed /DeviceRGB 1 <ff000000ff00>] setcolorspace 1 setcolor 8 8 48 48 rectfill',
};
for (const [name, body] of Object.entries(graphics)) test(name, () => {
  const ps = header + body + '\nshowpage', diagnostics = [];
  const expected = render(Buffer.from(ps)), actual = render(convert(ps, { diagnostics, strict: true }));
  assert.deepEqual(actual.data, expected.data);
  assert.deepEqual(diagnostics, []);
});
test('Level 3 copypage and erasepage clear marks', () => {
  const ps = header + '0 setgray 8 8 20 20 rectfill copypage 32 32 20 20 rectfill showpage 0 0 64 64 rectfill erasepage showpage';
  const pdf = convert(ps, { strict: true, languageLevel: 3 });
  for (let page = 1; page <= 3; page++) assert.deepEqual(render(pdf, page).data, render(Buffer.from(ps), page).data);
});
test('Level 2 copypage retains the marks', () => {
  const pdf = convert(header + '8 8 20 20 rectfill copypage 32 32 20 20 rectfill showpage', { strict: true, languageLevel: 2 });
  const reference = render(Buffer.from(header + '8 8 20 20 rectfill 32 32 20 20 rectfill showpage'));
  assert.deepEqual(render(pdf, 2).data, reference.data);
});
const images = {
  'Level 1 string image': '8 8 translate 48 48 scale 2 2 8 [2 0 0 -2 0 2] <0080ff40> image',
  'procedure image': '8 8 translate 48 48 scale /row 0 def 2 2 8 [2 0 0 -2 0 2] { /row row 1 add def row 1 eq {<0080>} {<ff40>} ifelse } image',
  'transformed image matrix': '8 8 translate 24 24 scale 2 2 8 [1 0 0 -1 0 2] <0080ff40> image',
  'imagemask polarity': '1 0 0 setrgbcolor 8 8 translate 48 48 scale 2 2 false [2 0 0 -2 0 2] <8040> imagemask',
  'RGB colorimage': '8 8 translate 48 48 scale 2 2 8 [2 0 0 -2 0 2] <ff000000ff000000ffffff00> false 3 colorimage',
  'planar colorimage': '8 8 translate 48 48 scale 2 2 8 [2 0 0 -2 0 2] <ff0000ff> <00ff00ff> <0000ff00> true 3 colorimage',
  'dictionary procedure image': '/DeviceRGB setcolorspace 8 8 translate 48 48 scale << /ImageType 1 /Width 2 /Height 2 /BitsPerComponent 8 /ImageMatrix [2 0 0 -2 0 2] /Decode [0 1 0 1 0 1] /DataSource {<ff000000ff000000ffffff00>} >> image',
};
for (const [name, body] of Object.entries(images)) test(name, () => {
  const ps = header + body + '\nshowpage', diagnostics = [];
  const reference = render(Buffer.from(ps)), actual = render(convert(ps, { diagnostics }));
  for (const y of [16, 40]) for (const x of [16, 40]) {
    const i = (y * 64 + x) * 4;
    assert.deepEqual(actual.data.subarray(i, i + 3), reference.data.subarray(i, i + 3), name);
  }
  assert.deepEqual(diagnostics, []);
});
test('byte input preserves the full 8-bit range', () => {
  const ps = header + '/s (\x80\x91\x9f) def s 0 get 128 eq s 1 get 145 eq and s 2 get 159 eq and {0 setgray} {1 setgray} ifelse 8 8 48 48 rectfill showpage';
  assert.deepEqual(convert(Buffer.from(ps, 'latin1')), convert(ps));
});
test('reports unsupported names and supports strict mode', () => {
  const diagnostics = [];
  convert(header + 'missing_operator showpage', { diagnostics });
  assert.equal(diagnostics[0].operator, 'missing_operator');
  assert.throws(() => convert(header + 'missing_operator', { strict: true }), /undefined/);
});
function literalLzw(bytes) {
  let bits = [256, ...bytes, 257].map(n => n.toString(2).padStart(9, '0')).join('');
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Buffer.from(bits.match(/.{8}/g).map(s => parseInt(s, 2)));
}
const predictors = [
  { name: 'TIFF 1 bit', params: '/Predictor 2 /Columns 4 /BitsPerComponent 1', input: [240], output: [160] },
  { name: 'TIFF 2 bit', params: '/Predictor 2 /Columns 4 /BitsPerComponent 2', input: [85], output: [108] },
  { name: 'TIFF 4 bit', params: '/Predictor 2 /Columns 4 /BitsPerComponent 4', input: [17, 17], output: [18, 52] },
  { name: 'TIFF 8 bit', params: '/Predictor 2 /Columns 3', input: [10, 10, 10], output: [10, 20, 30] },
  { name: 'TIFF 16 bit', params: '/Predictor 2 /Columns 3 /BitsPerComponent 16', input: [0, 100, 0, 100, 0, 100], output: [0, 100, 0, 200, 1, 44] },
  { name: 'TIFF RGB', params: '/Predictor 2 /Columns 2 /Colors 3', input: [10, 20, 30, 5, 5, 5], output: [10, 20, 30, 15, 25, 35] },
];
for (let filter = 0; filter <= 4; filter++) {
  const pixels = [10, 20, 30, 40, 50, 60], input = [];
  for (let row = 0; row < 2; row++) {
    input.push(filter);
    for (let x = 0; x < 3; x++) {
      const left = x ? pixels[row * 3 + x - 1] : 0, up = row ? pixels[x] : 0, corner = row && x ? pixels[x - 1] : 0;
      const p = left + up - corner, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
      const prediction = [0, left, up, Math.floor((left + up) / 2), a <= b && a <= c ? left : b <= c ? up : corner][filter];
      input.push((pixels[row * 3 + x] - prediction) & 255);
    }
  }
  predictors.push({ name: 'PNG ' + filter, params: '/Predictor ' + (10 + filter) + ' /Columns 3', input, output: pixels });
}
for (const codec of ['FlateDecode', 'LZWDecode']) for (const fixture of predictors) test(codec + ' ' + fixture.name, () => {
  const encoded = (codec === 'FlateDecode' ? deflateSync : literalLzw)(Buffer.from(fixture.input)).toString('hex');
  const expected = Buffer.from(fixture.output).toString('hex');
  const ps = header + '<' + encoded + '> << ' + fixture.params + ' >> /' + codec + ' filter ' + fixture.output.length + ' string readstring exch <' + expected + '> eq and {0 setgray} {1 setgray} ifelse 8 8 48 48 rectfill showpage';
  const reference = render(Buffer.from(ps));
  assert.equal(reference.data[(32 * 64 + 32) * 4], 0, 'fixture must pass in Ghostscript');
  const diagnostics = [], actual = render(convert(ps, { strict: true, diagnostics }));
  assert.deepEqual(actual.data, reference.data);
  assert.deepEqual(diagnostics, []);
});
for (const [name, hex] of Object.entries({ truncatedInteger: '840000', invalidBoolean: '8d02', invalidRepresentation: '95320000', truncatedArray: '952000020001', unassigned: '96' })) test('rejects malformed binary ' + name, () => {
  assert.throws(() => convert(header + Buffer.from(hex, 'hex').toString('latin1'), { strict: true }), /syntaxerror/);
});
if (!process.env.PS_IMPORTER) test('empty loops are bounded even inside stopped', () => {
  assert.throws(() => convert(header + '{{} loop} stopped', { maxSteps: 100 }), /execution budget/);
});
