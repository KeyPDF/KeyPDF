// ============================================================================
// Annotation Manager for PDF Annotations
// Supports highlights, freehand drawing (ink), text comments, and stamps
// ============================================================================

/**
 * Manages all annotations for a PDF document
 */
class AnnotationManager {
  constructor() {
    // Store annotations by page: Map<pageIndex, Annotation[]>
    this.annotationsByPage = new Map();

    // Currently selected annotation
    this.selectedAnnotation = null;

    // Current tool mode
    this.currentTool = null; // 'highlight', 'draw', 'comment', 'stamp', 'textbox', 'rect', 'ellipse', 'line'

    // Current color for new annotations
    this.currentColor = [1, 1, 0]; // Yellow default

    // Opacity for highlights
    this.highlightOpacity = 0.3;

    // Drawing tool settings
    this.drawingColor = [0, 0, 0]; // Black
    this.drawingWidth = 2;

    // Canvas layers
    this.annotationCanvas = null;
    this.annotationCtx = null;

    // Page info
    this.currentPageIndex = 0;
    this.pageHeight = 792; // Default letter size
    this.scale = 1;
  }

  /**
   * Initialize annotation layer for a page
   */
  initializeForPage(pageIndex, pageHeight, scale, container) {
    this.currentPageIndex = pageIndex;
    this.pageHeight = pageHeight;
    this.scale = scale;

    if (!container) return;

    if (getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }

    // Keep one annotation canvas per rendered page container. Reusing a single
    // canvas across pages breaks continuous mode and causes zoom/fit mismatches.
    let layer = null;
    try {
      layer = container.querySelector(':scope > canvas.annotation-layer');
    } catch (_) {
      layer = Array.from(container.children || []).find(el => el && el.classList && el.classList.contains('annotation-layer')) || null;
    }
    if (!layer) {
      layer = document.createElement('canvas');
      layer.className = 'annotation-layer';
      layer.style.position = 'absolute';
      layer.style.top = '0';
      layer.style.left = '0';
      layer.style.pointerEvents = 'none';
      layer.style.zIndex = '10';
      container.appendChild(layer);
    }
    this.annotationCanvas = layer;
    this.annotationCtx = layer.getContext('2d');

    const mainCanvas = container.querySelector
      ? (container.querySelector('canvas.pdf-main-canvas') || container.querySelector('canvas[data-render-role="main"]'))
      : null;
    const alignLayerToMainCanvas = () => {
      if (!mainCanvas) {
        layer.style.top = '0';
        layer.style.left = '0';
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const canvasRect = mainCanvas.getBoundingClientRect();
      const scaleX = container.offsetWidth ? (containerRect.width / container.offsetWidth) : 1;
      const scaleY = container.offsetHeight ? (containerRect.height / container.offsetHeight) : 1;
      const left = (canvasRect.left - containerRect.left) / (scaleX || 1);
      const top = (canvasRect.top - containerRect.top) / (scaleY || 1);
      layer.style.left = `${left}px`;
      layer.style.top = `${top}px`;
    };

    // Size canvas in page-coordinate space (not device pixels) to keep
    // annotation mapping stable and avoid viewport jitter.
    const pageWidthPts = mainCanvas
      ? (parseFloat(mainCanvas.style.width) || mainCanvas.offsetWidth || parseFloat(container.dataset.pageWidth) || parseFloat(container.style.width) || container.offsetWidth || 612)
      : (parseFloat(container.dataset.pageWidth) || parseFloat(container.style.width) || container.offsetWidth || 612);
    const pageHeightPts = mainCanvas
      ? (parseFloat(mainCanvas.style.height) || mainCanvas.offsetHeight || parseFloat(container.dataset.pageHeight) || pageHeight || parseFloat(container.style.height) || container.offsetHeight || this.pageHeight)
      : (parseFloat(container.dataset.pageHeight) || pageHeight || parseFloat(container.style.height) || container.offsetHeight || this.pageHeight);

    this.pageHeight = pageHeightPts;
    this.scale = 1;

    // Render quality: the layer LAYS OUT at page-point size (style px) but its
    // backing store is scaled up to the current on-screen resolution (display
    // scale from the zoom transform × devicePixelRatio) so strokes stay crisp
    // instead of pixelating when the page is zoomed. Coordinates stay in page
    // space (scale=1); a context transform maps them onto the hi-res backing.
    let quality = 1;
    try {
      const dispW = mainCanvas ? mainCanvas.getBoundingClientRect().width : pageWidthPts;
      const logicalW = mainCanvas ? (parseFloat(mainCanvas.style.width) || pageWidthPts) : pageWidthPts;
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
      if (logicalW > 0) quality = Math.max(1, Math.min(4, (dispW / logicalW) * dpr));
    } catch (_) {}
    this.__renderQuality = quality;

    this.annotationCanvas.width = Math.max(1, Math.round(pageWidthPts * quality));
    this.annotationCanvas.height = Math.max(1, Math.round(pageHeightPts * quality));
    this.annotationCanvas.style.width = `${pageWidthPts}px`;
    this.annotationCanvas.style.height = `${pageHeightPts}px`;
    // setTransform resets on every canvas.width assignment, so apply it here.
    this.annotationCtx.setTransform(quality, 0, 0, quality, 0, 0);
    alignLayerToMainCanvas();

    // Render annotations for this page
    this.renderAnnotations();
  }

  /**
   * Get all annotations for a specific page
   */
  getAnnotations(pageIndex) {
    return this.annotationsByPage.get(pageIndex) || [];
  }

  /**
   * Get all annotations across all pages
   */
  getAllAnnotations() {
    const allAnnotations = [];
    for (const annotations of this.annotationsByPage.values()) {
      allAnnotations.push(...annotations);
    }
    return allAnnotations;
  }

  /**
   * Add a new annotation
   */
  addAnnotation(annotation) {
    const pageIndex = annotation.page || this.currentPageIndex;

    if (!this.annotationsByPage.has(pageIndex)) {
      this.annotationsByPage.set(pageIndex, []);
    }

    this.annotationsByPage.get(pageIndex).push(annotation);
    this.renderAnnotations();

    return annotation.id;
  }

  /**
   * Remove an annotation by ID
   */
  removeAnnotation(annotationId) {
    for (const [pageIndex, annotations] of this.annotationsByPage.entries()) {
      const index = annotations.findIndex(a => a.id === annotationId);
      if (index !== -1) {
        annotations.splice(index, 1);
        this.renderAnnotations();
        return true;
      }
    }
    return false;
  }

  /**
   * Update an existing annotation
   */
  updateAnnotation(annotationId, updates) {
    for (const annotations of this.annotationsByPage.values()) {
      const annot = annotations.find(a => a.id === annotationId);
      if (annot) {
        Object.assign(annot, updates);
        this.renderAnnotations();
        return true;
      }
    }
    return false;
  }

  /**
   * Get the effective zoom factor by comparing an element's visual size
   * (getBoundingClientRect) to its layout size (offsetWidth). This captures
   * CSS transform scale applied by the viewport controller.
   */
  getZoomFactor(element) {
    if (!element) return 1;
    try {
      const rect = element.getBoundingClientRect();
      const cssWidth = element.offsetWidth;
      if (rect.width > 0 && cssWidth > 0) {
        const zoom = rect.width / cssWidth;
        if (Number.isFinite(zoom) && zoom > 0) return zoom;
      }
    } catch (_) {}
    // Fallback: read from global zoom state
    if (typeof window !== 'undefined' && typeof window.getPDFZoom === 'function') {
      try {
        const z = window.getPDFZoom();
        if (z && Number.isFinite(z.value) && z.value > 0) return z.value;
      } catch (_) {}
    }
    return 1;
  }

  /**
   * Capture text selection and return quad points
   */
  captureTextSelection() {
    const customSel = (typeof window !== 'undefined' && window.__pdfCustomSelection) ? window.__pdfCustomSelection : null;
    let selectionRects = [];
    let selectedText = '';
    let container = null;
    // DOM node the selection sits in — used to locate the PAGE element whose
    // top-left is the coordinate origin. #outputContainer is the wrong origin
    // in continuous mode: it is full viewport width and the page is centered
    // inside it, so measuring from the container's left edge shifted every
    // highlight to the right (and the clamp piled them at the page's edge).
    let selectionNode = null;
    let pageHeight = this.pageHeight;
    let pageWidth = (this.annotationCanvas ? this.annotationCanvas.width / (this.scale || 1) : 612);

    if (customSel && Array.isArray(customSel.rects) && customSel.rects.length > 0) {
      selectionRects = customSel.rects.filter(r => r.width > 0 && r.height > 0);
      selectedText = customSel.text || '';
      const customContainer = customSel.container || customSel.textLayer || null;
      selectionNode = customContainer;
      if (customContainer && typeof customContainer.closest === 'function') {
        container = customContainer.closest('#outputContainer') || customContainer;
      } else {
        container = customContainer;
      }
      if (container) {
        pageHeight = Number.isFinite(customSel.pageHeight) && customSel.pageHeight > 0
          ? customSel.pageHeight
          : (parseFloat(container.dataset.pageHeight) || pageHeight);
        pageWidth = Number.isFinite(customSel.pageWidth) && customSel.pageWidth > 0
          ? customSel.pageWidth
          : (parseFloat(container.dataset.pageWidth) || pageWidth);
      }
    }

    // Edit mode disables the custom selection model; fall back to native range selection.
    if (selectionRects.length === 0 && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
      const selection = window.getSelection();
      if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
        selectedText = selection.toString() || selectedText;
        for (let i = 0; i < selection.rangeCount; i++) {
          const range = selection.getRangeAt(i);
          const rects = Array.from(range.getClientRects ? range.getClientRects() : [])
            .filter(r => r && r.width > 0 && r.height > 0);
          for (const r of rects) {
            selectionRects.push({
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              width: r.width,
              height: r.height
            });
          }
          const node = range.commonAncestorContainer && range.commonAncestorContainer.nodeType === 1
            ? range.commonAncestorContainer
            : (range.commonAncestorContainer ? range.commonAncestorContainer.parentElement : null);
          if (!selectionNode) selectionNode = node;
          if (!container && node && typeof node.closest === 'function') {
            container = node.closest('#outputContainer, .edit-layer, .text-layer');
          }
        }
      }
    }

    if (!container) {
      container = (this.annotationCanvas && this.annotationCanvas.parentElement) || null;
    }
    if (container && container.classList && (container.classList.contains('edit-layer') || container.classList.contains('text-layer'))) {
      container = container.closest('#outputContainer') || container.parentElement || container;
    }
    if (!container) {
      console.warn('[AnnotationManager] No container found for coordinate conversion');
      return null;
    }
    if (selectionRects.length === 0) {
      return null;
    }
    pageHeight = parseFloat(container.dataset.pageHeight) || pageHeight;
    pageWidth = parseFloat(container.dataset.pageWidth) || pageWidth;

    // Coordinate origin = the PAGE raster's top-left, not the (full-width,
    // page-centered) #outputContainer. Resolve the page element from the
    // selection's own DOM node, preferring its canvas for pixel-accurate edges;
    // fall back to this manager's own canvas, then the container.
    let originEl = null;
    if (selectionNode && typeof selectionNode.closest === 'function') {
      const pageEl = selectionNode.closest('.pdf-page') ||
        (selectionNode.closest('#outputContainer') ? null : selectionNode.closest('canvas'));
      if (pageEl) originEl = pageEl.querySelector ? (pageEl.querySelector('canvas') || pageEl) : pageEl;
    }
    if (!originEl && this.annotationCanvas) originEl = this.annotationCanvas;
    const originRect = (originEl || container).getBoundingClientRect();
    const zoom = this.getZoomFactor(originEl && originEl.offsetWidth ? originEl : container);

    // Calculate quad points from span positions
    const quadPoints = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

    for (const rect of selectionRects) {

      // Convert screen coordinates to PDF coordinates
      const pdfQuad = this.normalizeQuadOrder(
        this.screenToPDFQuad(rect, originRect, zoom, pageWidth, pageHeight)
      );
      quadPoints.push(...pdfQuad);

      // Update bounding box
      minX = Math.min(minX, pdfQuad[0], pdfQuad[2], pdfQuad[4], pdfQuad[6]);
      minY = Math.min(minY, pdfQuad[1], pdfQuad[3], pdfQuad[5], pdfQuad[7]);
      maxX = Math.max(maxX, pdfQuad[0], pdfQuad[2], pdfQuad[4], pdfQuad[6]);
      maxY = Math.max(maxY, pdfQuad[1], pdfQuad[3], pdfQuad[5], pdfQuad[7]);
    }

    return {
      text: selectedText,
      quadPoints: quadPoints,
      rect: [
        this.clamp(minX, 0, pageWidth),
        this.clamp(minY, 0, pageHeight),
        this.clamp(maxX, 0, pageWidth),
        this.clamp(maxY, 0, pageHeight)
      ]
    };
  }

