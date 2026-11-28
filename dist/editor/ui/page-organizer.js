"use strict";

(function () {
  // ── State ──────────────────────────────────────────────────────────────────
  // pages: array in display order, each { origPageNum (1-based), rotation (0|90|180|270), pdfIndex (0=current) }
  // extraPdfs: array of {bytes, pageCount} for appended PDFs not yet committed
  let orgPages = null;
  let extraPdfs = [];
  let dragSrcIdx = null;
  let thumbObserver = null;
  let openRenderToken = 0;
  let gridBuildSeq = 0; // cancels in-flight chunked grid builds on re-render/close

  // ── Helpers ────────────────────────────────────────────────────────────────
  async function getPdfBytes() {
    const jsonEditor = window.__pdfJsonPageEditor;
    if (jsonEditor &&
        typeof jsonEditor.hasModel === "function" &&
        jsonEditor.hasModel() &&
        typeof jsonEditor.generatePdf === "function") {
      const generated = await jsonEditor.generatePdf();
      if (generated instanceof Uint8Array && generated.length) return generated;
    }
    if (typeof window.__pdfAutoSaveEditsIfNeeded === "function") {
      try { await window.__pdfAutoSaveEditsIfNeeded(false); } catch (err) {
        console.warn("[PageOrganizer] pending edit autosave failed; using current PDF bytes", err);
      }
    }
    const b = window.__pdfFileBytes;
    if (!(b instanceof Uint8Array) || b.length === 0) throw new Error("No PDF loaded");
    return b;
  }

  function getPageCount() {
    if (typeof window.__pdfGetPageCount === "function") return Math.max(0, Number(window.__pdfGetPageCount()) || 0);
    return Math.max(0, Number(document.getElementById("pageSel")?.max) || 0);
  }

  function currentName() {
    return (window.__currentPdfFileName__ || "document.pdf").replace(/\.pdf$/i, "") + "-organized.pdf";
  }

  function markStructuralChangeSavedToWorkingCopy() {
    window.__pdfHasUnsavedStructuralChanges = true;
    const saveBtn = document.getElementById("savePdfBtn");
    if (saveBtn) {
      saveBtn.style.display = "inline-flex";
      saveBtn.disabled = false;
    }
  }

  // ── Open ───────────────────────────────────────────────────────────────────
  async function open() {
    const count = getPageCount();
    if (!count) { alert("No PDF is loaded."); return; }

    // Bake any pending in-editor edits into the working PDF bytes FIRST, so the
    // organiser's thumbnails reflect them. The thumbnails render via
    // __pdfRenderPageThumbnail, which reads the main viewer's parse state — that
    // still held the PRE-edit page, so edits were invisible in the preview yet
    // present on save (save regenerates from the model). Applying + re-parsing
    // here makes preview and save agree.
    try {
      const ed = window.__pdfJsonPageEditor;
      if (ed && typeof ed.hasModel === "function" && ed.hasModel() &&
          typeof ed.generatePdf === "function" &&
          typeof window.__pdfApplyUpdatedPdfBytes === "function") {
        const bytes = await ed.generatePdf();
        if (bytes instanceof Uint8Array && bytes.length) {
          await window.__pdfApplyUpdatedPdfBytes(bytes);
          if (typeof ed.acceptSavedPdf === "function") ed.acceptSavedPdf(bytes);
        }
      }
    } catch (err) {
      console.warn("[PageOrganizer] flushing edits before preview failed", err);
    }

    openRenderToken++;
    extraPdfs = [];
    const modal = document.getElementById("pageOrgModal");
    const grid = document.getElementById("pageOrgGrid");
    if (grid) grid.innerHTML = "";
    const badge = document.getElementById("pageOrgCount");
    if (badge) badge.textContent = `${count} page${count !== 1 ? "s" : ""}`;
    modal.style.display = "flex";
    document.body.style.overflow = "hidden";
    const rangeInput = document.getElementById("pageOrgRange");
    if (rangeInput) rangeInput.value = "";
    const token = openRenderToken;
    requestAnimationFrame(() => {
      if (token !== openRenderToken) return;
      orgPages = Array.from({ length: count }, (_, i) => ({
        origPageNum: i + 1,   // 1-based index into source PDF 0
        pdfIndex: 0,
        rotation: 0,
        selected: false
      }));
      renderGrid();
      // Background prewarm: render every page's thumbnail into the bitmap cache
      // ahead of the user's scroll, so scrolling lands on cached bitmaps (~10ms)
      // instead of full renders (200ms-8s). Starts after the visible screenful
      // has had time to render, walks top-to-bottom (matching scroll direction),
      // yields between pages so the UI stays responsive, and aborts the moment
      // the organizer closes. KILL SWITCH: window.__KP_THUMB_PREWARM = false.
      setTimeout(() => { prewarmThumbs(token, count); }, 700);
    });
  }

  async function prewarmThumbs(token, count) {
    if (window.__KP_THUMB_PREWARM === false) return;
    if (typeof window.__pdfRenderPageThumbnail !== "function" ||
        typeof window.__pdfThumbCacheHas !== "function" ||
        typeof window.__pdfThumbCacheStats !== "function") return;
    // Long-doc discipline: each prewarm render blocks the main thread for its
    // full duration (200-800ms), so a blind 1..N walk over a 1800-page doc means
    // ~20 minutes of constant background jank. Instead: (a) only run while the
    // user is NOT scrolling, (b) wait for an idle slot between renders, and
    // (c) always pick the next un-cached page AT/AFTER the current viewport
    // (wrapping to earlier pages last) so the warm region tracks where the user
    // actually is instead of grinding top-down.
    const grid = document.getElementById("pageOrgGrid");
    let lastScrollAt = 0;
    const onScroll = () => { lastScrollAt = performance.now(); };
    if (grid) grid.addEventListener("scroll", onScroll, { passive: true });
    const idleSlot = () => new Promise((resolve) => {
      if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve(), { timeout: 600 });
      else setTimeout(resolve, 120);
    });
    const topVisibleIdx = () => {
      if (!grid) return 0;
      const cards = grid.querySelectorAll(".porg-card");
      const gr = grid.getBoundingClientRect();
      for (let i = 0; i < cards.length; i++) {
        if (cards[i].getBoundingClientRect().bottom > gr.top) return i;
      }
      return 0;
    };
    const attempted = new Set(); // never retry a page this run (failed renders would loop)
    try {
      for (let iter = 0; iter < count + 16; iter++) {
        if (token !== openRenderToken) return;              // organizer closed/reopened
        if (window.__KP_THUMB_PREWARM === false) return;    // turned off mid-run
        const stats = window.__pdfThumbCacheStats();
        if (stats && stats.usedMB >= stats.budgetMB * 0.9) return; // budget nearly full
        if (performance.now() - lastScrollAt < 500) {       // user is scrolling — back off
          await new Promise((r) => setTimeout(r, 250));
          iter--; // waiting isn't an attempt
          continue;
        }
        // An on-demand (visible) thumb is mid-render: never compete with it — the
        // user is waiting on that one, prewarm is speculative.
        if (document.querySelector('.porg-canvas[data-thumb-state="rendering"]')) {
          await new Promise((r) => setTimeout(r, 150));
          iter--;
          continue;
        }
        const start = topVisibleIdx();
        let next = -1;
        for (let i = start; i < count; i++) { const p = i + 1; if (!attempted.has(p) && !window.__pdfThumbCacheHas(p)) { next = p; break; } }
        if (next < 0) for (let i = 0; i < start; i++) { const p = i + 1; if (!attempted.has(p) && !window.__pdfThumbCacheHas(p)) { next = p; break; } }
        if (next < 0) return;                               // everything reachable is cached
        attempted.add(next);
        try {
          // Detached canvas: the render's only lasting effect is the cache entry.
          await window.__pdfRenderPageThumbnail(next, document.createElement("canvas"));
        } catch (_) { /* prewarm is best-effort */ }
        await idleSlot();
      }
    } finally {
      if (grid) grid.removeEventListener("scroll", onScroll);
    }
  }

  // ── Close ──────────────────────────────────────────────────────────────────
  function close() {
    openRenderToken++;
    if (thumbObserver) {
      try { thumbObserver.disconnect(); } catch (_) {}
      thumbObserver = null;
    }
    document.getElementById("pageOrgModal").style.display = "none";
    document.body.style.overflow = "";
    orgPages = null;
    extraPdfs = [];
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  function renderGrid() {
    const grid = document.getElementById("pageOrgGrid");
    grid.innerHTML = "";
    if (thumbObserver) {
      try { thumbObserver.disconnect(); } catch (_) {}
      thumbObserver = null;
    }

    // Build cards in CHUNKS across frames: 1826 cards × (~10 DOM nodes + 2 SVG
    // innerHTML parses each) built synchronously froze the tab for seconds on
    // long docs. 150 cards/frame keeps each slice ~10-20ms so open feels instant;
    // gridBuildSeq cancels a stale build when renderGrid re-runs or close() nulls
    // orgPages mid-build.
    const buildTok = ++gridBuildSeq;
    const buildCard = (page, idx) => {
      const card = document.createElement("div");
      card.className = "porg-card";
      card.draggable = true;
      card.dataset.idx = idx;
      if (page.selected) card.classList.add("selected");

      // Selection checkbox (range/extract/rotate operate on selected pages)
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "porg-check";
      check.checked = !!page.selected;
      check.title = "Select page";
      check.addEventListener("click", (e) => e.stopPropagation());
      check.addEventListener("change", () => {
        page.selected = check.checked;
        card.classList.toggle("selected", check.checked);
        updateSelCount();
      });
      card.appendChild(check);

      // Thumbnail wrapper (for rotation CSS)
      const thumbWrap = document.createElement("div");
      thumbWrap.className = "porg-thumb-wrap";
      thumbWrap.addEventListener("click", () => {
        page.selected = !page.selected;
        check.checked = page.selected;
        card.classList.toggle("selected", page.selected);
        updateSelCount();
      });

      const canvas = document.createElement("canvas");
      canvas.className = "porg-canvas";
      // Start at 1x1: an unsized canvas defaults to a 300x150 backing store
      // (~180 KB), so opening the organizer on a long document (e.g. 1826 pages)
      // would allocate ~330 MB of blank canvas memory at once and crash the tab.
      // renderThumb sizes it when it scrolls into view.
      canvas.width = 1;
      canvas.height = 1;
      if (page.rotation) {
        canvas.style.transform = `rotate(${page.rotation}deg)`;
      }
      thumbWrap.appendChild(canvas);
      card.appendChild(thumbWrap);

      canvas.dataset.thumbState = "pending";

      // Page label
      const label = document.createElement("div");
      label.className = "porg-label";
      label.textContent = `Page ${idx + 1}`;
      if (page.pdfIndex > 0) label.textContent += " ✦";
      card.appendChild(label);

      // Action bar
      const bar = document.createElement("div");
      bar.className = "porg-bar";

      const rotBtn = mkBtn(
        '<svg viewBox="0 0 24 24"><path d="M21 2v6h-6"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M3 12a9 9 0 0 0 9 9 9 9 0 0 0 5.4-1.8"/></svg>',
        "Rotate 90° CW",
        () => {
          page.rotation = (page.rotation + 90) % 360;
          canvas.style.transform = `rotate(${page.rotation}deg)`;
        }
      );

      const delBtn = mkBtn(
        '<svg viewBox="0 0 24 24"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 15h10l1-15"/></svg>',
        "Remove page",
        () => {
          const currentIdx = parseInt(card.dataset.idx || String(idx), 10);
          orgPages.splice(Number.isFinite(currentIdx) ? currentIdx : idx, 1);
          renderGrid();
        }
      );
      delBtn.classList.add("danger");

      bar.appendChild(rotBtn);
      bar.appendChild(delBtn);
      card.appendChild(bar);

      // Drag & drop
      card.addEventListener("dragstart", onDragStart);
      card.addEventListener("dragover", onDragOver);
      card.addEventListener("drop", onDrop);
      card.addEventListener("dragleave", onDragLeave);
      card.addEventListener("dragend", onDragEnd);

      grid.appendChild(card);
      observeThumb(page, canvas);
    };
    const CHUNK = 150;
    const buildFrom = (start) => {
      if (buildTok !== gridBuildSeq || !Array.isArray(orgPages)) return;
      const end = Math.min(orgPages.length, start + CHUNK);
      for (let i = start; i < end; i++) buildCard(orgPages[i], i);
      if (end < orgPages.length) requestAnimationFrame(() => buildFrom(end));
    };
    buildFrom(0);

    // Update page count badge
    const badge = document.getElementById("pageOrgCount");
    if (badge) badge.textContent = `${orgPages.length} page${orgPages.length !== 1 ? "s" : ""}`;
    updateSelCount();
  }

  function getThumbObserver() {
    if (thumbObserver) return thumbObserver;
    const grid = document.getElementById("pageOrgGrid");
    thumbObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        const canvas = entry.target;
        if (entry.isIntersecting) {
          const idx = parseInt(canvas.dataset.orgIndex || "-1", 10);
          const page = orgPages && orgPages[idx];
          // Keep observing (don't unobserve) so we get the exit event and can
          // release the canvas — a long doc must not hold thousands of rendered
          // organizer canvases at once.
          if (page) enqueueThumbRender(page, canvas);
        } else if (canvas.width > 1 || canvas.height > 1 || canvas.dataset.thumbState === "rendered") {
          // Scrolled out of the grid: release the backing store back to 1x1 so
          // live canvas count stays bounded to the visible window.
          canvas.width = 1;
          canvas.height = 1;
          canvas.dataset.thumbState = "pending";
        }
      });
    }, {
      root: grid || null,
      rootMargin: "360px"
    });
    return thumbObserver;
  }

  function observeThumb(page, canvas) {
    const idx = orgPages.indexOf(page);
    canvas.dataset.orgIndex = String(idx);
    try {
      getThumbObserver().observe(canvas);
    } catch (_) {
      renderThumb(page, canvas);
    }
  }

  function refreshGridIndices() {
    const grid = document.getElementById("pageOrgGrid");
    if (!grid) return;
    Array.from(grid.querySelectorAll(".porg-card")).forEach((card, idx) => {
      card.dataset.idx = String(idx);
      // Keep the thumbnail observer's index in sync too: renderThumb resolves
      // the page as orgPages[canvas.dataset.orgIndex], so a stale value makes
      // a reordered card that scrolls out and back in render the WRONG page.
      const canvas = card.querySelector(".porg-canvas");
      if (canvas) canvas.dataset.orgIndex = String(idx);
      const label = card.querySelector(".porg-label");
      if (label && orgPages[idx]) {
        label.textContent = `Page ${idx + 1}`;
        if (orgPages[idx].pdfIndex > 0) label.textContent += " ✦";
      }
    });
    const badge = document.getElementById("pageOrgCount");
    if (badge) badge.textContent = `${orgPages.length} page${orgPages.length !== 1 ? "s" : ""}`;
  }

  function mkBtn(svgStr, title, onClick) {
    const btn = document.createElement("button");
    btn.className = "porg-btn";
    btn.title = title;
    btn.innerHTML = svgStr;
    btn.addEventListener("click", onClick);
    return btn;
  }

  // Serialized thumb-render queue. The IntersectionObserver fires renderThumb
  // for every card entering the (360px-margined) viewport at once; run
  // concurrently, those ~15+ async renders interleave their awaits round-robin
  // and NOTHING completes until nearly all are done — a scroll showed 0 thumbs
  // for many seconds, then all at once. One render at a time, nearest-to-top
  // first, makes the first thumb land in <1s and the screen fill progressively.
  // Cards that scrolled back out are dropped (their thumbState reset releases
  // them from the queue check).
  const thumbRenderQueue = [];
  let thumbRenderRunning = false;
  function enqueueThumbRender(page, canvas) {
    if (!canvas || canvas.dataset.thumbState === "rendered" || canvas.dataset.thumbState === "rendering") return;
    if (!thumbRenderQueue.some((e) => e.canvas === canvas)) thumbRenderQueue.push({ page, canvas });
    if (thumbRenderRunning) return;
    thumbRenderRunning = true;
    (async () => {
      try {
        while (thumbRenderQueue.length) {
          // Nearest visible first: sort by distance from the grid's top edge.
          const grid = document.getElementById("pageOrgGrid");
          const gTop = grid ? grid.getBoundingClientRect().top : 0;
          thumbRenderQueue.sort((a, b) =>
            Math.abs(a.canvas.getBoundingClientRect().top - gTop) -
            Math.abs(b.canvas.getBoundingClientRect().top - gTop));
          const next = thumbRenderQueue.shift();
          // Skip work that became stale (scrolled out -> released, or rendered).
          if (!next.canvas.isConnected || next.canvas.dataset.thumbState !== "pending") continue;
          await renderThumb(next.page, next.canvas);
          // Real macrotask yield so input/scroll (and anything else) can run
          // between renders — microtask-only yields starve the event loop.
          await new Promise((r) => setTimeout(r, 0));
        }
      } finally {
        thumbRenderRunning = false;
      }
    })();
  }

  async function renderThumb(page, canvas) {
    if (!canvas || canvas.dataset.thumbState === "rendered" || canvas.dataset.thumbState === "rendering")
      return;
    canvas.dataset.thumbState = "rendering";
    try {
      if (page.pdfIndex === 0) {
        // Render from currently loaded PDF
        if (typeof window.__pdfRenderPageThumbnail === "function") {
          await window.__pdfRenderPageThumbnail(page.origPageNum, canvas);
        }
      } else {
        // Render from extraPdfs — load temporarily into a hidden render context
        // For now show a placeholder with page number
        const w = 140, h = 180;
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#f5f5f5";
        ctx.fillRect(0, 0, w, h);
        ctx.strokeStyle = "#ccc";
        ctx.strokeRect(1, 1, w - 2, h - 2);
        ctx.fillStyle = "#999";
        ctx.font = "12px system-ui";
        ctx.textAlign = "center";
        ctx.fillText(`Page ${page.origPageNum}`, w / 2, h / 2);
        ctx.fillText(`(added)`, w / 2, h / 2 + 18);
      }
      canvas.dataset.thumbState = "rendered";
    } catch (_) {
      canvas.dataset.thumbState = "error";
      // thumbnail failure is non-fatal
    }
  }

  // ── Drag & drop ─────────────────────────────────────────────────────────────
  function onDragStart(e) {
    dragSrcIdx = +e.currentTarget.dataset.idx;
    e.currentTarget.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(dragSrcIdx));
  }

  function onDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    document.querySelectorAll(".porg-card").forEach(c => c.classList.remove("drag-over"));
    e.currentTarget.classList.add("drag-over");
  }

  function onDragLeave(e) {
    e.currentTarget.classList.remove("drag-over");
  }

  function onDrop(e) {
    e.preventDefault();
    const targetIdx = +e.currentTarget.dataset.idx;
    if (dragSrcIdx === null || dragSrcIdx === targetIdx) return;
    const [moved] = orgPages.splice(dragSrcIdx, 1);
    orgPages.splice(targetIdx, 0, moved);
    const grid = document.getElementById("pageOrgGrid");
    const draggedCard = grid && grid.querySelector(".porg-card.dragging");
    if (grid && draggedCard) {
      const cards = Array.from(grid.children);
      const reference = dragSrcIdx < targetIdx ? cards[targetIdx + 1] : cards[targetIdx];
      grid.insertBefore(draggedCard, reference || null);
      refreshGridIndices();
    } else {
      renderGrid();
    }
  }

  function onDragEnd() {
    dragSrcIdx = null;
    document.querySelectorAll(".porg-card").forEach(c => c.classList.remove("dragging", "drag-over"));
  }

  // ── Append PDF ──────────────────────────────────────────────────────────────
  async function appendPdf() {
    const file = await pickFile();
    if (!file) return;
    const addBtn = document.getElementById("pageOrgAppend");
    addBtn.disabled = true;
    addBtn.textContent = "Loading…";
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const count = await window.__qpdfStructure.getPageCount(bytes);
      const pdfIdx = extraPdfs.length + 1; // 0 = current, 1+ = appended
      extraPdfs.push({ bytes, pageCount: count });
      for (let i = 0; i < count; i++) {
        orgPages.push({ origPageNum: i + 1, pdfIndex: pdfIdx, rotation: 0, selected: false });
      }
      renderGrid();
    } catch (err) {
      alert("Could not read PDF: " + err.message);
    } finally {
      addBtn.disabled = false;
      addBtn.textContent = "+ Add PDF";
    }
  }

  function pickFile() {
    return new Promise(resolve => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "application/pdf,.pdf";
      input.style.cssText = "position:fixed;left:-9999px";
      input.addEventListener("change", () => { input.remove(); resolve(input.files?.[0] || null); }, { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }

  // A PDF must contain at least one page. When the user deletes every page
  // (e.g. the only page of a one-page document), replace the document with a
  // single blank page instead of refusing the operation.
  function buildBlankPdf(width = 612, height = 792) {
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << >> >>`
    ];
    let body = "%PDF-1.4\n";
    const offsets = [];
    objects.forEach((dict, i) => {
      offsets.push(body.length);
      body += `${i + 1} 0 obj\n${dict}\nendobj\n`;
    });
    const xrefStart = body.length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    offsets.forEach(off => {
      body += String(off).padStart(10, "0") + " 00000 n \n";
    });
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    return new TextEncoder().encode(body);
  }

  // ── Apply ───────────────────────────────────────────────────────────────────
  async function applyChanges() {
    if (!orgPages || orgPages.length === 0) {
      if (!confirm("All pages were removed. Replace the document with a single blank page?")) return;
      try {
        await window.__pdfLoadBytes(buildBlankPdf(), currentName());
        markStructuralChangeSavedToWorkingCopy();
        close();
      } catch (err) {
        console.error("[PageOrganizer]", err);
        alert("Error: " + err.message);
      }
      return;
    }

    const applyBtn = document.getElementById("pageOrgApply");
    applyBtn.disabled = true;
    applyBtn.textContent = "Applying…";

    try {
      const currentBytes = await getPdfBytes();

      // Build sources array: [currentPdf, ...extraPdfs]
      const sources = [currentBytes, ...extraPdfs.map(p => p.bytes)];

      // Build plan — pageNumber is 0-based index within source PDF
      const plan = orgPages.map(p => ({
        pdfIndex: p.pdfIndex,
        pageNumber: p.origPageNum - 1   // 0-based
      }));

      let outBytes = await window.__qpdfStructure.buildCustomPdf(sources, plan);

      // Apply rotations
      const rotations = orgPages.map(p => p.rotation);
      if (rotations.some(r => r !== 0)) {
        outBytes = await patchRotations(outBytes, rotations);
      }

      await window.__pdfLoadBytes(outBytes, currentName());
      markStructuralChangeSavedToWorkingCopy();
      close();
    } catch (err) {
      console.error("[PageOrganizer]", err);
      alert("Error: " + err.message);
    } finally {
      applyBtn.disabled = false;
      applyBtn.textContent = "Apply Changes";
    }
  }

  // ── Rotation patcher ────────────────────────────────────────────────────────
  // After qpdf rebuilds the PDF, page dicts are plain ASCII.
  // We use parsePageOrder to get page object numbers, then patch /Rotate.
  async function patchRotations(pdfBytes, rotations) {
    let payload;
    try {
      payload = await window.__qpdfStructure.parsePageOrder(pdfBytes);
    } catch (_) {
      console.warn("[PageOrganizer] parsePageOrder failed; skipping rotation patch");
      return pdfBytes;
    }

    // parsePageOrder returns the qpdf JSON object: { keypdf: { pageOrder: [[obj,gen], ...] } }
    // (NOT a bare array). Each entry is an [objectNumber, generation] pair in page order.
    const pageOrder = payload && payload.keypdf && Array.isArray(payload.keypdf.pageOrder)
      ? payload.keypdf.pageOrder
      : null;
    if (!pageOrder || pageOrder.length === 0) {
      console.warn("[PageOrganizer] no pageOrder in qpdf output; skipping rotation patch");
      return pdfBytes;
    }

    // Convert to latin1 string (1:1 byte mapping, safe for PDF binary streams)
    const chars = new Array(pdfBytes.length);
    for (let i = 0; i < pdfBytes.length; i++) chars[i] = String.fromCharCode(pdfBytes[i]);
    let text = chars.join("");

    pageOrder.forEach((pageInfo, i) => {
      const rot = ((rotations[i] || 0) % 360 + 360) % 360;
      if (!rot) return;

      const objNum = Array.isArray(pageInfo)
        ? Number(pageInfo[0])
        : Number(pageInfo && (pageInfo.num ?? pageInfo.objNum ?? pageInfo));
      if (!Number.isFinite(objNum) || objNum <= 0) return;

      const objHeader = `${objNum} 0 obj`;
      const objPos = text.indexOf(objHeader);
      if (objPos === -1) return;

      const endobjPos = text.indexOf("endobj", objPos);
      if (endobjPos === -1) return;

      let section = text.slice(objPos, endobjPos);
      // Add the requested rotation on top of any rotation the source page already had.
      let baseRot = 0;
      const existing = section.match(/\/Rotate\s+(-?\d+)/);
      if (existing) baseRot = ((parseInt(existing[1], 10) % 360) + 360) % 360;
      const finalRot = (baseRot + rot) % 360;
      // Remove any existing /Rotate, then insert the combined value after /Type /Page.
      section = section.replace(/\/Rotate\s+-?\d+\s*/g, "");
      if (finalRot !== 0) {
        section = section.replace(/(\/Type\s*\/Page\b)/, `$1 /Rotate ${finalRot}`);
      }

      text = text.slice(0, objPos) + section + text.slice(endobjPos);
    });

    // Convert back to bytes
    const result = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) result[i] = text.charCodeAt(i) & 0xFF;
    // Inserting /Rotate shifted byte offsets, so qpdf's xref table is now stale.
    // Re-run through qpdf to rebuild a valid xref (it preserves /Rotate).
    if (typeof window.__qpdfStructure.repairPdf === "function") {
      try {
        const normalized = await window.__qpdfStructure.repairPdf(result);
        if (normalized instanceof Uint8Array && normalized.length > 0) return normalized;
      } catch (e) {
        console.warn("[PageOrganizer] xref normalize after rotation failed; using patched bytes", e);
      }
    }
    return result;
  }

  // ── Selection (range / all / none) ──────────────────────────────────────────
  function selectedPages() {
    return orgPages ? orgPages.filter(p => p.selected) : [];
  }

  function updateSelCount() {
    const n = selectedPages().length;
    const el = document.getElementById("pageOrgSelCount");
    if (el) el.textContent = `${n} selected`;
    const extractBtn = document.getElementById("pageOrgExtract");
    const rotBtn = document.getElementById("pageOrgRotateSel");
    const keepBtn = document.getElementById("pageOrgKeep");
    if (extractBtn) extractBtn.disabled = n === 0;
    if (rotBtn) rotBtn.disabled = n === 0;
    if (keepBtn) keepBtn.disabled = n === 0;
  }

  // Parse "1-5, 8, 11-13" (or "all"/"*") into a Set of 1-based page positions.
  function parsePageRange(str, max) {
    const set = new Set();
    if (!str) return set;
    const s = String(str).trim().toLowerCase();
    if (s === "all" || s === "*") {
      for (let i = 1; i <= max; i++) set.add(i);
      return set;
    }
    s.split(/[,\s]+/).forEach(tok => {
      if (!tok) return;
      const m = tok.match(/^(\d+)\s*-\s*(\d+)$/);
      if (m) {
        let a = parseInt(m[1], 10), b = parseInt(m[2], 10);
        if (a > b) { const t = a; a = b; b = t; }
        for (let i = a; i <= b; i++) if (i >= 1 && i <= max) set.add(i);
      } else if (/^\d+$/.test(tok)) {
        const n = parseInt(tok, 10);
        if (n >= 1 && n <= max) set.add(n);
      }
    });
    return set;
  }

  function applyRangeSelection() {
    if (!orgPages) return;
    const input = document.getElementById("pageOrgRange");
    const raw = input ? input.value : "";
    const set = parsePageRange(raw, orgPages.length);
    if (raw && raw.trim() && set.size === 0) {
      alert("No valid pages in \"" + raw.trim() + "\". Use formats like 1-5, 8, 11-13 or 'all'.");
      return;
    }
    orgPages.forEach((p, i) => { p.selected = set.has(i + 1); });
    renderGrid();
  }

  function selectAllPages() {
    if (!orgPages) return;
    orgPages.forEach(p => { p.selected = true; });
    renderGrid();
  }

  function selectNonePages() {
    if (!orgPages) return;
    orgPages.forEach(p => { p.selected = false; });
    renderGrid();
  }

  // ── Rotate selected ─────────────────────────────────────────────────────────
  function rotateSelected() {
    const sel = selectedPages();
    if (!sel.length) return;
    sel.forEach(p => { p.rotation = (p.rotation + 90) % 360; });
    renderGrid();
  }

  // ── Keep only selected pages (reduce the working set, no download) ──────────
  // Selection on its own does NOT remove pages — this is the explicit "keep
  // these, drop the rest" action. The grid shrinks to the selected pages; the
  // change is committed to the editor when the user clicks Apply Changes.
  function keepSelected() {
    if (!orgPages) return;
    const sel = selectedPages();
    if (!sel.length) {
      alert("Select at least one page first (tick the checkboxes or type a range like 1-3).");
      return;
    }
    const removeCount = orgPages.length - sel.length;
    if (removeCount <= 0) {
      alert("All pages are selected — nothing to remove.");
      return;
    }
    if (!confirm(`Keep only the ${sel.length} selected page${sel.length !== 1 ? "s" : ""} and remove the other ${removeCount}?\n\nClick Apply Changes afterwards to update the document.`)) return;
    orgPages = orgPages.filter(p => p.selected);
    renderGrid();
  }

  // ── Extract selected → new PDF download (leaves current document intact) ─────
  function downloadBytes(bytes, filename) {
    const blob = new Blob([bytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function extractSelected() {
    const sel = selectedPages();
    if (!sel.length) { alert("Select at least one page to extract."); return; }
    const btn = document.getElementById("pageOrgExtract");
    const prev = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "Extracting…"; }
    try {
      const sources = [await getPdfBytes(), ...extraPdfs.map(p => p.bytes)];
      const plan = sel.map(p => ({ pdfIndex: p.pdfIndex, pageNumber: p.origPageNum - 1 }));
      let outBytes = await window.__qpdfStructure.buildCustomPdf(sources, plan);
      const rotations = sel.map(p => p.rotation);
      if (rotations.some(r => r !== 0)) {
        outBytes = await patchRotations(outBytes, rotations);
      }
      const base = (window.__currentPdfFileName__ || "document.pdf").replace(/\.pdf$/i, "");
      downloadBytes(outBytes, `${base}-extracted.pdf`);
    } catch (err) {
      console.error("[PageOrganizer] extract", err);
      alert("Could not extract pages: " + err.message);
    } finally {
      if (btn) { btn.textContent = prev; }
      updateSelCount();
    }
  }

  // ── Wire up ─────────────────────────────────────────────────────────────────
  window.__pageOrganizer = { open, close };

  function bind() {
    document.getElementById("pageOrgClose")?.addEventListener("click", close);
    document.getElementById("pageOrgApply")?.addEventListener("click", applyChanges);
    document.getElementById("pageOrgAppend")?.addEventListener("click", appendPdf);
    document.getElementById("pageOrgSelectRange")?.addEventListener("click", applyRangeSelection);
    document.getElementById("pageOrgSelectAll")?.addEventListener("click", selectAllPages);
    document.getElementById("pageOrgSelectNone")?.addEventListener("click", selectNonePages);
    document.getElementById("pageOrgRotateSel")?.addEventListener("click", rotateSelected);
    document.getElementById("pageOrgKeep")?.addEventListener("click", keepSelected);
    document.getElementById("pageOrgExtract")?.addEventListener("click", extractSelected);
    document.getElementById("pageOrgRange")?.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); applyRangeSelection(); }
    });
    document.getElementById("pageOrgModal")?.addEventListener("click", e => {
      if (e.target === e.currentTarget) close();
    });
    document.addEventListener("keydown", e => {
      if (e.key === "Escape" && orgPages) close();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind, { once: true });
  } else {
    bind();
  }
})();
