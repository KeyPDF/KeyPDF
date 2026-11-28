/**
 * CoordinateTransform - Centralized coordinate conversion for PDF editing
 *
 * Manages transformations between three coordinate systems:
 * 1. PDF coordinates - (0,0) at bottom-left, y-axis up
 * 2. Canvas coordinates - (0,0) at top-left, y-axis down, logical size
 * 3. Screen/CSS coordinates - (0,0) at top-left, zoomed viewport
 *
 * Eliminates coordinate conversion bugs by providing single source of truth.
 */
class CoordinateTransform {
  /**
   * @param {number} pageWidth - Logical PDF page width
   * @param {number} pageHeight - Logical PDF page height
   * @param {number} zoom - Current zoom level (1.0 = 100%)
   * @param {number} offsetX - Page box offset X (from MediaBox/CropBox)
   * @param {number} offsetY - Page box offset Y (from MediaBox/CropBox)
   * @param {HTMLElement} container - Container element (for runtime zoom detection)
   */
  constructor(pageWidth, pageHeight, zoom = 1, offsetX = 0, offsetY = 0, container = null) {
    this.pageWidth = pageWidth;
    this.pageHeight = pageHeight;
    this.zoom = zoom;
    this.offsetX = offsetX;
    this.offsetY = offsetY;
    this.container = container;
  }

  // ========== Zoom Management ==========

  /**
   * Update zoom level
   * @param {number} newZoom - New zoom level
   */
  updateZoom(newZoom) {
    this.zoom = newZoom;
  }

  /**
   * Auto-detect current zoom from container element
   * @returns {number} Detected zoom level
   */
  detectZoom() {
    if (!this.container) return this.zoom;

    const containerRect = this.container.getBoundingClientRect();
    const baseWidth = this.pageWidth;
    const baseHeight = this.pageHeight;

    if (baseWidth > 0) {
      this.zoom = containerRect.width / baseWidth;
    } else if (baseHeight > 0) {
      this.zoom = containerRect.height / baseHeight;
    }

    return this.zoom;
  }

  /**
   * Get current zoom with runtime detection if container available
   * @returns {{x: number, y: number}} Zoom scales for x and y axes
   */
  getZoomScales() {
    if (!this.container) {
      return { x: this.zoom, y: this.zoom };
    }

    const containerRect = this.container.getBoundingClientRect();
    const baseWidth = this.pageWidth;
    const baseHeight = this.pageHeight;

    const zoomX = baseWidth > 0 ? (containerRect.width / baseWidth) : this.zoom;
    const zoomY = baseHeight > 0 ? (containerRect.height / baseHeight) : this.zoom;

    return { x: zoomX, y: zoomY };
  }

  // ========== Matrix Operations ==========