  /**
   * Convert screen coordinates to PDF coordinates.
   * @param {DOMRect} screenRect - bounding rect of selected span
   * @param {DOMRect} containerRect - bounding rect of the page container
   * @param {number} zoom - current viewport zoom factor (CSS transform scale)
   * @param {number} pageWidth - actual page width in PDF points
   * @param {number} pageHeight - actual page height in PDF points
   */
  screenToPDFQuad(screenRect, containerRect, zoom, pageWidth, pageHeight) {
    const z = (Number.isFinite(zoom) && zoom > 0) ? zoom : 1;
    const pw = (Number.isFinite(pageWidth) && pageWidth > 0)
      ? pageWidth
      : (this.annotationCanvas ? this.annotationCanvas.width / (this.scale || 1) : 612);
    const ph = (Number.isFinite(pageHeight) && pageHeight > 0) ? pageHeight : this.pageHeight;

    // Screen pixel offsets relative to container, divided by zoom to get
    // CSS-pixel positions. Since the text layer CSS dimensions equal the
    // PDF page dimensions in points, CSS pixels map 1:1 to PDF units.
    let x0Raw = (screenRect.left - containerRect.left) / z;
    let y0 = (screenRect.top - containerRect.top) / z;
    let x1Raw = (screenRect.right - containerRect.left) / z;
    let y1 = (screenRect.bottom - containerRect.top) / z;
    const minCssExtent = 0.75;
    if (Math.abs(x1Raw - x0Raw) < minCssExtent) {
      const cx = (x0Raw + x1Raw) * 0.5;
      x0Raw = cx - minCssExtent * 0.5;
      x1Raw = cx + minCssExtent * 0.5;
    }
    if (Math.abs(y1 - y0) < minCssExtent) {
      const cy = (y0 + y1) * 0.5;
      y0 = cy - minCssExtent * 0.5;
      y1 = cy + minCssExtent * 0.5;
    }
    let x0 = this.clamp(Math.min(x0Raw, x1Raw), 0, pw);
    let x1 = this.clamp(Math.max(x0Raw, x1Raw), 0, pw);
    if (x1 <= x0) {
      const cx = (x0 + x1) * 0.5;
      const half = Math.min(2, Math.max(0.5, pw * 0.001));
      x0 = this.clamp(cx - half, 0, pw);
      x1 = this.clamp(cx + half, 0, pw);
    }

    // PDF coordinates (Y axis is inverted, origin at bottom-left)
    let pdfBottom = this.clamp(ph - y1, 0, ph);
    let pdfTop = this.clamp(ph - y0, 0, ph);
    if (pdfTop <= pdfBottom) {
      const cy = (pdfTop + pdfBottom) * 0.5;
      const half = Math.min(2, Math.max(0.5, ph * 0.001));
      pdfBottom = this.clamp(cy - half, 0, ph);
      pdfTop = this.clamp(cy + half, 0, ph);
    }

    // Use a non-crossing rectangle order for reliable rendering:
    // bottom-left, bottom-right, top-right, top-left.
    return [
      x0, pdfBottom,
      x1, pdfBottom,
      x1, pdfTop,
      x0, pdfTop
    ];
  }

