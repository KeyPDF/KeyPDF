const { execSync } = require('child_process');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');

/**
 * Reference Renderer
 * Uses trusted system PDF renderers (pdftoppm/mutool) to generate reference images
 */
class ReferenceRenderer {
  constructor() {
    this.renderer = this._detectRenderer();
  }

  /**
   * Detect available trusted PDF renderer
   */
  _detectRenderer() {
    // Try pdftoppm (poppler - used by Firefox, Chrome)
    try {
      execSync('which pdftoppm', { stdio: 'pipe' });
      return 'pdftoppm';
    } catch (e) {}

    // Try mutool (MuPDF)
    try {
      execSync('which mutool', { stdio: 'pipe' });
      return 'mutool';
    } catch (e) {}

    // Try ghostscript
    try {
      execSync('which gs', { stdio: 'pipe' });
      return 'ghostscript';
    } catch (e) {}

    throw new Error('No trusted PDF renderer found. Install poppler-utils, mupdf-tools, or ghostscript');
  }

  /**
   * Render a PDF page using trusted system renderer
   * @param {string|Buffer} pdfPath - PDF file path or buffer
   * @param {number} pageNumber - 1-based page number
   * @param {number} scale - Render scale (default 2.0)
   * @returns {Promise<Buffer>} PNG image buffer
   */
  async renderPage(pdfPath, pageNumber = 1, scale = 2.0) {
    // Ensure we have a file path
    let tmpFile = null;
    let pdfFile = pdfPath;

    if (Buffer.isBuffer(pdfPath)) {
      tmpFile = path.join(os.tmpdir(), `ref-${Date.now()}.pdf`);
      await fs.writeFile(tmpFile, pdfPath);
      pdfFile = tmpFile;
    }

    try {
      const dpi = Math.round(72 * scale); // Convert scale to DPI

      if (this.renderer === 'pdftoppm') {
        return await this._renderWithPdftoppm(pdfFile, pageNumber, dpi);
      } else if (this.renderer === 'mutool') {
        return await this._renderWithMutool(pdfFile, pageNumber, dpi);
      } else if (this.renderer === 'ghostscript') {
        return await this._renderWithGhostscript(pdfFile, pageNumber, dpi);
      }

      throw new Error(`Unknown renderer: ${this.renderer}`);
    } finally {
      // Clean up temp file
      if (tmpFile) {
        try {
          await fs.unlink(tmpFile);
        } catch (e) {}
      }
    }
  }

  /**
   * Render using pdftoppm (poppler-utils)
   */
  async _renderWithPdftoppm(pdfFile, pageNumber, dpi) {
    const tmpDir = os.tmpdir();
    const outputPrefix = path.join(tmpDir, `pdftoppm-${Date.now()}`);

    try {
      // pdftoppm -png -f <first-page> -l <last-page> -r <dpi> <pdf> <output-prefix>
      execSync(`pdftoppm -png -f ${pageNumber} -l ${pageNumber} -r ${dpi} "${pdfFile}" "${outputPrefix}"`, {
        stdio: 'pipe'
      });

      // pdftoppm creates files like: outputPrefix-1.png, outputPrefix-2.png, etc.
      const outputFile = `${outputPrefix}-${pageNumber}.png`;

      // Read the generated PNG
      const pngBuffer = await fs.readFile(outputFile);

      // Clean up
      await fs.unlink(outputFile);

      return pngBuffer;
    } catch (err) {
      throw new Error(`pdftoppm failed: ${err.message}`);
    }
  }

  /**
   * Render using mutool (MuPDF)
   */
  async _renderWithMutool(pdfFile, pageNumber, dpi) {
    const tmpFile = path.join(os.tmpdir(), `mutool-${Date.now()}-p${pageNumber}.png`);

    try {
      // mutool draw -o <output> -r <dpi> <pdf> <page>
      execSync(`mutool draw -o "${tmpFile}" -r ${dpi} "${pdfFile}" ${pageNumber}`, {
        stdio: 'pipe'
      });

      const pngBuffer = await fs.readFile(tmpFile);
      await fs.unlink(tmpFile);

      return pngBuffer;
    } catch (err) {
      throw new Error(`mutool failed: ${err.message}`);
    }
  }

  /**
   * Render using Ghostscript
   */
  async _renderWithGhostscript(pdfFile, pageNumber, dpi) {
    const tmpFile = path.join(os.tmpdir(), `gs-${Date.now()}-p${pageNumber}.png`);

    try {
      // gs -dNOPAUSE -dBATCH -sDEVICE=png16m -r<dpi> -dFirstPage=<n> -dLastPage=<n> -sOutputFile=<output> <pdf>
      execSync(`gs -dNOPAUSE -dBATCH -sDEVICE=png16m -r${dpi} -dFirstPage=${pageNumber} -dLastPage=${pageNumber} -sOutputFile="${tmpFile}" "${pdfFile}"`, {
        stdio: 'pipe'
      });

      const pngBuffer = await fs.readFile(tmpFile);
      await fs.unlink(tmpFile);

      return pngBuffer;
    } catch (err) {
      throw new Error(`ghostscript failed: ${err.message}`);
    }
  }

  /**
   * Render multiple pages
   * @param {string|Buffer} pdfPath
   * @param {Array<number>} pages - Page numbers
   * @param {number} scale
   * @returns {Promise<Array<Buffer>>}
   */
  async renderPages(pdfPath, pages, scale = 2.0) {
    const results = [];
    for (const pageNum of pages) {
      const buffer = await this.renderPage(pdfPath, pageNum, scale);
      results.push(buffer);
    }
    return results;
  }

}

module.exports = { ReferenceRenderer };