  /**
   * Multiply two transformation matrices
   * @param {number[]} a - First matrix [a, b, c, d, e, f]
   * @param {number[]} b - Second matrix
   * @returns {number[]} Result matrix
   */
  multiplyMatrix(a, b) {
    // Use window.multiplyMatrix if available (for consistency)
    if (typeof window !== 'undefined' && typeof window.multiplyMatrix === 'function') {
      return window.multiplyMatrix(a, b);
    }

    // Fallback implementation
    return [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5]
    ];
  }

  /**
   * Create translation matrix
   * @param {number} x - X translation
   * @param {number} y - Y translation
   * @returns {number[]} Translation matrix
   */
  translationMatrix(x, y) {
    // Use window.translationMatrix if available
    if (typeof window !== 'undefined' && typeof window.translationMatrix === 'function') {
      return window.translationMatrix(x, y);
    }

    return [1, 0, 0, 1, x, y];
  }

  /**
   * Create scaling matrix
   * @param {number} sx - X scale factor
   * @param {number} sy - Y scale factor
   * @returns {number[]} Scaling matrix
   */
  scalingMatrix(sx, sy) {
    return [sx, 0, 0, sy, 0, 0];
  }

  /**
   * Create rotation matrix
   * @param {number} angle - Rotation angle in radians
   * @returns {number[]} Rotation matrix
   */
  rotationMatrix(angle) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return [cos, sin, -sin, cos, 0, 0];
  }

  /**
   * Calculate matrix determinant (for orientation detection)
   * @param {number[]} matrix - Matrix [a, b, c, d, e, f]
   * @returns {number} Determinant value
   */
  matrixDeterminant(matrix) {
    return matrix[0] * matrix[3] - matrix[1] * matrix[2];
  }

  // ========== PDF ↔ Canvas Conversions ==========

  /**
   * Convert PDF matrix to CSS matrix
   * Handles Y-axis flip (PDF: bottom-up, CSS: top-down)
   *
   * @param {number[]} pdfMatrix - PDF transformation matrix [a, b, c, d, e, f]
   * @returns {number[]} CSS transformation matrix
   */
  pdfMatrixToCSS(pdfMatrix) {
    const [a, b, c, d, e, f] = pdfMatrix;

    // Y-axis flip and offset adjustment
    return [
      a,
      -b,
      -c,
      d,
      e - this.offsetX,
      this.pageHeight + this.offsetY - f
    ];
  }

  /**
   * Convert CSS matrix back to PDF matrix
   * @param {number[]} cssMatrix - CSS transformation matrix
   * @returns {number[]} PDF transformation matrix
   */
  cssMatrixToPDF(cssMatrix) {
    const [a, b, c, d, e, f] = cssMatrix;

    return [
      a,
      -b,
      -c,
      d,
      e + this.offsetX,
      this.pageHeight + this.offsetY - f
    ];
  }

  // ========== Screen ↔ Local Conversions ==========

  /**
   * Convert screen/client coordinates to local PDF coordinates
   * Accounts for container position and zoom
   *
   * @param {number} clientX - Screen X coordinate
   * @param {number} clientY - Screen Y coordinate
   * @returns {{x: number, y: number}} Local PDF coordinates
   */
  screenToLocal(clientX, clientY) {
    if (!this.container) {
      // Fallback without container
      return {
        x: clientX / this.zoom,
        y: clientY / this.zoom
      };
    }

    const containerRect = this.container.getBoundingClientRect();
    const scales = this.getZoomScales();

    const invZoomX = scales.x > 0 ? (1 / scales.x) : 1;
    const invZoomY = scales.y > 0 ? (1 / scales.y) : 1;

    return {
      x: (clientX - containerRect.left) * invZoomX,
      y: (clientY - containerRect.top) * invZoomY
    };
  }

  /**
   * Convert local PDF coordinates to screen/client coordinates
   *
   * @param {number} localX - Local PDF X coordinate
   * @param {number} localY - Local PDF Y coordinate
   * @returns {{x: number, y: number}} Screen coordinates
   */
  localToScreen(localX, localY) {
    if (!this.container) {
      // Fallback without container
      return {
        x: localX * this.zoom,
        y: localY * this.zoom
      };
    }

    const containerRect = this.container.getBoundingClientRect();
    const scales = this.getZoomScales();

    return {
      x: containerRect.left + localX * scales.x,
      y: containerRect.top + localY * scales.y
    };
  }

  /**
   * Convert screen rect to local rect
   * @param {DOMRect} screenRect - Screen rectangle
   * @returns {{left: number, top: number, right: number, bottom: number, width: number, height: number}}
   */
  screenRectToLocal(screenRect) {
    const topLeft = this.screenToLocal(screenRect.left, screenRect.top);
    const bottomRight = this.screenToLocal(screenRect.right, screenRect.bottom);

    return {
      left: topLeft.x,
      top: topLeft.y,
      right: bottomRight.x,
      bottom: bottomRight.y,
      width: bottomRight.x - topLeft.x,
      height: bottomRight.y - topLeft.y
    };
  }

  /**
   * Convert local rect to screen rect
   * @param {{left: number, top: number, right: number, bottom: number}} localRect
   * @returns {{left: number, top: number, right: number, bottom: number, width: number, height: number}}
   */
  localRectToScreen(localRect) {
    const topLeft = this.localToScreen(localRect.left, localRect.top);
    const bottomRight = this.localToScreen(localRect.right, localRect.bottom);

    return {
      left: topLeft.x,
      top: topLeft.y,
      right: bottomRight.x,
      bottom: bottomRight.y,
      width: bottomRight.x - topLeft.x,
      height: bottomRight.y - topLeft.y
    };
  }

  // ========== PDF ↔ Screen (Composite) ==========

  /**
   * Convert PDF coordinates directly to screen coordinates
   * @param {number} pdfX - PDF X coordinate
   * @param {number} pdfY - PDF Y coordinate (bottom-up)
   * @returns {{x: number, y: number}} Screen coordinates
   */
  pdfToScreen(pdfX, pdfY) {
    // Step 1: PDF to canvas (Y-flip)
    const canvasY = this.pageHeight - pdfY;

    // Step 2: Canvas to screen (zoom + container offset)
    return this.localToScreen(pdfX, canvasY);
  }

  /**
   * Convert screen coordinates to PDF coordinates
   * @param {number} screenX - Screen X coordinate
   * @param {number} screenY - Screen Y coordinate
   * @returns {{x: number, y: number}} PDF coordinates (bottom-up)
   */
  screenToPDF(screenX, screenY) {
    // Step 1: Screen to canvas (remove zoom + container offset)
    const local = this.screenToLocal(screenX, screenY);

    // Step 2: Canvas to PDF (Y-flip)
    return {
      x: local.x,
      y: this.pageHeight - local.y
    };
  }

  // ========== Utility Methods ==========

  /**
   * Get inverse zoom transform for DOM elements
   * Used to keep DOM layers at logical size when canvas is zoomed
   *
   * @returns {string} CSS transform value
   */
  getInverseZoomTransform() {
    const scales = this.getZoomScales();
    const invZoomX = scales.x > 0 ? (1 / scales.x) : 1;
    const invZoomY = scales.y > 0 ? (1 / scales.y) : 1;

    return `scale(${invZoomX}, ${invZoomY})`;
  }

  /**
   * Get zoom-adjusted position for DOM elements
   * @param {number} offsetX - Logical X offset
   * @param {number} offsetY - Logical Y offset
   * @returns {{left: string, top: string}} CSS position values
   */
  getZoomAdjustedPosition(offsetX, offsetY) {
    const scales = this.getZoomScales();

    return {
      left: `${offsetX * scales.x}px`,
      top: `${offsetY * scales.y}px`
    };
  }

  /**
   * Normalize rect (ensure left < right, top < bottom, minimum size)
   * @param {{left: number, top: number, right: number, bottom: number}} rect
   * @param {number} minWidth - Minimum width (default 0.6)
   * @param {number} minHeight - Minimum height (default 1.5)
   * @returns {{left: number, top: number, right: number, bottom: number, width: number, height: number}}
   */
  normalizeRect(rect, minWidth = 0.6, minHeight = 1.5) {
    if (!rect) return null;

    let { left, top, right, bottom } = rect;

    if (!Number.isFinite(left) || !Number.isFinite(top) ||
        !Number.isFinite(right) || !Number.isFinite(bottom)) {
      return null;
    }

    // Ensure left < right, top < bottom
    if (right < left) {
      [left, right] = [right, left];
    }
    if (bottom < top) {
      [top, bottom] = [bottom, top];
    }

    // Apply minimum size
    if ((right - left) < minWidth) {
      const cx = (left + right) * 0.5;
      left = cx - minWidth * 0.5;
      right = cx + minWidth * 0.5;
    }
    if ((bottom - top) < minHeight) {
      const cy = (top + bottom) * 0.5;
      top = cy - minHeight * 0.5;
      bottom = cy + minHeight * 0.5;
    }

    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top
    };
  }

  /**
   * Clone this transform with updated parameters
   * @param {Partial<{pageWidth, pageHeight, zoom, offsetX, offsetY, container}>} updates
   * @returns {CoordinateTransform} New instance
   */
  clone(updates = {}) {
    return new CoordinateTransform(
      updates.pageWidth ?? this.pageWidth,
      updates.pageHeight ?? this.pageHeight,
      updates.zoom ?? this.zoom,
      updates.offsetX ?? this.offsetX,
      updates.offsetY ?? this.offsetY,
      updates.container ?? this.container
    );
  }

  /**
   * Get debug info for troubleshooting
   * @returns {object} Debug information
   */
  getDebugInfo() {
    const scales = this.getZoomScales();
    return {
      pageWidth: this.pageWidth,
      pageHeight: this.pageHeight,
      zoom: this.zoom,
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      hasContainer: !!this.container,
      zoomScales: scales,
      containerRect: this.container ? this.container.getBoundingClientRect() : null
    };
  }
}

// Export for both browser and Node.js
if (typeof module !== 'undefined' && module.exports) {
  module.exports = CoordinateTransform;
}
if (typeof window !== 'undefined') {
  window.CoordinateTransform = CoordinateTransform;
}