  /**
   * Create a highlight annotation from selection
   */
  createHighlightFromSelection(color = null) {
    const selData = this.captureTextSelection();
    if (!selData) {
      console.warn('No text selected');
      return null;
    }

    const annot = {
      id: this.generateId(),
      type: 'highlight',
      page: this.currentPageIndex,
      rect: selData.rect,
      quadPoints: this.normalizeQuadPoints(selData.quadPoints),
      color: color || this.currentColor,
      opacity: this.highlightOpacity,
      created: new Date(),
      modified: new Date()
    };

    this.addAnnotation(annot);

    // Clear custom selection model state (DOM selection is no longer used).
    if (typeof window !== 'undefined') {
      window.__pdfCustomSelection = null;
    }

    return annot.id;
  }

  /**
   * Render all annotations on the canvas
   */
  renderAnnotations() {
    if (!this.annotationCtx) return;

    const ctx = this.annotationCtx;
    const canvas = this.annotationCanvas;

    // Clear canvas
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Get annotations for current page
    const annotations = this.getAnnotations(this.currentPageIndex);

    ctx.save();

    for (const annot of annotations) {
      // Optional rotation: spin the whole annotation about its bounding-box
      // centre so any annotation type can be rotated with one generic wrapper.
      const rot = Number(annot.rotation) || 0;
      let rotated = false;
      if (rot) {
        const b = this.annotationCanvasBounds(annot);
        if (b && b.width >= 0) {
          ctx.save();
          ctx.translate(b.left + b.width / 2, b.top + b.height / 2);
          ctx.rotate(rot * Math.PI / 180);
          ctx.translate(-(b.left + b.width / 2), -(b.top + b.height / 2));
          rotated = true;
        }
      }
      if (annot.type === 'highlight') {
        this.renderHighlight(ctx, annot);
      } else if (annot.type === 'ink') {
        this.renderInk(ctx, annot);
      } else if (annot.type === 'stamp') {
        this.renderStamp(ctx, annot);
      } else if (annot.type === 'shape') {
        this.renderShape(ctx, annot);
      } else if (annot.type === 'freeText') {
        this.renderFreeText(ctx, annot);
      } else if (annot.type === 'text') {
        this.renderTextComment(ctx, annot);
      }
      if (rotated) ctx.restore();
    }

    ctx.restore();
  }

