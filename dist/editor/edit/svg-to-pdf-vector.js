/*
 * svg-to-pdf-vector.js — convert an SVG document into a PDF content-stream
 * fragment of REAL vector operators (m/l/c/re + fills/strokes), NOT a raster.
 * Used by the editor's "Add Image / SVG" path so imported SVGs stay
 * resolution-independent and re-editable as vector objects.
 *
 * The conversion ENGINE (Matrix, parseColor, parseTransform, path/arc parsing,
 * per-element processing) is ported from the standalone `svgpdf.html` tool that
 * already lived in this repo — the same proven code, not a reinvention. Its key
 * strength: styles are resolved with window.getComputedStyle() on the live SVG,
 * so the BROWSER applies the full CSS cascade (<style> classes, inheritance,
 * presentation attributes) for free — which is why class-styled SVGs Just Work.
 *
 * Public (browser):  window.__svgToPdfVector(svgText, boxWidthPt, boxHeightPt)
 *     -> { ops, width, height, intrinsicWidth, intrinsicHeight }  where `ops`
 *        draws the art inside a width x height box, PDF y-up, origin at the
 *        box's bottom-left (a caller places it with `q sx 0 0 sy x y cm <ops> Q`).
 * Also: window.__svgPathToPdfOps(d)  -> path operator string, the node-testable
 *        core (SVG path `d` -> "x y m / x y l / ... c / h").
 *
 * Node:  module.exports = { svgPathToPdfOps, parsePathDataRobust,
 *        convertPathSegmentsToPDF, convertArcToCubicBeziers }.
 *
 * SUPPORTED beyond plain shapes: partial opacity (via returned extGStates —
 * the save path registers them as /ExtGState resources), <use> (defs or
 * in-tree ids), clip-path (native path + W n), embedded data-URL <image>
 * rasters (via returned images — the save path embeds them as /XObject
 * resources and namespaces the /KPimN slots), and gradient fills/strokes as
 * a FLAT average-stop-colour approximation.
 * LIMITATIONS: no true axial/radial shading (gradients are flat), <pattern>
 * paints and masks/filters are skipped, <image> ignores preserveAspectRatio
 * (stretched to its box) and non-data URLs.
 */
