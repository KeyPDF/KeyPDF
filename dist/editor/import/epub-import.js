"use strict";
// Self-contained EPUB -> HTML converter for KeyPDF's file import.
//
// An EPUB is a ZIP of XHTML chapters + CSS + images (+ optional fonts), with a
// package manifest (.opf) whose <spine> gives the reading order. KeyPDF already
// turns an HTML *string* into a fully rendered, editable PDF (see
// htmlStringToPdfBytes in main.js, shared by the .html, .md and .docx importers).
// So all this module has to do is:
//   1. unzip the EPUB (fully offline via window.fflate.unzipSync),
//   2. find + parse the .opf to get the spine reading order,
//   3. inline every chapter's relative resources (images, CSS, @font-face,
//      url()s) as data URIs so they survive the off-screen iframe (whose base
//      URL is about:blank and can't see the zip), and
//   4. concatenate the chapter bodies (in spine order) into ONE styled HTML
//      document and hand it to the existing HTML -> PDF pipeline.
//
// The whole book is converted; the downstream pipeline slices the resulting tall
// document into pages by height, so a long book becomes a long PDF.
(function () {
  function getFflate() {
    if (typeof window !== "undefined" && window.fflate) return window.fflate;
    if (typeof self !== "undefined" && self.fflate) return self.fflate;
    return null;
  }

  // ---- zip path helpers -----------------------------------------------------
  function dirname(path) {
    var i = String(path || "").lastIndexOf("/");
    return i < 0 ? "" : path.slice(0, i);
  }
  // Resolve a relative href (rel) against the directory of the file that
  // references it (base), collapsing "." and "..". Returns null for things that
  // are already absolute (http:, https:, data:) or empty/fragment-only.
  function resolvePath(base, rel) {
    rel = String(rel == null ? "" : rel).trim();
    if (!rel || rel.charAt(0) === "#") return null;
    if (/^[a-z][a-z0-9+.\-]*:/i.test(rel)) return null; // absolute scheme
    rel = rel.replace(/[#?].*$/, ""); // drop fragment / query
    if (!rel) return null;
    var parts = (base ? base.split("/") : []).concat(rel.split("/"));
    var stack = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p === "" || p === ".") continue;
      if (p === "..") stack.pop();
      else stack.push(p);
    }
    return stack.join("/");
  }
  // Look up a zip entry tolerantly: exact, percent-decoded, then case-insensitive.
  function findEntry(files, path) {
    if (path == null) return null;
    if (files[path]) return files[path];
    try { var d = decodeURIComponent(path); if (files[d]) return files[d]; } catch (e) { /* ignore */ }
    var lower = String(path).toLowerCase();
    for (var k in files) if (Object.prototype.hasOwnProperty.call(files, k) && k.toLowerCase() === lower) return files[k];
    return null;
  }

  // ---- mime + data URIs -----------------------------------------------------
  var EXT_MIME = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", tif: "image/tiff",
    tiff: "image/tiff", ico: "image/x-icon", avif: "image/avif",
    css: "text/css", otf: "font/otf", ttf: "font/ttf", woff: "font/woff",
    woff2: "font/woff2"
  };
  function mimeForPath(path) {
    var m = String(path || "").toLowerCase().match(/\.([a-z0-9]+)$/);
    return (m && EXT_MIME[m[1]]) || "application/octet-stream";
  }
  function bytesToDataUri(bytes, mime) {
    var bin = "";
    var CHUNK = 0x8000;
    for (var i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return "data:" + (mime || "application/octet-stream") + ";base64," + btoa(bin);
  }

  // Resolve a zip resource to a data URI, memoized. CSS is recursed into so its
  // url()s (background images, @font-face fonts) also become data URIs.
  function resourceDataUri(zipPath, ctx) {
    if (zipPath == null) return null;
    if (Object.prototype.hasOwnProperty.call(ctx.cache, zipPath)) return ctx.cache[zipPath];
    ctx.cache[zipPath] = null; // guard against cyclic CSS @import
    var entry = findEntry(ctx.files, zipPath);
    if (!entry) return null;
    var mime = mimeForPath(zipPath);
    var uri;
    if (mime === "text/css") {
      var css = rewriteCssUrls(ctx.ff.strFromU8(entry), dirname(zipPath), ctx);
      uri = bytesToDataUri(ctx.ff.strToU8(css), "text/css");
    } else {
      uri = bytesToDataUri(entry, mime);
    }
    ctx.cache[zipPath] = uri;
    return uri;
  }

  // Rewrite url(...) (and simple @import "..."), resolving against cssDir.
  function rewriteCssUrls(css, cssDir, ctx) {
    css = String(css || "").replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, function (m, q, ref) {
      if (/^(data:|https?:)/i.test(ref.trim())) return m;
      var du = resourceDataUri(resolvePath(cssDir, ref), ctx);
      return du ? 'url("' + du + '")' : m;
    });
    css = css.replace(/@import\s+(?:url\()?\s*(['"])([^'"]+)\1\s*\)?\s*;/gi, function (m, q, ref) {
      if (/^(data:|https?:)/i.test(ref.trim())) return m;
      var du = resourceDataUri(resolvePath(cssDir, ref), ctx);
      return du ? '@import url("' + du + '");' : m;
    });
    return css;
  }

  // ---- OPF parsing ----------------------------------------------------------
  function parseXml(text) {
    var doc = new DOMParser().parseFromString(String(text || ""), "application/xml");
    if (doc.getElementsByTagName("parsererror").length) {
      // Fall back to lenient HTML parsing (some EPUBs ship slightly malformed XML).
      doc = new DOMParser().parseFromString(String(text || ""), "text/html");
    }
    return doc;
  }
  // Namespace-agnostic local-name lookup (OPF/container use varied prefixes).
  function tagsByLocal(root, local) {
    var out = [];
    var all = root.getElementsByTagName("*");
    for (var i = 0; i < all.length; i++) {
      var ln = (all[i].localName || all[i].nodeName || "").toLowerCase();
      if (ln === local) out.push(all[i]);
    }
    return out;
  }

  function findOpfPath(files, ff) {
    var container = findEntry(files, "META-INF/container.xml");
    if (container) {
      var cdoc = parseXml(ff.strFromU8(container));
      var roots = tagsByLocal(cdoc, "rootfile");
      for (var i = 0; i < roots.length; i++) {
        var fp = roots[i].getAttribute("full-path");
        if (fp) return fp;
      }
    }
    // Fallback: first *.opf anywhere in the archive.
    for (var k in files) {
      if (Object.prototype.hasOwnProperty.call(files, k) && /\.opf$/i.test(k)) return k;
    }
    return null;
  }

  // ---- chapter resource inlining --------------------------------------------
  // Walk a parsed chapter, inline its <img>/<svg image> srcs, pull its linked
  // stylesheets (collected once globally), inline <style> url()s, drop scripts.
  function processChapter(chapterDoc, chapterDir, ctx, cssOut, cssSeen) {
    var body = chapterDoc.body || chapterDoc.documentElement;
    if (!body) return "";

    // <link rel="stylesheet"> -> collect CSS (deduped by resolved path within
    // the given cssSeen scope: per-chapter for standalone docs, global for the
    // whole-book doc).
    var allLinks = chapterDoc.getElementsByTagName("link");
    for (var li = 0; li < allLinks.length; li++) {
      var ln = allLinks[li];
      var rel = (ln.getAttribute("rel") || "").toLowerCase();
      var href = ln.getAttribute("href");
      if (rel.indexOf("stylesheet") === -1 || !href) continue;
      var cssPath = resolvePath(chapterDir, href);
      if (cssPath == null || cssSeen[cssPath]) continue;
      var entry = findEntry(ctx.files, cssPath);
      if (!entry) continue;
      cssSeen[cssPath] = true;
      cssOut.push(rewriteCssUrls(ctx.ff.strFromU8(entry), dirname(cssPath), ctx));
    }

    // Inline <style> blocks (rewrite their url()s).
    var styles = chapterDoc.getElementsByTagName("style");
    for (var si = 0; si < styles.length; si++) {
      cssOut.push(rewriteCssUrls(styles[si].textContent || "", chapterDir, ctx));
    }

    // Drop scripts entirely.
    var scripts = body.getElementsByTagName("script");
    for (var ki = scripts.length - 1; ki >= 0; ki--) scripts[ki].parentNode.removeChild(scripts[ki]);

    // <img src> -> data URI.
    var imgs = body.getElementsByTagName("img");
    for (var ii = 0; ii < imgs.length; ii++) {
      var isrc = imgs[ii].getAttribute("src");
      if (!isrc || /^(data:|https?:)/i.test(isrc)) continue;
      var du = resourceDataUri(resolvePath(chapterDir, isrc), ctx);
      if (du) imgs[ii].setAttribute("src", du);
    }

    // SVG <image xlink:href|href> -> data URI (cover pages often use this).
    var svgImgs = body.getElementsByTagName("image");
    for (var vi = 0; vi < svgImgs.length; vi++) {
      var el = svgImgs[vi];
      var vref = el.getAttribute("xlink:href") || el.getAttributeNS && el.getAttributeNS("http://www.w3.org/1999/xlink", "href") || el.getAttribute("href");
      if (!vref || /^(data:|https?:)/i.test(vref)) continue;
      var vdu = resourceDataUri(resolvePath(chapterDir, vref), ctx);
      if (vdu) {
        if (el.getAttribute("xlink:href") != null) el.setAttribute("xlink:href", vdu);
        else el.setAttribute("href", vdu);
      }
    }

    return body.innerHTML;
  }

  var EPUB_CSS = [
    "@font-face{font-family:Arimo;src:url('./basettffonts/sans/Arimo-Regular.ttf') format('truetype');font-weight:400;font-style:normal;}",
    "@font-face{font-family:Arimo;src:url('./basettffonts/sans/Arimo-Bold.ttf') format('truetype');font-weight:700;font-style:normal;}",
    "@font-face{font-family:Arimo;src:url('./basettffonts/sans/Arimo-Italic.ttf') format('truetype');font-weight:400;font-style:italic;}",
    "@font-face{font-family:Arimo;src:url('./basettffonts/sans/Arimo-BoldItalic.ttf') format('truetype');font-weight:700;font-style:italic;}",
    "@font-face{font-family:'NotoSansSymbols2';src:url('./basettffonts/symbol/NotoSansSymbols2-Subset.ttf') format('truetype');}",
    "@page{size:8.5in 11in;margin:0;}",
    "html,body{margin:0;padding:0;background:#fff;}",
    // Fixed 816px content column (matches the .md importer) so the downstream
    // scale is the same 0.75 and text isn't shrunk by an over-wide book stylesheet.
    ".epub-doc{box-sizing:border-box;width:816px;margin:0 auto;padding:72px 72px 0;",
    "font-family:Arimo,'NotoSansSymbols2',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1f2328;background:#fff;",
    // Break long unbreakable tokens (inline code, URLs) instead of letting them
    // overflow the column: an overflow widens body.scrollWidth, which shrinks the
    // whole-page scale and makes ALL text tiny.
    "overflow-wrap:break-word;word-wrap:break-word;}",
    // Never let any book content blow out the fixed 816px column.
    ".epub-doc *{max-width:100%;}",
    ".epub-doc img,.epub-doc svg{height:auto;}",
    ".epub-doc img{vertical-align:middle;}",
    ".epub-doc pre,.epub-doc tt,.epub-doc code,.epub-doc kbd,.epub-doc samp{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;}",
    ".epub-doc table{table-layout:fixed;width:100%;border-collapse:collapse;}",
    ".epub-doc td,.epub-doc th{overflow-wrap:anywhere;word-break:break-word;}",
    // Visual separation between spine documents (chapters flow continuously; the
    // pipeline paginates by height, so this just gives breathing room).
    ".epub-chapter{padding-bottom:48px;}",
    ".epub-chapter + .epub-chapter{border-top:0;margin-top:0;}"
  ].join("");

  function textOfFirst(doc, local) {
    var els = tagsByLocal(doc, local);
    return els.length ? (els[0].textContent || "").trim() : "";
  }

  function escAttr(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function wrapDoc(title, css, bodyInner) {
    return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>" + escAttr(title) +
      "</title><style>" + css + "</style></head><body><div class=\"epub-doc\">" + bodyInner + "</div></body></html>";
  }

  // Core: unzip, resolve the spine, and process each spine document into
  // { body, css, src }. Returns { bookTitle, chapters }. Both public entry
  // points are thin wrappers over this so per-chapter and whole-book output stay
  // identical apart from how they're packaged.
  function extractChapters(buf, title) {
    var ff = getFflate();
    if (!ff || typeof ff.unzipSync !== "function") {
      throw new Error("EPUB import needs fflate.unzipSync, which is unavailable.");
    }
    var u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var files = ff.unzipSync(u8);

    var opfPath = findOpfPath(files, ff);
    if (!opfPath) throw new Error("EPUB is missing its .opf package file.");
    var opfEntry = findEntry(files, opfPath);
    if (!opfEntry) throw new Error("EPUB .opf package file could not be read.");
    var opf = parseXml(ff.strFromU8(opfEntry));
    var opfDir = dirname(opfPath);

    // manifest: id -> { href (zip path), type }
    var manifest = {};
    var items = tagsByLocal(opf, "item");
    for (var i = 0; i < items.length; i++) {
      var id = items[i].getAttribute("id");
      var href = items[i].getAttribute("href");
      if (!id || !href) continue;
      manifest[id] = {
        path: resolvePath(opfDir, href),
        type: (items[i].getAttribute("media-type") || "").toLowerCase()
      };
    }

    // spine: ordered idrefs -> chapter zip paths
    var spinePaths = [];
    var itemrefs = tagsByLocal(opf, "itemref");
    for (var s = 0; s < itemrefs.length; s++) {
      var ref = manifest[itemrefs[s].getAttribute("idref")];
      if (ref && ref.path) spinePaths.push(ref);
    }
    // Fallback: if no usable spine, take every xhtml/html item in manifest order.
    if (!spinePaths.length) {
      for (var mid in manifest) {
        if (!Object.prototype.hasOwnProperty.call(manifest, mid)) continue;
        var it = manifest[mid];
        if (/x?html/.test(it.type) || /\.x?html?$/i.test(it.path || "")) spinePaths.push(it);
      }
    }
    if (!spinePaths.length) throw new Error("EPUB has no readable chapters.");

    var ctx = { files: files, ff: ff, cache: {} };
    var chapters = [];
    for (var c = 0; c < spinePaths.length; c++) {
      var chPath = spinePaths[c].path;
      var entry = findEntry(files, chPath);
      if (!entry) continue;
      var html = "", css = [];
      try {
        // text/html parsing is lenient and gives us a real <body>/computed DOM.
        var chDoc = new DOMParser().parseFromString(ff.strFromU8(entry), "text/html");
        html = processChapter(chDoc, dirname(chPath), ctx, css, {});
      } catch (e) {
        html = "";
      }
      if (html && /\S/.test(html)) chapters.push({ body: html, css: css, src: chPath });
    }
    if (!chapters.length) throw new Error("EPUB chapters were empty after parsing.");

    return { bookTitle: textOfFirst(opf, "title") || title || "EPUB", chapters: chapters };
  }

  // Each spine document becomes its OWN standalone HTML document. The importer
  // renders these one at a time so the first pages can show immediately and so
  // every chapter starts on a fresh PDF page (no chapter shares a page with
  // another). Returns { title, chapterDocs: [htmlString, ...] }.
  function epubToChapterDocuments(buf, title) {
    var data = extractChapters(buf, title);
    var docs = data.chapters.map(function (ch) {
      // Book stylesheets first, normalizing EPUB_CSS LAST so the 816px column +
      // max-width clamps always win over the book's own rules.
      var css = ch.css.join("\n") + "\n" + EPUB_CSS;
      var body = '<div class="epub-chapter" data-epub-src="' + escAttr(ch.src) + '">' + ch.body + "</div>";
      return wrapDoc(data.bookTitle, css, body);
    });
    return { title: data.bookTitle, chapterDocs: docs };
  }

  // Whole book as a single HTML document (fallback / non-incremental callers).
  function epubToHtmlDocument(buf, title) {
    var data = extractChapters(buf, title);
    var cssSeen = {}, css = [], bodies = [];
    data.chapters.forEach(function (ch) {
      ch.css.forEach(function (block) {
        if (cssSeen[block]) return; // de-dupe identical stylesheet text across chapters
        cssSeen[block] = true;
        css.push(block);
      });
      bodies.push('<div class="epub-chapter" data-epub-src="' + escAttr(ch.src) + '">' + ch.body + "</div>");
    });
    return wrapDoc(data.bookTitle, css.join("\n") + "\n" + EPUB_CSS, bodies.join("\n"));
  }

  if (typeof window !== "undefined") {
    window.__keypdfEpubToHtmlDocument = window.__keypdfEpubToHtmlDocument || epubToHtmlDocument;
    window.__keypdfEpubToChapterDocuments = window.__keypdfEpubToChapterDocuments || epubToChapterDocuments;
  }
})();