  // ── Selection / transform geometry (canvas = page-point space) ──
  annotationCanvasBounds(annot) {
    if (!annot) return null;
    if (annot.type === 'ink' && Array.isArray(annot.inkList)) {
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      annot.inkList.forEach((path) => (path || []).forEach((p) => {
        const [x, y] = this.pdfToCanvas(p[0], p[1]);
        minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y);
      }));
      if (!Number.isFinite(minx)) return null;
      return { left: minx, top: miny, width: maxx - minx, height: maxy - miny };
    }
    if (Array.isArray(annot.quadPoints) && annot.quadPoints.length >= 8) {
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (let i = 0; i < annot.quadPoints.length; i += 2) {
        const [x, y] = this.pdfToCanvas(annot.quadPoints[i], annot.quadPoints[i + 1]);
        minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y);
      }
      return { left: minx, top: miny, width: maxx - minx, height: maxy - miny };
    }
    const r = annot.rect || [0, 0, 0, 0];
    const [x0, y0, x1, y1] = this.pdfToCanvasRect(r);
    return { left: Math.min(x0, x1), top: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
  }

  annotationAtCanvasPoint(cx, cy, pad) {
    pad = pad == null ? 6 : pad;
    const list = this.getAnnotations(this.currentPageIndex);
    for (let i = list.length - 1; i >= 0; i--) {
      const b = this.annotationCanvasBounds(list[i]);
      if (!b) continue;
      if (cx >= b.left - pad && cx <= b.left + b.width + pad && cy >= b.top - pad && cy <= b.top + b.height + pad) return list[i];
    }
    return null;
  }

  translateAnnotationCanvas(annot, dxCanvas, dyCanvas) {
    if (!annot) return;
    const s = this.scale || 1;
    const dX = dxCanvas / s, dY = -dyCanvas / s; // canvas y-down → pdf y-up
    if (Array.isArray(annot.rect)) annot.rect = [annot.rect[0] + dX, annot.rect[1] + dY, annot.rect[2] + dX, annot.rect[3] + dY];
    if (Array.isArray(annot.points)) annot.points = annot.points.map((p) => [p[0] + dX, p[1] + dY]);
    if (Array.isArray(annot.inkList)) annot.inkList = annot.inkList.map((path) => path.map((p) => [p[0] + dX, p[1] + dY]));
    if (Array.isArray(annot.quadPoints)) annot.quadPoints = annot.quadPoints.map((v, i) => (i % 2 === 0 ? v + dX : v + dY));
    annot.modified = new Date();
  }

  // Resize about the fixed opposite corner. handle: 'nw'|'ne'|'sw'|'se' (canvas
  // orientation). newX/newY are the dragged handle's canvas position.
  resizeAnnotationCanvas(annot, handle, newX, newY) {
    if (!annot) return;
    const b = this.annotationCanvasBounds(annot);
    if (!b || b.width < 1 || b.height < 1) return;
    // Fixed (anchor) corner in canvas space.
    const anchorX = /w$/.test(handle) ? b.left + b.width : b.left;
    const anchorY = /^n/.test(handle) ? b.top + b.height : b.top;
    const nx = Math.min(anchorX, newX), ny = Math.min(anchorY, newY);
    const nw = Math.max(4, Math.abs(newX - anchorX)), nh = Math.max(4, Math.abs(newY - anchorY));
    const sx = nw / b.width, sy = nh / b.height;
    const s = this.scale || 1;
    const mapX = (cx) => (nx + (cx - b.left) * sx) / s;
    const mapY = (cy) => this.pageHeight - (ny + (cy - b.top) * sy) / s;
    const remapPdf = (pdfX, pdfY) => { const [cx, cy] = this.pdfToCanvas(pdfX, pdfY); return [mapX(cx), mapY(cy)]; };
    if (Array.isArray(annot.rect)) {
      const [a, b2] = remapPdf(annot.rect[0], annot.rect[1]);
      const [c, d] = remapPdf(annot.rect[2], annot.rect[3]);
      annot.rect = [a, b2, c, d];
    }
    if (Array.isArray(annot.points)) annot.points = annot.points.map((p) => remapPdf(p[0], p[1]));
    if (Array.isArray(annot.inkList)) annot.inkList = annot.inkList.map((path) => path.map((p) => remapPdf(p[0], p[1])));
    if (Array.isArray(annot.quadPoints)) {
      const q = annot.quadPoints.slice();
      for (let i = 0; i < q.length; i += 2) { const [px, py] = remapPdf(q[i], q[i + 1]); q[i] = px; q[i + 1] = py; }
      annot.quadPoints = q;
    }
    annot.modified = new Date();
  }

  deleteAnnotation(annot) {
    if (!annot) return;
    const list = this.annotationsByPage.get(annot.page != null ? annot.page : this.currentPageIndex);
    if (!list) return;
    const i = list.indexOf(annot);
    if (i >= 0) { list.splice(i, 1); this.renderAnnotations(); }
  }

  applyStyleToAnnotation(annot, color, width) {
    if (!annot) return;
    if (color != null) { annot.color = color; }
    if (Number.isFinite(Number(width)) && Number(width) > 0) annot.width = Number(width);
    annot.modified = new Date();
    this.renderAnnotations();
  }

  /**
   * Render a highlight annotation
   */
  renderHighlight(ctx, annot) {
    ctx.globalAlpha = annot.opacity || 0.3;
    ctx.fillStyle = this.rgbToCss(annot.color);

    // Render each quad
    for (let i = 0; i < annot.quadPoints.length; i += 8) {
      const quad = this.normalizeQuadOrder(annot.quadPoints.slice(i, i + 8));

      // Convert PDF coordinates to canvas coordinates
      const canvasQuad = this.pdfToCanvasQuad(quad);
      const xs = [canvasQuad[0], canvasQuad[2], canvasQuad[4], canvasQuad[6]];
      const ys = [canvasQuad[1], canvasQuad[3], canvasQuad[5], canvasQuad[7]];
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const width = maxX - minX;
      const height = maxY - minY;
      if (width > 0 && height > 0) {
        ctx.fillRect(minX, minY, width, height);
      }
    }

    ctx.globalAlpha = 1.0;
  }

  /**
   * Render an ink (drawing) annotation
   */
  renderInk(ctx, annot) {
    ctx.strokeStyle = this.rgbToCss(annot.color);
    ctx.lineWidth = (annot.width || 2) * this.scale;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = annot.opacity || 1.0;

    for (const path of annot.inkList) {
      ctx.beginPath();

      for (let i = 0; i < path.length; i++) {
        const [pdfX, pdfY] = path[i];
        const [canvasX, canvasY] = this.pdfToCanvas(pdfX, pdfY);

        if (i === 0) {
          ctx.moveTo(canvasX, canvasY);
        } else {
          ctx.lineTo(canvasX, canvasY);
        }
      }

      ctx.stroke();
    }

    ctx.globalAlpha = 1.0;
  }

  /**
   * Render a stamp annotation
   */
  renderStamp(ctx, annot) {
    const rect = annot.rect;
    const [x0, y0, x1, y1] = this.pdfToCanvasRect(rect);

    ctx.strokeStyle = this.rgbToCss(annot.color);
    ctx.lineWidth = 3;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);

    ctx.fillStyle = this.rgbToCss(annot.color);
    ctx.font = `bold ${20 * this.scale}px Arial`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const centerX = (x0 + x1) / 2;
    const centerY = (y0 + y1) / 2;

    ctx.fillText(annot.contents || annot.iconName || 'STAMP', centerX, centerY);
  }

  renderShape(ctx, annot) {
    const [x0, y0, x1, y1] = this.pdfToCanvasRect(annot.rect);
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    const width = Math.abs(x1 - x0);
    const height = Math.abs(y1 - y0);
    ctx.save();
    ctx.strokeStyle = this.rgbToCss(annot.color || this.drawingColor);
    ctx.lineWidth = annot.width || this.drawingWidth || 2;
    ctx.globalAlpha = annot.opacity || 1;
    // A filled shape (redaction black box) paints a solid rectangle.
    if (annot.filled && annot.shape !== 'line') {
      ctx.fillStyle = this.rgbToCss(annot.color || [0, 0, 0]);
      if (annot.shape === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (annot.shape === 'triangle') {
        ctx.beginPath();
        ctx.moveTo(left + width / 2, top);
        ctx.lineTo(left + width, top + height);
        ctx.lineTo(left, top + height);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillRect(left, top, width, height);
      }
      ctx.restore();
      return;
    }
    if (annot.shape === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (annot.shape === 'line') {
      const points = annot.points || [[annot.rect[0], annot.rect[1]], [annot.rect[2], annot.rect[3]]];
      const [sx, sy] = this.pdfToCanvas(points[0][0], points[0][1]);
      const [ex, ey] = this.pdfToCanvas(points[1][0], points[1][1]);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
    } else if (annot.shape === 'triangle') {
      ctx.beginPath();
      ctx.moveTo(left + width / 2, top);
      ctx.lineTo(left + width, top + height);
      ctx.lineTo(left, top + height);
      ctx.closePath();
      ctx.stroke();
    } else {
      ctx.strokeRect(left, top, width, height);
    }
    ctx.restore();
  }

  renderFreeText(ctx, annot) {
    const [x0, y0, x1, y1] = this.pdfToCanvasRect(annot.rect);
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    const width = Math.abs(x1 - x0);
    const height = Math.abs(y1 - y0);
    ctx.save();
    ctx.fillStyle = this.rgbToCss(annot.fillColor || [1, 1, 1]);
    ctx.globalAlpha = annot.fillOpacity == null ? 0.85 : annot.fillOpacity;
    ctx.fillRect(left, top, width, height);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = this.rgbToCss(annot.color || [0, 0, 0]);
    ctx.lineWidth = 1;
    ctx.strokeRect(left, top, width, height);
    ctx.fillStyle = this.rgbToCss(annot.textColor || [0, 0, 0]);
    ctx.font = `${annot.fontSize || 12}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    const text = String(annot.contents || '');
    const lines = text.split(/\r?\n/);
    let y = top + 5;
    for (const line of lines) {
      ctx.fillText(line, left + 6, y, Math.max(1, width - 12));
      y += (annot.fontSize || 12) * 1.25;
      if (y > top + height - 4) break;
    }
    ctx.restore();
  }

  renderTextComment(ctx, annot) {
    const [x0, y0, x1, y1] = this.pdfToCanvasRect(annot.rect);
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    const width = Math.max(18, Math.abs(x1 - x0));
    const height = Math.max(18, Math.abs(y1 - y0));
    ctx.save();
    ctx.fillStyle = this.rgbToCss(annot.color || [1, 0.9, 0.1]);
    ctx.strokeStyle = 'rgba(0,0,0,.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(left, top, width, height, 3);
    } else {
      ctx.rect(left, top, width, height);
    }
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = 'rgba(0,0,0,.75)';
    ctx.font = 'bold 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('!', left + width / 2, top + height / 2);
    ctx.restore();
  }

  /**
   * Convert PDF coordinates to canvas coordinates
   */
  pdfToCanvas(pdfX, pdfY) {
    const canvasX = pdfX * this.scale;
    const canvasY = (this.pageHeight - pdfY) * this.scale;
    return [canvasX, canvasY];
  }

  canvasToPDF(canvasX, canvasY) {
    const scale = this.scale || 1;
    return [canvasX / scale, this.pageHeight - (canvasY / scale)];
  }

  /**
   * Convert PDF quad points to canvas coordinates
   */
  pdfToCanvasQuad(pdfQuad) {
    const result = [];
    for (let i = 0; i < pdfQuad.length; i += 2) {
      const [canvasX, canvasY] = this.pdfToCanvas(pdfQuad[i], pdfQuad[i + 1]);
      result.push(canvasX, canvasY);
    }
    return result;
  }

  /**
   * Convert PDF rect to canvas rect
   */
  pdfToCanvasRect(pdfRect) {
    const [x0, y0] = this.pdfToCanvas(pdfRect[0], pdfRect[1]);
    const [x1, y1] = this.pdfToCanvas(pdfRect[2], pdfRect[3]);
    return [x0, y1, x1, y0]; // Swap y values because of coordinate system flip
  }

  /**
   * Convert RGB array to CSS color string
   */
  rgbToCss(rgb) {
    const r = Math.round(rgb[0] * 255);
    const g = Math.round(rgb[1] * 255);
    const b = Math.round(rgb[2] * 255);
    return `rgb(${r}, ${g}, ${b})`;
  }

  clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
  }

  normalizeQuadPoints(quadPoints) {
    if (!Array.isArray(quadPoints) || quadPoints.length < 8) return quadPoints;
    const out = [];
    for (let i = 0; i + 7 < quadPoints.length; i += 8) {
      out.push(...this.normalizeQuadOrder(quadPoints.slice(i, i + 8)));
    }
    return out;
  }

  normalizeQuadOrder(quad) {
    if (!Array.isArray(quad) || quad.length < 8) return quad;
    const xs = [Number(quad[0]), Number(quad[2]), Number(quad[4]), Number(quad[6])];
    const ys = [Number(quad[1]), Number(quad[3]), Number(quad[5]), Number(quad[7])];
    if (xs.some(v => !Number.isFinite(v)) || ys.some(v => !Number.isFinite(v))) {
      return quad;
    }

    let minX = Math.min(...xs);
    let maxX = Math.max(...xs);
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);

    // Keep quads non-degenerate for strict/high-zoom viewers.
    const minExtent = 1.0;
    if ((maxX - minX) < minExtent) {
      const cx = (minX + maxX) * 0.5;
      minX = cx - minExtent * 0.5;
      maxX = cx + minExtent * 0.5;
    }
    if ((maxY - minY) < minExtent) {
      const cy = (minY + maxY) * 0.5;
      minY = cy - minExtent * 0.5;
      maxY = cy + minExtent * 0.5;
    }

    // Canonical text-markup order for viewer compatibility:
    // top-left, top-right, bottom-left, bottom-right.
    return [
      minX, maxY,
      maxX, maxY,
      minX, minY,
      maxX, minY
    ];
  }

  /**
   * Generate a unique ID
   */
  generateId() {
    return `annot_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Set current tool
   */
  setTool(tool) {
    this.currentTool = tool;
  }

  /**
   * Get current tool
   */
  getTool() {
    return this.currentTool;
  }

  /**
   * Set highlight color
   */
  setHighlightColor(color) {
    this.currentColor = color;
  }

  /**
   * Set drawing properties
   */
  setDrawingProperties(color, width) {
    if (color) this.drawingColor = color;
    if (width) this.drawingWidth = width;
  }

  createShape(shape, startCanvasX, startCanvasY, endCanvasX, endCanvasY) {
    const [sx, sy] = this.canvasToPDF(startCanvasX, startCanvasY);
    const [ex, ey] = this.canvasToPDF(endCanvasX, endCanvasY);
    const pad = Math.max(1, this.drawingWidth || 2);
    const rect = [
      Math.min(sx, ex) - pad,
      Math.min(sy, ey) - pad,
      Math.max(sx, ex) + pad,
      Math.max(sy, ey) + pad
    ];
    const annot = {
      id: this.generateId(),
      type: 'shape',
      shape,
      page: this.currentPageIndex,
      rect,
      points: [[sx, sy], [ex, ey]],
      color: this.drawingColor,
      width: this.drawingWidth,
      opacity: 1,
      created: new Date(),
      modified: new Date()
    };
    return this.addAnnotation(annot);
  }

  createFreeText(startCanvasX, startCanvasY, endCanvasX, endCanvasY, text) {
    const [sx, sy] = this.canvasToPDF(startCanvasX, startCanvasY);
    const [ex, ey] = this.canvasToPDF(endCanvasX, endCanvasY);
    const rect = [Math.min(sx, ex), Math.min(sy, ey), Math.max(sx, ex), Math.max(sy, ey)];
    if ((rect[2] - rect[0]) < 24 || (rect[3] - rect[1]) < 16) return null;
    const annot = {
      id: this.generateId(),
      type: 'freeText',
      page: this.currentPageIndex,
      rect,
      color: [0.1, 0.1, 0.1],
      textColor: [0, 0, 0],
      fillColor: [1, 1, 1],
      fillOpacity: 0.85,
      fontSize: 12,
      contents: text || 'Text',
      created: new Date(),
      modified: new Date()
    };
    return this.addAnnotation(annot);
  }

  createTextComment(canvasX, canvasY, text) {
    const [x, y] = this.canvasToPDF(canvasX, canvasY);
    const annot = {
      id: this.generateId(),
      type: 'text',
      page: this.currentPageIndex,
      rect: [x, y - 22, x + 22, y],
      color: [1, 0.9, 0.1],
      contents: text || 'Comment',
      iconName: 'Comment',
      open: false,
      created: new Date(),
      modified: new Date()
    };
    return this.addAnnotation(annot);
  }
}

/**
 * Drawing Tool for freehand ink annotations
 */
class DrawingTool {
  constructor(annotationManager) {
    this.annotationManager = annotationManager;
    this.isDrawing = false;
    this.currentPath = [];
    this.previewCanvas = null;
    this.previewCtx = null;
  }

  /**
   * Initialize preview canvas
   */
  initPreviewCanvas(container) {
    if (!container) return;
    let layer = null;
    try {
      layer = container.querySelector(':scope > canvas.drawing-preview-layer');
    } catch (_) {
      layer = Array.from(container.children || []).find(el => el && el.classList && el.classList.contains('drawing-preview-layer')) || null;
    }
    if (!layer) {
      layer = document.createElement('canvas');
      layer.className = 'drawing-preview-layer';
      layer.style.position = 'absolute';
      layer.style.top = '0';
      layer.style.left = '0';
      layer.style.pointerEvents = 'none';
      layer.style.zIndex = '15';
      container.appendChild(layer);
    }
    this.previewCanvas = layer;
    this.previewCtx = layer.getContext('2d');

    const annotCanvas = this.annotationManager.annotationCanvas;
    if (annotCanvas) {
      this.previewCanvas.width = annotCanvas.width;
      this.previewCanvas.height = annotCanvas.height;
      this.previewCanvas.style.width = annotCanvas.style.width || `${annotCanvas.width}px`;
      this.previewCanvas.style.height = annotCanvas.style.height || `${annotCanvas.height}px`;
      this.previewCanvas.style.left = annotCanvas.style.left || '0';
      this.previewCanvas.style.top = annotCanvas.style.top || '0';
      // Match the annotation layer's hi-res backing transform so the live
      // preview stroke is as crisp as the committed one at any zoom.
      const q = this.annotationManager.__renderQuality || 1;
      this.previewCtx.setTransform(q, 0, 0, q, 0, 0);
    }
  }

  /**
   * Start drawing
   */
  startDrawing(canvasX, canvasY) {
    this.isDrawing = true;

    // Convert canvas coordinates to PDF coordinates
    const scale = this.annotationManager.scale;
    const pageHeight = this.annotationManager.pageHeight;

    const pdfX = canvasX / scale;
    const pdfY = pageHeight - (canvasY / scale);

    this.currentPath = [[pdfX, pdfY]];
    this.renderPreview();
  }

  /**
   * Continue drawing
   */
  continueDrawing(canvasX, canvasY) {
    if (!this.isDrawing) return;

    const scale = this.annotationManager.scale;
    const pageHeight = this.annotationManager.pageHeight;

    const pdfX = canvasX / scale;
    const pdfY = pageHeight - (canvasY / scale);

    this.currentPath.push([pdfX, pdfY]);
    this.renderPreview();
  }

  /**
   * Finish drawing and create ink annotation
   */
  finishDrawing() {
    if (!this.isDrawing || this.currentPath.length < 2) {
      this.isDrawing = false;
      this.clearPreview();
      return null;
    }

    this.isDrawing = false;

    // Calculate bounding box
    const rect = this.calculatePathBounds(this.currentPath);

    // Create ink annotation
    const annot = {
      id: this.annotationManager.generateId(),
      type: 'ink',
      page: this.annotationManager.currentPageIndex,
      rect: rect,
      inkList: [this.currentPath],
      color: this.annotationManager.drawingColor,
      width: this.annotationManager.drawingWidth,
      opacity: 1.0,
      created: new Date(),
      modified: new Date()
    };

    this.annotationManager.addAnnotation(annot);
    this.currentPath = [];
    this.clearPreview();

    return annot.id;
  }

  /**
   * Cancel drawing
   */
  cancelDrawing() {
    this.isDrawing = false;
    this.currentPath = [];
    this.clearPreview();
  }

  /**
   * Render preview of current path
   */
  renderPreview() {
    if (!this.previewCtx) return;

    const ctx = this.previewCtx;
    const canvas = this.previewCanvas;

    // Clear canvas
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    if (this.currentPath.length < 2) return;

    const mgr = this.annotationManager;

    ctx.strokeStyle = mgr.rgbToCss(mgr.drawingColor);
    ctx.lineWidth = mgr.drawingWidth * mgr.scale;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    ctx.beginPath();

    for (let i = 0; i < this.currentPath.length; i++) {
      const [pdfX, pdfY] = this.currentPath[i];
      const [canvasX, canvasY] = mgr.pdfToCanvas(pdfX, pdfY);

      if (i === 0) {
        ctx.moveTo(canvasX, canvasY);
      } else {
        ctx.lineTo(canvasX, canvasY);
      }
    }

    ctx.stroke();
  }

  /**
   * Clear preview canvas
   */
  clearPreview() {
    if (this.previewCtx) {
      this.previewCtx.clearRect(0, 0, this.previewCanvas.width, this.previewCanvas.height);
    }
  }

  /**
   * Calculate bounding box for a path
   */
  calculatePathBounds(path) {
    if (path.length === 0) return [0, 0, 0, 0];

    let minX = Infinity, minY = Infinity;
    let maxX = -Infinity, maxY = -Infinity;

    for (const [x, y] of path) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }

    // Add padding for line width
    const padding = this.annotationManager.drawingWidth / 2;

    return [
      minX - padding,
      minY - padding,
      maxX + padding,
      maxY + padding
    ];
  }
}

// Export for use in other modules
if (typeof window !== 'undefined') {
  window.AnnotationManager = AnnotationManager;
  window.DrawingTool = DrawingTool;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { AnnotationManager, DrawingTool };
}