(function () {
  "use strict";

  // ---------------- Matrix (2x3 affine, PDF cm order) ----------------
  function Matrix(a, b, c, d, e, f) {
    this.m = [a === undefined ? 1 : a, b || 0, c || 0, d === undefined ? 1 : d, e || 0, f || 0];
  }
  Matrix.prototype.multiply = function (m2) {
    var m1 = this.m, n = m2.m;
    var a2 = n[0], b2 = n[1], c2 = n[2], d2 = n[3], e2 = n[4], f2 = n[5];
    var a1 = m1[0], b1 = m1[1], c1 = m1[2], d1 = m1[3], e1 = m1[4], f1 = m1[5];
    this.m = [
      a1 * a2 + c1 * b2, b1 * a2 + d1 * b2,
      a1 * c2 + c1 * d2, b1 * c2 + d1 * d2,
      a1 * e2 + c1 * f2 + e1, b1 * e2 + d1 * f2 + f1
    ];
    return this;
  };
  Matrix.prototype.translate = function (tx, ty) { return this.multiply(new Matrix(1, 0, 0, 1, tx, ty)); };
  Matrix.prototype.scale = function (sx, sy) {
    var esy = (sy === null || sy === undefined) ? sx : sy;
    var ssx = sx === 0 ? 1e-9 : (sx || 1), ssy = esy === 0 ? 1e-9 : (esy || 1);
    return this.multiply(new Matrix(ssx, 0, 0, ssy, 0, 0));
  };
  Matrix.prototype.rotate = function (angle) {
    var r = angle * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
    return this.multiply(new Matrix(cos, sin, -sin, cos, 0, 0));
  };
  Matrix.prototype.isIdentity = function () {
    var id = [1, 0, 0, 1, 0, 0];
    return this.m.every(function (v, i) { return Math.abs(v - id[i]) < 1e-9; });
  };
  Matrix.prototype.clone = function () { return new Matrix(this.m[0], this.m[1], this.m[2], this.m[3], this.m[4], this.m[5]); };
  Matrix.prototype.toString = function () { return this.m.map(function (n) { return n.toFixed(6); }).join(" "); };

  // ---------------- colours ----------------
  var namedColors = {
    aliceblue: [0.94118, 0.97255, 1], antiquewhite: [0.98039, 0.92157, 0.84314], aqua: [0, 1, 1],
    aquamarine: [0.49804, 1, 0.83137], azure: [0.94118, 1, 1], beige: [0.96078, 0.96078, 0.86275],
    bisque: [1, 0.89412, 0.76863], black: [0, 0, 0], blanchedalmond: [1, 0.92157, 0.80392], blue: [0, 0, 1],
    blueviolet: [0.54118, 0.16863, 0.88627], brown: [0.64706, 0.16471, 0.16471], burlywood: [0.87059, 0.72157, 0.52941],
    cadetblue: [0.37255, 0.61961, 0.62745], chartreuse: [0.49804, 1, 0], chocolate: [0.82353, 0.41176, 0.11765],
    coral: [1, 0.49804, 0.31373], cornflowerblue: [0.39216, 0.58431, 0.92941], cornsilk: [1, 0.97255, 0.86275],
    crimson: [0.86275, 0.07843, 0.23529], cyan: [0, 1, 1], darkblue: [0, 0, 0.5451], darkcyan: [0, 0.5451, 0.5451],
    darkgoldenrod: [0.72157, 0.52549, 0.04314], darkgray: [0.66275, 0.66275, 0.66275], darkgreen: [0, 0.39216, 0],
    darkgrey: [0.66275, 0.66275, 0.66275], darkkhaki: [0.74118, 0.71765, 0.41961], darkmagenta: [0.5451, 0, 0.5451],
    darkolivegreen: [0.33333, 0.41961, 0.18431], darkorange: [1, 0.54902, 0], darkorchid: [0.6, 0.19608, 0.8],
    darkred: [0.5451, 0, 0], darksalmon: [0.91373, 0.58824, 0.47843], darkseagreen: [0.56078, 0.73725, 0.56078],
    darkslateblue: [0.28235, 0.23922, 0.5451], darkslategray: [0.18431, 0.3098, 0.3098], darkslategrey: [0.18431, 0.3098, 0.3098],
    darkturquoise: [0, 0.80784, 0.81961], darkviolet: [0.58039, 0, 0.82745], deeppink: [1, 0.07843, 0.57647],
    deepskyblue: [0, 0.74902, 1], dimgray: [0.41176, 0.41176, 0.41176], dimgrey: [0.41176, 0.41176, 0.41176],
    dodgerblue: [0.11765, 0.56471, 1], firebrick: [0.69804, 0.13333, 0.13333], floralwhite: [1, 0.98039, 0.94118],
    forestgreen: [0.13333, 0.5451, 0.13333], fuchsia: [1, 0, 1], gainsboro: [0.86275, 0.86275, 0.86275],
    ghostwhite: [0.97255, 0.97255, 1], gold: [1, 0.84314, 0], goldenrod: [0.8549, 0.64706, 0.12549], gray: [0.50196, 0.50196, 0.50196],
    grey: [0.50196, 0.50196, 0.50196], green: [0, 0.50196, 0], greenyellow: [0.67843, 1, 0.18431], honeydew: [0.94118, 1, 0.94118],
    hotpink: [1, 0.41176, 0.70588], indianred: [0.80392, 0.36078, 0.36078], indigo: [0.29412, 0, 0.5098], ivory: [1, 1, 0.94118],
    khaki: [0.94118, 0.90196, 0.54902], lavender: [0.90196, 0.90196, 0.98039], lavenderblush: [1, 0.94118, 0.96078],
    lawngreen: [0.48627, 0.98824, 0], lemonchiffon: [1, 0.98039, 0.80392], lightblue: [0.67843, 0.84706, 0.90196],
    lightcoral: [0.94118, 0.50196, 0.50196], lightcyan: [0.87843, 1, 1], lightgoldenrodyellow: [0.98039, 0.98039, 0.82353],
    lightgray: [0.82745, 0.82745, 0.82745], lightgreen: [0.56471, 0.93333, 0.56471], lightgrey: [0.82745, 0.82745, 0.82745],
    lightpink: [1, 0.71373, 0.75686], lightsalmon: [1, 0.62745, 0.47843], lightseagreen: [0.12549, 0.69804, 0.66667],
    lightskyblue: [0.52941, 0.80784, 0.98039], lightslategray: [0.46667, 0.53333, 0.6], lightslategrey: [0.46667, 0.53333, 0.6],
    lightsteelblue: [0.6902, 0.76863, 0.87059], lightyellow: [1, 1, 0.87843], lime: [0, 1, 0], limegreen: [0.19608, 0.80392, 0.19608],
    linen: [0.98039, 0.94118, 0.90196], magenta: [1, 0, 1], maroon: [0.50196, 0, 0], mediumaquamarine: [0.4, 0.80392, 0.66667],
    mediumblue: [0, 0, 0.80392], mediumorchid: [0.72941, 0.33333, 0.82745], mediumpurple: [0.57647, 0.43922, 0.85882],
    mediumseagreen: [0.23529, 0.70196, 0.44314], mediumslateblue: [0.48235, 0.40784, 0.93333], mediumspringgreen: [0, 0.98039, 0.60392],
    mediumturquoise: [0.28235, 0.81961, 0.8], mediumvioletred: [0.78039, 0.08235, 0.52157], midnightblue: [0.09804, 0.09804, 0.43922],
    mintcream: [0.96078, 1, 0.98039], mistyrose: [1, 0.89412, 0.88235], moccasin: [1, 0.89412, 0.7098], navajowhite: [1, 0.87059, 0.67843],
    navy: [0, 0, 0.50196], oldlace: [0.99216, 0.96078, 0.90196], olive: [0.50196, 0.50196, 0], olivedrab: [0.41961, 0.55686, 0.13725],
    orange: [1, 0.64706, 0], orangered: [1, 0.27059, 0], orchid: [0.8549, 0.43922, 0.83922], palegoldenrod: [0.93333, 0.9098, 0.66667],
    palegreen: [0.59608, 0.98431, 0.59608], paleturquoise: [0.68627, 0.93333, 0.93333], palevioletred: [0.85882, 0.43922, 0.57647],
    papayawhip: [1, 0.93725, 0.83529], peachpuff: [1, 0.8549, 0.72549], peru: [0.80392, 0.52157, 0.24706], pink: [1, 0.75294, 0.79608],
    plum: [0.86667, 0.62745, 0.86667], powderblue: [0.6902, 0.87843, 0.90196], purple: [0.50196, 0, 0.50196], red: [1, 0, 0],
    rosybrown: [0.73725, 0.56078, 0.56078], royalblue: [0.2549, 0.41176, 0.88235], saddlebrown: [0.5451, 0.27059, 0.07451],
    salmon: [0.98039, 0.50196, 0.44706], sandybrown: [0.95686, 0.64314, 0.37647], seagreen: [0.18039, 0.5451, 0.34118],
    seashell: [1, 0.96078, 0.93333], sienna: [0.62745, 0.32157, 0.17647], silver: [0.75294, 0.75294, 0.75294],
    skyblue: [0.52941, 0.80784, 0.92157], slateblue: [0.41569, 0.35294, 0.80392], slategray: [0.43922, 0.50196, 0.56471],
    slategrey: [0.43922, 0.50196, 0.56471], snow: [1, 0.98039, 0.98039], springgreen: [0, 1, 0.49804], steelblue: [0.27451, 0.5098, 0.70588],
    tan: [0.82353, 0.70588, 0.54902], teal: [0, 0.50196, 0.50196], thistle: [0.84706, 0.74902, 0.84706], tomato: [1, 0.38824, 0.27843],
    turquoise: [0.25098, 0.87843, 0.81569], violet: [0.93333, 0.5098, 0.93333], wheat: [0.96078, 0.87059, 0.70196], white: [1, 1, 1],
    whitesmoke: [0.96078, 0.96078, 0.96078], yellow: [1, 1, 0], yellowgreen: [0.60392, 0.80392, 0.19608]
  };
  function parseColor(colorStr) {
    if (!colorStr || String(colorStr).toLowerCase() === "none" || String(colorStr).toLowerCase() === "transparent") return null;
    var s = String(colorStr).trim().toLowerCase();
    if (s === "currentcolor") return [0, 0, 0, 1];
    if (namedColors[s]) return namedColors[s].concat([1]);
    // #rgb / #rrggbb without a DOM
    if (s.charAt(0) === "#") {
      var h = s.slice(1);
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      if (h.length >= 6) return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255, 1];
    }
    var rgb = s.match(/rgba?\(([^)]+)\)/);
    if (rgb) {
      var p = rgb[1].split(",").map(function (v) { return v.trim(); });
      var conv = function (v) { return /%$/.test(v) ? parseFloat(v) / 100 : parseFloat(v) / 255; };
      return [conv(p[0]), conv(p[1]), conv(p[2]), p.length > 3 ? Math.max(0, Math.min(1, parseFloat(p[3]))) : 1];
    }
    // Fall back to the browser for anything exotic (hsl, color(), etc.).
    if (typeof document !== "undefined") {
      try {
        var t = document.createElement("div");
        t.style.color = colorStr; t.style.display = "none";
        document.body.appendChild(t);
        var cc = window.getComputedStyle(t).color;
        document.body.removeChild(t);
        var m = cc.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i);
        if (m) return [(+m[1]) / 255, (+m[2]) / 255, (+m[3]) / 255, m[4] === undefined ? 1 : Math.max(0, Math.min(1, parseFloat(m[4])))];
      } catch (e) {}
    }
    return [0, 0, 0, 1];
  }

  // ---------------- transforms ----------------
  function parseTransform(transformStr) {
    var matrix = new Matrix();
    if (!transformStr) return matrix;
    var re = /(\w+)\s*\(([^)]*)\)/g, t;
    while ((t = re.exec(transformStr)) !== null) {
      var func = t[1];
      var args = t[2].split(/[\s,]+/).map(parseFloat).filter(function (n) { return !isNaN(n); });
      switch (func) {
        case "matrix": if (args.length === 6) matrix.multiply(new Matrix(args[0], args[1], args[2], args[3], args[4], args[5])); break;
        case "translate": matrix.translate(args[0] || 0, args.length > 1 ? args[1] : 0); break;
        case "scale": matrix.scale(args[0], args.length > 1 ? args[1] : args[0]); break;
        case "rotate":
          if (args.length === 3) matrix.translate(args[1], args[2]).rotate(args[0]).translate(-args[1], -args[2]);
          else matrix.rotate(args[0] || 0);
          break;
        case "skewX": matrix.multiply(new Matrix(1, 0, Math.tan((args[0] || 0) * Math.PI / 180), 1, 0, 0)); break;
        case "skewY": matrix.multiply(new Matrix(1, Math.tan((args[0] || 0) * Math.PI / 180), 0, 1, 0, 0)); break;
      }
    }
    return matrix;
  }

  // ---------------- path data ----------------
  function parsePathDataRobust(d) {
    var commands = [];
    var regex = /([MmZzLlHhVvCcSsQqTtAa])([^MmZzLlHhVvCcSsQqTtAa]*)/g;
    var seg;
    d = d ? String(d).trim() : "";
    if (!d) return commands;
    while ((seg = regex.exec(d)) !== null) {
      var command = seg[1];
      var argsStr = seg[2] ? seg[2].trim() : "";
      // Extract numbers with a real tokenizer — SVG path data packs numbers
      // without separators: a leading minus ("0.001-1" = 0.001, -1), a bare
      // decimal point ("1.5.5" = 1.5, .5), and exponents ("1e-5"). Splitting on
      // whitespace/commas alone drops all of those (they became NaN → skipped).
      var values = (argsStr.match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || []).map(Number).filter(function (n) { return !isNaN(n); });
      commands.push({ type: command, values: values });
    }
    return commands;
  }
  function expectedArgCount(u) {
    switch (u) { case "Z": return 0; case "H": case "V": return 1; case "M": case "L": case "T": return 2; case "S": case "Q": return 4; case "C": return 6; case "A": return 7; default: return 0; }
  }
  function convertArcToCubicBeziers(x1, y1, x2, y2, rx, ry, xAxisRotation, largeArcFlag, sweepFlag) {
    var degToRad = Math.PI / 180, cosPhi = Math.cos(xAxisRotation * degToRad), sinPhi = Math.sin(xAxisRotation * degToRad), EPS = 1e-6;
    rx = Math.abs(rx); ry = Math.abs(ry);
    if (rx < EPS || ry < EPS) return [[x1, y1, x2, y2, x2, y2]];
    var dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    var x1p = cosPhi * dx + sinPhi * dy, y1p = -sinPhi * dx + cosPhi * dy;
    var lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lambda > 1) { var sc = Math.sqrt(lambda); rx *= sc; ry *= sc; }
    var rxrx = rx * rx, ryry = ry * ry, x1px1p = x1p * x1p, y1py1p = y1p * y1p;
    var factor = Math.sqrt(Math.max((rxrx * ryry - rxrx * y1py1p - ryry * x1px1p) / (rxrx * y1py1p + ryry * x1px1p), 0));
    if (largeArcFlag === sweepFlag) factor = -factor;
    var cxp = factor * rx * y1p / ry, cyp = -factor * ry * x1p / rx;
    var cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2, cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
    var sv = [(x1p - cxp) / rx, (y1p - cyp) / ry], ev = [(-x1p - cxp) / rx, (-y1p - cyp) / ry];
    var theta1 = Math.atan2(sv[1], sv[0]), dtheta = Math.atan2(ev[1], ev[0]) - theta1;
    if (sweepFlag && dtheta < 0) dtheta += 2 * Math.PI;
    if (!sweepFlag && dtheta > 0) dtheta -= 2 * Math.PI;
    var count = Math.ceil(Math.abs(dtheta) / (Math.PI / 2)), step = dtheta / count, kappa = (4 / 3) * Math.tan(step / 4), cur = theta1, beziers = [];
    for (var i = 0; i < count; i++) {
      var t1 = cur, t2 = cur + step; cur = t2;
      var p1x = rx * Math.cos(t1), p1y = ry * Math.sin(t1), p2x = rx * Math.cos(t2), p2y = ry * Math.sin(t2);
      var tan1x = -rx * Math.sin(t1), tan1y = ry * Math.cos(t1), tan2x = -rx * Math.sin(t2), tan2y = ry * Math.cos(t2);
      var cp1xp = p1x + kappa * tan1x, cp1yp = p1y + kappa * tan1y, cp2xp = p2x - kappa * tan2x, cp2yp = p2y - kappa * tan2y;
      var p1x_ = cosPhi * p1x - sinPhi * p1y + cx, p1y_ = sinPhi * p1x + cosPhi * p1y + cy;
      var cp1x = cosPhi * cp1xp - sinPhi * cp1yp + cx, cp1y = sinPhi * cp1xp + cosPhi * cp1yp + cy;
      var cp2x = cosPhi * cp2xp - sinPhi * cp2yp + cx, cp2y = sinPhi * cp2xp + cosPhi * cp2yp + cy;
      var p2x_ = cosPhi * p2x - sinPhi * p2y + cx, p2y_ = sinPhi * p2x + cosPhi * p2y + cy;
      beziers.push([p1x_, p1y_, cp1x, cp1y, cp2x, cp2y, p2x_, p2y_]);
    }
    beziers[0][0] = x1; beziers[0][1] = y1;
    beziers[beziers.length - 1][6] = x2; beziers[beziers.length - 1][7] = y2;
    return beziers.map(function (b) { return [b[2], b[3], b[4], b[5], b[6], b[7]]; });
  }
  function convertPathSegmentsToPDF(segments) {
    var pdfCmds = [], currentX = 0, currentY = 0, startX = 0, startY = 0, lastControlX = 0, lastControlY = 0;
    var f = function (n) { return n.toFixed(3); };
    for (var s = 0; s < segments.length; s++) {
      var segment = segments[s], cmd = segment.type, values = segment.values || [];
      var isRelative = cmd === cmd.toLowerCase(), cmdUpper = cmd.toUpperCase();
      var getAbs = function (index, isX) { var val = values[index]; if (isNaN(val)) throw new Error("bad path value"); return isRelative ? (isX ? currentX + val : currentY + val) : val; };
      try {
        var i = 0;
        while (i < values.length || (cmdUpper === "Z" && i === 0)) {
          var consume = expectedArgCount(cmdUpper), actualCmd = cmd;
          if ((cmdUpper === "M" || cmdUpper === "L") && i >= 2) { actualCmd = isRelative ? "l" : "L"; consume = 2; }
          var slice = values.slice(i, i + consume);
          if (slice.length < consume && cmdUpper !== "Z") break;
          switch (actualCmd.toUpperCase()) {
            case "M": { var mx = getAbs(i, true), my = getAbs(i + 1, false); pdfCmds.push(f(mx) + " " + f(my) + " m"); startX = mx; startY = my; currentX = mx; currentY = my; lastControlX = mx; lastControlY = my; break; }
            case "L": { var lx = getAbs(i, true), ly = getAbs(i + 1, false); pdfCmds.push(f(lx) + " " + f(ly) + " l"); currentX = lx; currentY = ly; lastControlX = lx; lastControlY = ly; break; }
            case "H": { var hx = isRelative ? currentX + values[i] : values[i]; pdfCmds.push(f(hx) + " " + f(currentY) + " l"); currentX = hx; lastControlX = hx; lastControlY = currentY; break; }
            case "V": { var vy = isRelative ? currentY + values[i] : values[i]; pdfCmds.push(f(currentX) + " " + f(vy) + " l"); currentY = vy; lastControlX = currentX; lastControlY = vy; break; }
            case "C": { var cx1 = getAbs(i, true), cy1 = getAbs(i + 1, false), cx2 = getAbs(i + 2, true), cy2 = getAbs(i + 3, false), ecx = getAbs(i + 4, true), ecy = getAbs(i + 5, false); pdfCmds.push(f(cx1) + " " + f(cy1) + " " + f(cx2) + " " + f(cy2) + " " + f(ecx) + " " + f(ecy) + " c"); currentX = ecx; currentY = ecy; lastControlX = cx2; lastControlY = cy2; break; }
            case "S": { var s1x = currentX + (currentX - lastControlX), s1y = currentY + (currentY - lastControlY), s2x = getAbs(i, true), s2y = getAbs(i + 1, false), sxE = getAbs(i + 2, true), syE = getAbs(i + 3, false); pdfCmds.push(f(s1x) + " " + f(s1y) + " " + f(s2x) + " " + f(s2y) + " " + f(sxE) + " " + f(syE) + " c"); currentX = sxE; currentY = syE; lastControlX = s2x; lastControlY = s2y; break; }
            case "Q": { var q1x = getAbs(i, true), q1y = getAbs(i + 1, false), qxE = getAbs(i + 2, true), qyE = getAbs(i + 3, false); var qc1x = currentX + 2 / 3 * (q1x - currentX), qc1y = currentY + 2 / 3 * (q1y - currentY), qc2x = qxE + 2 / 3 * (q1x - qxE), qc2y = qyE + 2 / 3 * (q1y - qyE); pdfCmds.push(f(qc1x) + " " + f(qc1y) + " " + f(qc2x) + " " + f(qc2y) + " " + f(qxE) + " " + f(qyE) + " c"); currentX = qxE; currentY = qyE; lastControlX = q1x; lastControlY = q1y; break; }
            case "T": { var t1x = currentX + (currentX - lastControlX), t1y = currentY + (currentY - lastControlY), txE = getAbs(i, true), tyE = getAbs(i + 1, false); var tc1x = currentX + 2 / 3 * (t1x - currentX), tc1y = currentY + 2 / 3 * (t1y - currentY), tc2x = txE + 2 / 3 * (t1x - txE), tc2y = tyE + 2 / 3 * (t1y - tyE); pdfCmds.push(f(tc1x) + " " + f(tc1y) + " " + f(tc2x) + " " + f(tc2y) + " " + f(txE) + " " + f(tyE) + " c"); currentX = txE; currentY = tyE; lastControlX = t1x; lastControlY = t1y; break; }
            case "A": { var arx = values[i], ary = values[i + 1], rot = values[i + 2], laf = values[i + 3], swf = values[i + 4], axE = getAbs(i + 5, true), ayE = getAbs(i + 6, false); if (!(arx <= 0 || ary <= 0 || (Math.abs(axE - currentX) < 1e-6 && Math.abs(ayE - currentY) < 1e-6))) { convertArcToCubicBeziers(currentX, currentY, axE, ayE, arx, ary, rot, laf, swf).forEach(function (b) { pdfCmds.push(f(b[0]) + " " + f(b[1]) + " " + f(b[2]) + " " + f(b[3]) + " " + f(b[4]) + " " + f(b[5]) + " c"); }); } currentX = axE; currentY = ayE; lastControlX = axE; lastControlY = ayE; break; }
            case "Z": pdfCmds.push("h"); currentX = startX; currentY = startY; lastControlX = startX; lastControlY = startY; break;
          }
          if (cmdUpper === "Z") break;       // Z consumes nothing; run exactly once
          if (consume > 0) i += consume; else break;
        }
      } catch (e) { /* skip malformed segment */ }
    }
    return pdfCmds;
  }
  function svgPathToPdfOps(d) { return convertPathSegmentsToPDF(parsePathDataRobust(d)).join("\n"); }

  // ---------------- element processing (getComputedStyle-based) ----------------
  function isGraphicalElement(tag) { return ["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"].indexOf(tag) >= 0; }

  // Recursion guard for <use> expansion (a use referencing its own ancestor
  // would otherwise clone forever). 24 nested levels is far beyond real art.
  var __useExpandDepth = 0;

  // Find the outermost <svg> ancestor — id lookups must be scoped to it, not
  // document (the SVG lives in an off-screen host inside the main document).
  function svgRootOf(element) {
    var scope = element && element.closest ? element.closest("svg") : null;
    while (scope && scope.parentNode && scope.parentNode.closest && scope.parentNode.closest("svg")) {
      scope = scope.parentNode.closest("svg");
    }
    return scope;
  }
  function scopedById(element, id) {
    var scope = svgRootOf(element);
    if (!scope || !id) return null;
    try {
      var esc = (typeof CSS !== "undefined" && CSS.escape) ? CSS.escape(id) : id.replace(/([^\w-])/g, "\\$1");
      return scope.querySelector("#" + esc);
    } catch (_) { return null; }
  }

  // 2x3 affine inverse (for compensating a clip-child transform after W n).
  function invertMatrix(mat) {
    var m = mat.m;
    var det = m[0] * m[3] - m[1] * m[2];
    if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
    var ia = m[3] / det, ib = -m[1] / det, ic = -m[2] / det, id = m[0] / det;
    return new Matrix(ia, ib, ic, id, -(m[4] * ia + m[5] * ic), -(m[4] * ib + m[5] * id));
  }

  // Emit PDF clip ops (`<path> W n`) for an element's clip-path reference.
  // SVG clipPath children are shapes in userSpaceOnUse (default) or
  // objectBoundingBox units; a child's own transform is applied as `cm` and
  // compensated with its inverse AFTER `W n` so only the clip is affected.
  // The clip stays active inside the caller's current q/Q — PDF intersection
  // semantics match SVG. Returns [] when there's nothing to clip with.
  function clipPathOps(element, st) {
    var refStr = (st && st.clipPath) || element.getAttribute("clip-path") || "";
    if (!refStr || refStr === "none") return [];
    var m = /url\(\s*["']?#([^"')\s]+)["']?\s*\)/.exec(String(refStr));
    var node = m ? scopedById(element, m[1]) : null;
    if (!node || node.tagName.toLowerCase().replace(/^svg:/, "") !== "clippath") return [];
    var boxMatrix = null;
    if ((node.getAttribute("clipPathUnits") || "userSpaceOnUse") === "objectBoundingBox") {
      try {
        var bb = element.getBBox();
        boxMatrix = new Matrix(bb.width, 0, 0, bb.height, bb.x, bb.y);
      } catch (_) { return []; }
    }
    // Collect the clip shapes. NOTE: multiple clipPath children UNION in SVG,
    // while successive `W n` ops INTERSECT in PDF — so all children must merge
    // into ONE path with a single W n (nonzero winding unions the subpaths).
    // A child transform can only be honored via cm when it's the lone child
    // (cm is illegal between path segments); otherwise that child is skipped
    // rather than risk over-clipping the art away.
    var shapes = [];
    Array.prototype.forEach.call(node.children, function (child) {
      var t = child.tagName.toLowerCase().replace(/^svg:/, "");
      if (t === "use") {
        var href = child.getAttribute("href") || child.getAttribute("xlink:href");
        var target = href && href.charAt(0) === "#" ? scopedById(element, href.slice(1)) : null;
        if (target && isGraphicalElement(target.tagName.toLowerCase().replace(/^svg:/, ""))) child = target;
        else return;
        t = child.tagName.toLowerCase().replace(/^svg:/, "");
      }
      if (!isGraphicalElement(t)) return;
      var tr = parseTransform(child.getAttribute("transform"));
      if (boxMatrix) tr = boxMatrix.clone().multiply(tr);
      var segs = shapePathOps(child, t);
      if (segs.length) shapes.push({ segs: segs, tr: tr });
    });
    if (!shapes.length) return [];
    var ops = [];
    if (shapes.length === 1 && !shapes[0].tr.isIdentity()) {
      var inv = invertMatrix(shapes[0].tr);
      if (!inv) return [];
      ops.push(shapes[0].tr.toString() + " cm");
      ops.push.apply(ops, shapes[0].segs);
      ops.push("W n");
      ops.push(inv.toString() + " cm");
      return ops;
    }
    var used = 0;
    shapes.forEach(function (s) {
      if (!s.tr.isIdentity()) return; // can't fold a transformed sibling into the union
      ops.push.apply(ops, s.segs);
      used++;
    });
    if (!used) return [];
    ops.push("W n");
    return ops;
  }

  // FLAT approximation of a gradient paint: `url(#grad)` fill/stroke resolves
  // to the average of the gradient's stop colors. Real PDF axial/radial
  // shading needs /Pattern page resources this inline-ops path can't carry
  // yet; a plausible flat tone beats dropping the fill entirely (which left
  // whatever painted below showing through — e.g. a silver laptop lid turning
  // navy). Follows href/xlink:href stop inheritance chains. Patterns and
  // unknown refs still return null (skipped).
  function gradientAverageColor(paintRef, element) {
    var m = /url\(\s*["']?#([^"')\s]+)["']?\s*\)/.exec(String(paintRef || ""));
    if (!m) return null;
    var node = scopedById(element, m[1]);
    if (!node) return null;
    var tag = node.tagName.toLowerCase().replace(/^svg:/, "");
    if (tag !== "lineargradient" && tag !== "radialgradient") return null;
    var host = node, hops = 0;
    while (host && !host.querySelector("stop") && hops++ < 8) {
      var href = host.getAttribute("href") || host.getAttribute("xlink:href");
      host = (href && href.charAt(0) === "#") ? scopedById(element, href.slice(1)) : null;
    }
    if (!host) return null;
    var stops = host.querySelectorAll("stop");
    if (!stops.length) return null;
    var r = 0, g = 0, b = 0, n = 0;
    Array.prototype.forEach.call(stops, function (s) {
      var sc = null;
      try { sc = window.getComputedStyle(s).stopColor; } catch (_) {}
      var c = parseColor(sc || s.getAttribute("stop-color") || "black");
      if (c) { r += c[0]; g += c[1]; b += c[2]; n++; }
    });
    return n ? [r / n, g / n, b / n] : null;
  }

  // `inheritedAlpha` folds ancestor element `opacity` down the tree (SVG group
  // opacity, flattened per-leaf); `alloc(ca,CA)` registers an /ExtGState and
  // returns its name so partial fill/stroke opacity emits a real `/GSn gs`.
  function processElement(element, definitions, isInDefs, inheritedAlpha, alloc, ctm) {
    if (!element || element.nodeType !== 1) return [];
    var tag = element.tagName.toLowerCase().replace(/^svg:/, "");
    if (tag === "defs") {
      Array.prototype.forEach.call(element.children, function (child) {
        if (child.id) definitions[child.id] = child;
        processElement(child, definitions, true, inheritedAlpha, alloc, ctm);
      });
      return [];
    }
    if (["style", "title", "desc", "metadata", "script", "clippath", "mask"].indexOf(tag) >= 0) return [];

    var st = (typeof window !== "undefined") ? window.getComputedStyle(element) : {};
    var elementTransform = parseTransform(element.getAttribute("transform"));
    // Accumulated CTM from the ops origin down to THIS element — gradient
    // shading patterns need it: a PDF pattern /Matrix maps pattern space to
    // PAGE space, ignoring the CTM active when the fill executes.
    var ctmHere = (ctm ? ctm.clone() : new Matrix()).multiply(elementTransform);
    var cmds = [];
    if (st.display === "none" || st.visibility === "hidden") return [];
    var elemOpacity = parseFloat(st.opacity == null ? 1 : st.opacity);
    if (isNaN(elemOpacity)) elemOpacity = 1;
    if (elemOpacity < 1e-6) return [];
    // opacity is NOT inherited in CSS — compound it into the alpha we pass down.
    var myAlpha = (isNaN(inheritedAlpha) ? 1 : inheritedAlpha) * elemOpacity;

    cmds.push("q");
    if (!isInDefs && !elementTransform.isIdentity()) cmds.push(elementTransform.toString() + " cm");
    if (!isInDefs) {
      // clip-path → native PDF clip (path + W n), inside this element's q/Q.
      var elClipOps = clipPathOps(element, st);
      if (elClipOps.length) cmds.push.apply(cmds, elClipOps);
    }

    if (tag === "image") {
      // Embedded raster (<image href="data:image/...">): allocate a local
      // /KPimN Image-XObject slot (the save path embeds the bytes as a real
      // XObject and registers it in the page /Resources). Only data: URLs —
      // external refs can't be fetched synchronously here. /Im Do paints the
      // unit square y-up while we're in SVG y-down space (the outer flip
      // corrects the page orientation), so flip the unit square inside the
      // image box: raster row 0 lands at the box's SVG top edge.
      // preserveAspectRatio is NOT honored (drawn stretched to the box).
      var imHref = element.getAttribute("href") || element.getAttribute("xlink:href") || "";
      var imW = parseFloat(element.getAttribute("width"));
      var imH = parseFloat(element.getAttribute("height"));
      var imX = parseFloat(element.getAttribute("x")) || 0;
      var imY = parseFloat(element.getAttribute("y")) || 0;
      if (!isInDefs && alloc && typeof alloc.image === "function" &&
          /^data:image\//i.test(imHref) && isFinite(imW) && imW > 0 && isFinite(imH) && imH > 0) {
        var imName = alloc.image(imHref);
        if (imName) {
          if (myAlpha < 0.999) {
            var imGs = alloc(myAlpha, 1);
            if (imGs) cmds.push("/" + imGs + " gs");
          }
          var fim = function (n) { return (+n).toFixed(4); };
          cmds.push(fim(imW) + " 0 0 " + fim(-imH) + " " + fim(imX) + " " + fim(imY + imH) + " cm");
          cmds.push("/" + imName + " Do");
        }
      }
    } else if (tag === "use") {
      var href = element.getAttribute("href") || element.getAttribute("xlink:href");
      var id = href ? href.replace(/^#/, "") : null;
      // <use> can reference ANY element by id, not just <defs> children —
      // e.g. the Kazakhstan flag reuses an in-tree <path id="C"> via rotate
      // transforms. Fall back to an id lookup scoped to this SVG (NOT
      // document.getElementById: the SVG lives in an off-screen host inside
      // the main document, whose ids could collide).
      var useTarget = (id && definitions[id]) || scopedById(element, id);
      if (useTarget && useTarget !== element && __useExpandDepth < 24) {
        // SVG 1.1: <use x= y=> applies a translate AFTER the use's transform.
        var ux = parseFloat(element.getAttribute("x") || "0") || 0;
        var uy = parseFloat(element.getAttribute("y") || "0") || 0;
        if (ux || uy) cmds.push(new Matrix(1, 0, 0, 1, ux, uy).toString() + " cm");
        var useCtm = (ux || uy) ? ctmHere.clone().translate(ux, uy) : ctmHere;
        var clone = useTarget.cloneNode(true);
        clone.removeAttribute("id"); // the live clone must not shadow id lookups
        element.parentNode.insertBefore(clone, element);
        __useExpandDepth++;
        try {
          cmds.push.apply(cmds, processElement(clone, definitions, false, myAlpha, alloc, useCtm));
        } finally {
          __useExpandDepth--;
          element.parentNode.removeChild(clone);
        }
      }
    } else if (isGraphicalElement(tag)) {
      var fill = st.fill || (tag === "line" ? "none" : "black");
      var stroke = st.stroke || "none";
      // fill-opacity/stroke-opacity ARE inherited (getComputedStyle already
      // resolved that); element `opacity` rides in via myAlpha.
      var fillOpacity = parseFloat(st.fillOpacity == null ? 1 : st.fillOpacity);
      var strokeOpacity = parseFloat(st.strokeOpacity == null ? 1 : st.strokeOpacity);
      if (isNaN(fillOpacity)) fillOpacity = 1;
      if (isNaN(strokeOpacity)) strokeOpacity = 1;
      var fillAlpha = myAlpha * fillOpacity;
      var strokeAlpha = myAlpha * strokeOpacity;
      var strokeWidth = parseFloat(st.strokeWidth || "1");
      // Gradient paints (url(#...)): a TRUE axial/radial shading pattern when
      // the allocator can build one, else flat average-stop colour. MUST
      // branch BEFORE parseColor: its getComputedStyle fallback probe can't
      // parse url() and silently returns the app's inherited text colour —
      // every gradient fill came out the same dark gray.
      var fillIsRef = /url\s*\(/i.test(fill);
      var strokeIsRef = /url\s*\(/i.test(stroke);
      var fillShading = (fillIsRef && !isInDefs && alloc && typeof alloc.shading === "function")
        ? alloc.shading(fill, element, ctmHere) : null;
      var strokeShading = (strokeIsRef && !isInDefs && alloc && typeof alloc.shading === "function")
        ? alloc.shading(stroke, element, ctmHere) : null;
      var fillColor = fillShading ? null : (fillIsRef ? gradientAverageColor(fill, element) : parseColor(fill));
      var strokeColor = strokeShading ? null : (strokeIsRef ? gradientAverageColor(stroke, element) : parseColor(stroke));
      var hasFill = (fillShading !== null || fillColor !== null) && fillAlpha > 1e-6;
      var hasStroke = (strokeShading !== null || strokeColor !== null) && strokeWidth > 1e-6 && strokeAlpha > 1e-6;
      if (hasFill || hasStroke) {
        // Real alpha via /ExtGState (ca=fill, CA=stroke). One gs covers a B paint.
        if (!isInDefs && alloc && (fillAlpha < 0.999 || strokeAlpha < 0.999)) {
          var gsName = alloc(hasFill ? fillAlpha : 1, hasStroke ? strokeAlpha : 1);
          if (gsName) cmds.push("/" + gsName + " gs");
        }
        if (!isInDefs && hasStroke) {
          if (strokeShading) cmds.push("/Pattern CS /" + strokeShading + " SCN");
          else cmds.push(strokeColor.slice(0, 3).map(function (c) { return c.toFixed(3); }).join(" ") + " RG");
          if (strokeWidth > 0) cmds.push(strokeWidth.toFixed(3) + " w");
          var cap = { butt: 0, round: 1, square: 2 }[(st.strokeLinecap || "butt").toLowerCase()];
          if (cap) cmds.push(cap + " J");
          var join = { miter: 0, round: 1, bevel: 2 }[(st.strokeLinejoin || "miter").toLowerCase()];
          if (join) cmds.push(join + " j");
          var dash = st.strokeDasharray;
          if (dash && dash !== "none") {
            var arr = dash.split(/[\s,]+/).map(parseFloat).filter(function (n) { return !isNaN(n) && n > 1e-6; });
            if (arr.length) cmds.push("[" + arr.map(function (n) { return n.toFixed(3); }).join(" ") + "] 0 d");
          }
        }
        if (!isInDefs && hasFill) {
          if (fillShading) cmds.push("/Pattern cs /" + fillShading + " scn");
          else cmds.push(fillColor.slice(0, 3).map(function (c) { return c.toFixed(3); }).join(" ") + " rg");
        }
        var pathCmds = shapePathOps(element, tag);
        if (pathCmds.length && !isInDefs) {
          cmds.push.apply(cmds, pathCmds);
          var fillRule = st.fillRule || "nonzero";
          var paint = hasFill && hasStroke ? (fillRule === "evenodd" ? "B*" : "B") : (hasFill ? (fillRule === "evenodd" ? "f*" : "f") : "S");
          cmds.push(paint);
        }
      }
    }

    if (["g", "svg", "a"].indexOf(tag) >= 0 && element.hasChildNodes()) {
      Array.prototype.forEach.call(element.children, function (child) {
        cmds.push.apply(cmds, processElement(child, definitions, isInDefs, myAlpha, alloc, ctmHere));
      });
    }
    cmds.push("Q");
    return cmds;
  }

  function shapePathOps(element, tag) {
    var f = function (n) { return n.toFixed(3); };
    var num = function (a, d) { var v = parseFloat(element.getAttribute(a)); return isNaN(v) ? (d || 0) : v; };
    var K = 0.55228474983;
    if (tag === "path") { var d = element.getAttribute("d"); return d ? convertPathSegmentsToPDF(parsePathDataRobust(d)) : []; }
    if (tag === "rect") {
      var x = num("x"), y = num("y"), w = num("width"), h = num("height");
      return (w > 0 && h > 0) ? [f(x) + " " + f(y) + " " + f(w) + " " + f(h) + " re"] : [];
    }
    if (tag === "circle") {
      var cx = num("cx"), cy = num("cy"), r = num("r"); if (r <= 0) return [];
      var kr = K * r;
      return [
        f(cx) + " " + f(cy + r) + " m",
        f(cx + kr) + " " + f(cy + r) + " " + f(cx + r) + " " + f(cy + kr) + " " + f(cx + r) + " " + f(cy) + " c",
        f(cx + r) + " " + f(cy - kr) + " " + f(cx + kr) + " " + f(cy - r) + " " + f(cx) + " " + f(cy - r) + " c",
        f(cx - kr) + " " + f(cy - r) + " " + f(cx - r) + " " + f(cy - kr) + " " + f(cx - r) + " " + f(cy) + " c",
        f(cx - r) + " " + f(cy + kr) + " " + f(cx - kr) + " " + f(cy + r) + " " + f(cx) + " " + f(cy + r) + " c", "h"
      ];
    }
    if (tag === "ellipse") {
      var ecx = num("cx"), ecy = num("cy"), rx = num("rx"), ry = num("ry"); if (rx <= 0 || ry <= 0) return [];
      var kx = K * rx, ky = K * ry;
      return [
        f(ecx) + " " + f(ecy + ry) + " m",
        f(ecx + kx) + " " + f(ecy + ry) + " " + f(ecx + rx) + " " + f(ecy + ky) + " " + f(ecx + rx) + " " + f(ecy) + " c",
        f(ecx + rx) + " " + f(ecy - ky) + " " + f(ecx + kx) + " " + f(ecy - ry) + " " + f(ecx) + " " + f(ecy - ry) + " c",
        f(ecx - kx) + " " + f(ecy - ry) + " " + f(ecx - rx) + " " + f(ecy - ky) + " " + f(ecx - rx) + " " + f(ecy) + " c",
        f(ecx - rx) + " " + f(ecy + ky) + " " + f(ecx - kx) + " " + f(ecy + ry) + " " + f(ecx) + " " + f(ecy + ry) + " c", "h"
      ];
    }
    if (tag === "line") return [f(num("x1")) + " " + f(num("y1")) + " m", f(num("x2")) + " " + f(num("y2")) + " l"];
    if (tag === "polyline" || tag === "polygon") {
      var pts = (element.getAttribute("points") || "").trim().split(/[\s,]+/).map(Number).filter(function (n) { return !isNaN(n); });
      if (pts.length < 4) return [];
      var out = [f(pts[0]) + " " + f(pts[1]) + " m"];
      for (var i = 2; i + 1 < pts.length; i += 2) out.push(f(pts[i]) + " " + f(pts[i + 1]) + " l");
      if (tag === "polygon") out.push("h");
      return out;
    }
    return [];
  }

  // svgText + target box (points) -> { ops, width, height, ... }. `ops` draws
  // inside [0,0]..[width,height] in PDF space (y-up), origin bottom-left, so the
  // caller places it with `q sx 0 0 sy x y cm <ops> Q`. Needs a DOM (uses
  // getComputedStyle for the CSS cascade), so this runs in the browser only.
  function svgToPdfVector(svgText, boxW, boxH) {
    if (typeof window === "undefined" || typeof DOMParser === "undefined") return null;
    var doc = new DOMParser().parseFromString(String(svgText || "").trim(), "image/svg+xml");
    if (!doc || doc.getElementsByTagName("parsererror").length) return null;
    var svg = doc.documentElement;
    if (!svg || svg.tagName.toLowerCase() !== "svg") return null;

    // The SVG must be attached and rendered for getComputedStyle to resolve the
    // <style>/class cascade; keep it off-screen.
    var host = document.createElement("div");
    host.setAttribute("style", "position:fixed;left:-100000px;top:0;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;");
    document.body.appendChild(host);
    host.innerHTML = svg.outerHTML;
    var live = host.querySelector("svg");
    if (!live) { document.body.removeChild(host); return null; }

    try {
      var vb = (live.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
      var minX = 0, minY = 0, vbW, vbH;
      var attrW = parseFloat(live.getAttribute("width")) || 0;
      var attrH = parseFloat(live.getAttribute("height")) || 0;
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { minX = vb[0]; minY = vb[1]; vbW = vb[2]; vbH = vb[3]; }
      else { vbW = attrW || 100; vbH = attrH || 100; }
      var intrinsicW = attrW || vbW, intrinsicH = attrH || vbH;

      var definitions = {};
      var body = [];
      // /ExtGState allocator: dedup by (ca,CA), emit local names KPgs0.. that the
      // save path namespaces per element and registers in the page /Resources.
      var extGStates = {}, dedup = {}, counter = { n: 0 };
      var alloc = function (ca, CA) {
        ca = Math.max(0, Math.min(1, ca)); CA = Math.max(0, Math.min(1, CA));
        var key = ca.toFixed(3) + "|" + CA.toFixed(3);
        if (dedup[key]) return dedup[key];
        var name = "KPgs" + (counter.n++);
        dedup[key] = name;
        extGStates[name] = { ca: ca, CA: CA };
        return name;
      };
      // Image-XObject allocator for embedded <image> rasters: dedup by data
      // URL, local names KPim0.. — namespaced per element and embedded as real
      // XObjects by the save path (same lifecycle as the ExtGState names).
      var images = {}, imgDedup = {}, imgCounter = { n: 0 };
      alloc.image = function (dataUrl) {
        var key = String(dataUrl || "");
        if (!key) return null;
        if (imgDedup[key]) return imgDedup[key];
        var name = "KPim" + (imgCounter.n++);
        imgDedup[key] = name;
        images[name] = key;
        return name;
      };
      // TRUE gradient allocator: url(#linear/radialGradient) -> a local /KPshN
      // shading-pattern slot (PatternType 2, ShadingType 2/3). The def stores
      // coords + stops + the matrix from gradient space down to the OPS box --
      // a PDF pattern /Matrix maps to PAGE space (the CTM at fill time is
      // ignored), so the save path composes the element placement on top.
      // Returns null (-> flat-average fallback) for non-pad spreadMethod or a
      // zero-area objectBoundingBox target.
      var shadings = {}, shCounter = { n: 0 };
      alloc.shading = function (paintRef, element, ctmAtPaint) {
        var m = /url\(\s*["']?#([^"')\s]+)["']?\s*\)/.exec(String(paintRef || ""));
        var node = m ? scopedById(element, m[1]) : null;
        if (!node) return null;
        var gtag = node.tagName.toLowerCase().replace(/^svg:/, "");
        if (gtag !== "lineargradient" && gtag !== "radialgradient") return null;
        // Attribute lookup with href/xlink:href template inheritance.
        var chainAttr = function (n, attr) {
          var hops = 0;
          while (n && hops++ < 8) {
            var v = n.getAttribute(attr);
            if (v != null && v !== "") return v;
            var href = n.getAttribute("href") || n.getAttribute("xlink:href");
            n = (href && href.charAt(0) === "#") ? scopedById(element, href.slice(1)) : null;
          }
          return null;
        };
        var spread = chainAttr(node, "spreadMethod");
        if (spread && spread !== "pad") return null; // reflect/repeat -> flat fallback
        var stopsHost = node, hops = 0;
        while (stopsHost && !stopsHost.querySelector("stop") && hops++ < 8) {
          var sh = stopsHost.getAttribute("href") || stopsHost.getAttribute("xlink:href");
          stopsHost = (sh && sh.charAt(0) === "#") ? scopedById(element, sh.slice(1)) : null;
        }
        if (!stopsHost) return null;
        var stopEls = stopsHost.querySelectorAll("stop");
        if (!stopEls.length) return null;
        var stops = [];
        Array.prototype.forEach.call(stopEls, function (sEl) {
          var sc = null;
          try { sc = window.getComputedStyle(sEl).stopColor; } catch (_) {}
          var c = parseColor(sc || sEl.getAttribute("stop-color") || "black");
          if (!c) return;
          var off = String(sEl.getAttribute("offset") || "0");
          var t = parseFloat(off);
          if (/%\s*$/.test(off)) t /= 100;
          if (!isFinite(t)) t = 0;
          stops.push({ t: Math.max(0, Math.min(1, t)), rgb: c.slice(0, 3) });
        });
        if (!stops.length) return null;
        // SVG clamps each stop offset to >= its predecessor.
        for (var si = 1; si < stops.length; si++) if (stops[si].t < stops[si - 1].t) stops[si].t = stops[si - 1].t;
        var oBB = (chainAttr(node, "gradientUnits") || "objectBoundingBox") !== "userSpaceOnUse";
        // Length parser: % of the unit box (oBB) or of the viewport (userSpace;
        // 'r' uses the SVG normalized-diagonal convention).
        var plen = function (v, def, axis) {
          if (v == null || v === "") v = def;
          var n = parseFloat(v);
          if (!isFinite(n)) { v = def; n = parseFloat(def) || 0; }
          if (/%\s*$/.test(String(v))) {
            n = n / 100;
            if (!oBB) n *= (axis === "x" ? vbW : axis === "y" ? vbH : Math.sqrt((vbW * vbW + vbH * vbH) / 2));
          }
          return n;
        };
        var type, coords;
        if (gtag === "lineargradient") {
          type = 2;
          coords = [
            plen(chainAttr(node, "x1"), "0%", "x"), plen(chainAttr(node, "y1"), "0%", "y"),
            plen(chainAttr(node, "x2"), "100%", "x"), plen(chainAttr(node, "y2"), "0%", "y")
          ];
        } else {
          type = 3;
          var gcx = plen(chainAttr(node, "cx"), "50%", "x");
          var gcy = plen(chainAttr(node, "cy"), "50%", "y");
          var gr = plen(chainAttr(node, "r"), "50%", "r");
          var gfxA = chainAttr(node, "fx"), gfyA = chainAttr(node, "fy");
          var gfx = gfxA == null ? gcx : plen(gfxA, "50%", "x");
          var gfy = gfyA == null ? gcy : plen(gfyA, "50%", "y");
          coords = [gfx, gfy, 0, gcx, gcy, Math.max(1e-6, gr)];
        }
        var mtx = ctmAtPaint ? ctmAtPaint.clone() : new Matrix();
        if (oBB) {
          var bb = null;
          try { bb = element.getBBox(); } catch (_) { bb = null; }
          if (!bb || !(bb.width > 0) || !(bb.height > 0)) return null;
          mtx.multiply(new Matrix(bb.width, 0, 0, bb.height, bb.x, bb.y));
        }
        var gt = parseTransform(chainAttr(node, "gradientTransform"));
        if (!gt.isIdentity()) mtx.multiply(gt);
        var name = "KPsh" + (shCounter.n++);
        shadings[name] = { type: type, coords: coords, stops: stops, matrix: mtx.m.slice() };
        return name;
      };
      // Flip SVG (y-down from the viewBox top-left) into a PDF box of size
      // (vbW, vbH), y-up from the bottom-left: px = ux - minX, py = vbH-(uy-minY).
      var flip = new Matrix(1, 0, 0, -1, -minX, vbH + minY);
      Array.prototype.forEach.call(live.children, function (child) {
        body.push.apply(body, processElement(child, definitions, false, 1, alloc, flip));
      });
      if (!body.length) return null;
      var ops = flip.toString() + " cm\n" + body.join("\n") + "\n";
      var hasExt = false; for (var k in extGStates) { hasExt = true; break; }
      var hasImg = false; for (var k2 in images) { hasImg = true; break; }
      var hasSh = false; for (var k3 in shadings) { hasSh = true; break; }
      return { ops: ops, width: vbW, height: vbH, intrinsicWidth: intrinsicW, intrinsicHeight: intrinsicH, extGStates: hasExt ? extGStates : null, images: hasImg ? images : null, shadings: hasSh ? shadings : null };
    } finally {
      document.body.removeChild(host);
    }
  }


  // Serialize a gradient def ({type, coords, stops, matrix}) into a complete
  // << /Type /Pattern /PatternType 2 ... >> dict string (function dicts are
  // streamless, so everything inlines). `matrix` must already be the FINAL
  // pattern-space -> page-space transform (element placement composed in).
  // Shared by the editor save paths and the SVG-as-document importer.
  function shadingPatternDictStr(def) {
    var fmt = function (n) { var v = (+n).toFixed(6).replace(/\.?0+$/, ""); return v === "" || v === "-" ? "0" : v; };
    var col = function (rgb) { return "[" + rgb.map(function (c) { return (+c).toFixed(4); }).join(" ") + "]"; };
    var ramp = function (c0, c1) { return "<< /FunctionType 2 /Domain [0 1] /C0 " + col(c0) + " /C1 " + col(c1) + " /N 1 >>"; };
    var s = (def.stops || []).map(function (st) { return { t: +st.t, rgb: st.rgb }; });
    var fn;
    if (!s.length) fn = ramp([0, 0, 0], [0, 0, 0]);
    else if (s.length === 1) fn = ramp(s[0].rgb, s[0].rgb);
    else {
      if (s[0].t > 0) s.unshift({ t: 0, rgb: s[0].rgb });
      if (s[s.length - 1].t < 1) s.push({ t: 1, rgb: s[s.length - 1].rgb });
      // Type 3 Bounds must strictly increase -- nudge hard stops apart.
      for (var i = 1; i < s.length; i++) if (s[i].t <= s[i - 1].t) s[i].t = Math.min(1, s[i - 1].t + 1e-4);
      if (s.length === 2) fn = ramp(s[0].rgb, s[1].rgb);
      else {
        var funcs = [], bounds = [], encode = [];
        for (var j = 0; j < s.length - 1; j++) {
          funcs.push(ramp(s[j].rgb, s[j + 1].rgb));
          if (j > 0) bounds.push((+s[j].t).toFixed(5));
          encode.push("0 1");
        }
        fn = "<< /FunctionType 3 /Domain [0 1] /Functions [" + funcs.join(" ") + "] /Bounds [" + bounds.join(" ") + "] /Encode [" + encode.join(" ") + "] >>";
      }
    }
    return "<< /Type /Pattern /PatternType 2 /Matrix [" + def.matrix.map(fmt).join(" ") + "] /Shading << /ShadingType " + (def.type === 3 ? 3 : 2) +
      " /ColorSpace /DeviceRGB /Coords [" + def.coords.map(fmt).join(" ") + "] /Extend [true true] /Function " + fn + " >> >>";
  }

  if (typeof window !== "undefined") {
    window.__svgToPdfVector = svgToPdfVector;
    window.__svgPathToPdfOps = svgPathToPdfOps;
    window.__svgShadingPatternDictStr = shadingPatternDictStr;
    // Version marker so it's trivial to confirm the browser loaded the latest
    // build (check `window.__svgToPdfVectorVersion` in the console).
    window.__svgToPdfVectorVersion = "20260721-svgvec-12";
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { svgPathToPdfOps: svgPathToPdfOps, parsePathDataRobust: parsePathDataRobust, convertPathSegmentsToPDF: convertPathSegmentsToPDF, convertArcToCubicBeziers: convertArcToCubicBeziers, parseColor: parseColor };
  }
})();
