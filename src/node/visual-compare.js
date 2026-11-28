const { PNG } = require('pngjs');
const pixelmatchModule = require('pixelmatch');
const pixelmatch = (typeof pixelmatchModule === 'function')
  ? pixelmatchModule
  : pixelmatchModule.default;
const sharp = require('sharp');

/**
 * Visual Comparison Engine
 * Compares rendered PDF pages against reference images to detect visual differences
 */
class VisualCompareEngine {
  constructor(config = {}) {
    this.pixelThreshold = Number.isFinite(config.pixelThreshold) ? config.pixelThreshold : 0.1;
    this.minDiffArea = config.minDiffArea || 10; // minimum pixels for a diff region
    this.ssimThreshold = config.ssimThreshold || 0.95;
  }

  /**
   * Compare two images and return detailed analysis
   * @param {Buffer} actualImage - PNG buffer
   * @param {Buffer} referenceImage - PNG buffer
   * @returns {Promise<ComparisonResult>}
   */
  async compareImages(actualImage, referenceImage) {
    // Decode both images
    const actual = PNG.sync.read(actualImage);
    const reference = PNG.sync.read(referenceImage);

    // Ensure images are same size
    if (actual.width !== reference.width || actual.height !== reference.height) {
      // Always align to reference dimensions (ground truth) to avoid diff noise
      const targetWidth = reference.width || actual.width;
      const targetHeight = reference.height || actual.height;

      const [resizedActual, resizedReference] = await Promise.all([
        this._resizeImage(actualImage, targetWidth, targetHeight),
        // Only resize reference if it differs (rare), else reuse original
        (reference.width === targetWidth && reference.height === targetHeight)
          ? referenceImage
          : this._resizeImage(referenceImage, targetWidth, targetHeight)
      ]);

      return this.compareImages(resizedActual, resizedReference);
    }

    // Create diff image
    const diff = new PNG({ width: actual.width, height: actual.height });

    // Perform pixel comparison
    const pixelDiffCount = pixelmatch(
      actual.data,
      reference.data,
      diff.data,
      actual.width,
      actual.height,
      { threshold: this.pixelThreshold }
    );

    const totalPixels = actual.width * actual.height;
    const diffPercentage = (pixelDiffCount / totalPixels) * 100;

    // Calculate SSIM
    const ssimScore = await this._calculateSSIM(actualImage, referenceImage);

    // Calculate MSE (Mean Squared Error)
    const mse = this._calculateMSE(actual.data, reference.data);

    // Detect diff regions
    const regions = this._detectDiffRegions(diff, actual.width, actual.height);

    // Generate annotated diff image
    const diffImage = await this._generateDiffImage(actual, reference, diff, regions);

    // Generate heatmap
    const heatmap = await this._generateHeatmap(actual, reference);

    // Classify the difference
    const classification = this._classifyDifference({
      pixelDiffCount,
      diffPercentage,
      ssimScore,
      regions
    });

    // Generate cropped zoom regions for top issues
    const zoomCrops = await this._generateZoomCrops(
      actual,
      reference,
      diff,
      regions.slice(0, 5) // Top 5 most significant regions
    );

    const isMatch = pixelDiffCount === 0 ||
      (diffPercentage < 1 && ssimScore > 0.995);

    return {
      match: isMatch,
      metrics: {
        pixelDiffCount,
        diffPercentage,
        ssimScore,
        mse
      },
      regions,
      diffImage,
      heatmap,
      zoomCrops, // Cropped comparison images focused on issues
      classification
    };
  }

  /**
   * Classify the type of visual difference
   * @param {object} diffData
   * @returns {object} classification
   */
  _classifyDifference(diffData) {
    const { pixelDiffCount, diffPercentage, ssimScore, regions } = diffData;

    const classification = {
      primaryType: 'unknown',
      confidence: 0,
      characteristics: {
        hasHorizontalShift: false,
        hasVerticalShift: false,
        hasColorChange: false,
        hasMissingContent: false,
        hasExtraContent: false,
        affectedArea: diffPercentage
      }
    };

    // No difference
    if (pixelDiffCount === 0) {
      classification.primaryType = 'exact';
      classification.confidence = 1.0;
      return classification;
    }

    // Minor difference
    if (diffPercentage < 1) {
      classification.primaryType = 'minor';
      classification.confidence = 0.9;
      return classification;
    }

    // Analyze region patterns
    if (regions.length > 0) {
      // Check for horizontal pattern (spacing issues)
      const isHorizontal = this._isHorizontalPattern(regions);
      if (isHorizontal) {
        classification.characteristics.hasHorizontalShift = true;
        classification.primaryType = 'spacing';
        classification.confidence = 0.85;
        return classification;
      }

      // Check for box pattern (missing glyphs)
      const hasBoxes = this._hasBoxPattern(regions);
      if (hasBoxes) {
        classification.characteristics.hasMissingContent = true;
        classification.primaryType = 'glyph';
        classification.confidence = 0.9;
        return classification;
      }
    }

    // High SSIM but high pixel diff = color issue
    if (ssimScore > 0.9 && diffPercentage > 5) {
      classification.characteristics.hasColorChange = true;
      classification.primaryType = 'color';
      classification.confidence = 0.8;
      return classification;
    }

    // Low SSIM = major structural difference
    if (ssimScore < 0.7) {
      classification.primaryType = 'major';
      classification.confidence = 0.9;
      return classification;
    }

    // Default to content change
    classification.primaryType = 'content';
    classification.confidence = 0.5;
    return classification;
  }

  /**
   * Check if diff regions form horizontal pattern (spacing issue indicator)
   */
  _isHorizontalPattern(regions) {
    if (regions.length === 0) return false;

    const avgWidth = regions.reduce((sum, r) => sum + r.width, 0) / regions.length;
    const avgHeight = regions.reduce((sum, r) => sum + r.height, 0) / regions.length;

    // Wide strips indicate horizontal spacing issues
    return avgWidth > avgHeight * 3;
  }

  /**
   * Check for small square regions (tofu/missing glyph pattern)
   */
  _hasBoxPattern(regions) {
    return regions.some(r => {
      const ratio = r.width / r.height;
      // Square-ish regions smaller than 50px
      return ratio > 0.5 && ratio < 2 && r.width < 50 && r.height < 50;
    });
  }

  /**
   * Detect connected diff regions using flood fill
   */
  _detectDiffRegions(diff, width, height) {
    const visited = new Uint8Array(width * height);
    const regions = [];

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (visited[idx]) continue;

        const pixelIdx = idx * 4;
        // Check if pixel is marked as different (red in diff image)
        if (diff.data[pixelIdx] > 200) { // Red channel
          const region = this._floodFill(diff, visited, x, y, width, height);
          if (region.pixels >= this.minDiffArea) {
            regions.push(region);
          }
        }
      }
    }

    return regions;
  }

  /**
   * Flood fill to find connected diff region
   */
  _floodFill(diff, visited, startX, startY, width, height) {
    const stack = [[startX, startY]];
    let minX = startX, maxX = startX;
    let minY = startY, maxY = startY;
    let pixels = 0;

    while (stack.length > 0) {
      const [x, y] = stack.pop();
      const idx = y * width + x;

      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      if (visited[idx]) continue;

      const pixelIdx = idx * 4;
      if (diff.data[pixelIdx] <= 200) continue; // Not a diff pixel

      visited[idx] = 1;
      pixels++;

      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);

      // Add neighbors
      stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
    }

    return {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
      pixels,
      severity: pixels > 1000 ? 'major' : pixels > 100 ? 'moderate' : 'minor',
      type: 'unknown'
    };
  }

  /**
   * Generate annotated diff image with regions highlighted
   */
  async _generateDiffImage(actual, reference, diff, regions) {
    // Create side-by-side comparison
    const width = actual.width * 2 + 10; // 10px gap
    const height = actual.height;
    const composite = new PNG({ width, height });

    // Fill with white
    composite.data.fill(255);

    // Copy actual to left side
    this._copyPNG(actual, composite, 0, 0);

    // Copy reference to right side
    this._copyPNG(reference, composite, actual.width + 10, 0);

    // Draw region boxes on both sides
    for (const region of regions) {
      this._drawRect(composite, region.x, region.y, region.width, region.height, [255, 0, 0, 255]);
      this._drawRect(composite, actual.width + 10 + region.x, region.y, region.width, region.height, [255, 0, 0, 255]);
    }

    return PNG.sync.write(composite);
  }

  /**
   * Generate heatmap showing pixel differences
   */
  async _generateHeatmap(actual, reference) {
    const heatmap = new PNG({ width: actual.width, height: actual.height });

    for (let y = 0; y < actual.height; y++) {
      for (let x = 0; x < actual.width; x++) {
        const idx = (y * actual.width + x) * 4;

        // Calculate pixel difference
        const rDiff = Math.abs(actual.data[idx] - reference.data[idx]);
        const gDiff = Math.abs(actual.data[idx + 1] - reference.data[idx + 1]);
        const bDiff = Math.abs(actual.data[idx + 2] - reference.data[idx + 2]);
        const avgDiff = (rDiff + gDiff + bDiff) / 3;

        // Map to heatmap color (green = match, red = difference)
        if (avgDiff < 10) {
          // Green for matches
          heatmap.data[idx] = 0;
          heatmap.data[idx + 1] = 255;
          heatmap.data[idx + 2] = 0;
        } else {
          // Red gradient for differences
          const intensity = Math.min(255, avgDiff * 2);
          heatmap.data[idx] = intensity;
          heatmap.data[idx + 1] = 0;
          heatmap.data[idx + 2] = 0;
        }
        heatmap.data[idx + 3] = 255; // Alpha
      }
    }

    return PNG.sync.write(heatmap);
  }

  /**
   * Calculate Structural Similarity Index (SSIM)
   */
  async _calculateSSIM(image1Buffer, image2Buffer) {
    try {
      // Convert images to grayscale for SSIM calculation
      const [gray1, gray2] = await Promise.all([
        sharp(image1Buffer).greyscale().raw().toBuffer({ resolveWithObject: true }),
        sharp(image2Buffer).greyscale().raw().toBuffer({ resolveWithObject: true })
      ]);

      // Simple SSIM calculation
      // Full SSIM requires complex windowing; this is a simplified version
      const { data: data1, info: info1 } = gray1;
      const { data: data2 } = gray2;

      let sumDiff = 0;
      let sumSquare1 = 0;
      let sumSquare2 = 0;

      for (let i = 0; i < data1.length; i++) {
        const diff = data1[i] - data2[i];
        sumDiff += diff * diff;
        sumSquare1 += data1[i] * data1[i];
        sumSquare2 += data2[i] * data2[i];
      }

      const mse = sumDiff / data1.length;
      const maxVal = 255;
      const ssim = 1 - (mse / (maxVal * maxVal));

      return Math.max(0, Math.min(1, ssim));
    } catch (err) {
      console.warn('SSIM calculation failed:', err.message);
      return 0;
    }
  }

  /**
   * Calculate Mean Squared Error
   */
  _calculateMSE(data1, data2) {
    let sum = 0;
    const len = Math.min(data1.length, data2.length);

    for (let i = 0; i < len; i += 4) {
      const r = data1[i] - data2[i];
      const g = data1[i + 1] - data2[i + 1];
      const b = data1[i + 2] - data2[i + 2];
      sum += (r * r + g * g + b * b) / 3;
    }

    return sum / (len / 4);
  }

  /**
   * Resize image to target dimensions
   */
  async _resizeImage(imageBuffer, width, height) {
    return sharp(imageBuffer)
      .resize(width, height, {
        fit: 'contain',
        background: { r: 255, g: 255, b: 255, alpha: 1 }
      })
      .png()
      .toBuffer();
  }

  /**
   * Copy one PNG into another at specified position
   */
  _copyPNG(source, dest, offsetX, offsetY) {
    for (let y = 0; y < source.height; y++) {
      for (let x = 0; x < source.width; x++) {
        const srcIdx = (y * source.width + x) * 4;
        const destIdx = ((y + offsetY) * dest.width + (x + offsetX)) * 4;

        dest.data[destIdx] = source.data[srcIdx];
        dest.data[destIdx + 1] = source.data[srcIdx + 1];
        dest.data[destIdx + 2] = source.data[srcIdx + 2];
        dest.data[destIdx + 3] = source.data[srcIdx + 3];
      }
    }
  }

  /**
   * Draw rectangle border on PNG
   */
  _drawRect(png, x, y, width, height, color) {
    // Top and bottom
    for (let i = 0; i < width; i++) {
      this._setPixel(png, x + i, y, color);
      this._setPixel(png, x + i, y + height - 1, color);
    }
    // Left and right
    for (let i = 0; i < height; i++) {
      this._setPixel(png, x, y + i, color);
      this._setPixel(png, x + width - 1, y + i, color);
    }
  }

  /**
   * Set pixel color
   */
  _setPixel(png, x, y, color) {
    if (x < 0 || x >= png.width || y < 0 || y >= png.height) return;
    const idx = (y * png.width + x) * 4;
    png.data[idx] = color[0];
    png.data[idx + 1] = color[1];
    png.data[idx + 2] = color[2];
    png.data[idx + 3] = color[3];
  }

  /**
   * Generate cropped and zoomed comparison images for top issue regions
   * @param {PNG} actual - Actual PNG object
   * @param {PNG} reference - Reference PNG object
   * @param {PNG} diff - Diff PNG object
   * @param {Array} regions - Diff regions to focus on
   * @returns {Promise<Array>} Array of zoom crop buffers with metadata
   */
  async _generateZoomCrops(actual, reference, diff, regions) {
    const crops = [];

    for (let i = 0; i < regions.length; i++) {
      const region = regions[i];

      // Add padding around the region (20% on each side)
      const padding = Math.max(20, Math.floor(Math.min(region.width, region.height) * 0.2));
      const cropX = Math.max(0, region.x - padding);
      const cropY = Math.max(0, region.y - padding);
      const cropWidth = Math.min(actual.width - cropX, region.width + padding * 2);
      const cropHeight = Math.min(actual.height - cropY, region.height + padding * 2);

      // Skip if crop is too small
      if (cropWidth < 10 || cropHeight < 10) continue;

      try {
        // Create side-by-side comparison: actual | reference | diff
        const singleWidth = cropWidth;
        const singleHeight = cropHeight;
        const totalWidth = singleWidth * 3 + 40; // 3 images + spacing
        const totalHeight = singleHeight + 60; // Extra space for labels

        const composite = new PNG({ width: totalWidth, height: totalHeight });

        // Fill with white background
        composite.data.fill(255);

        // Extract and copy crops
        const actualCrop = this._extractRegion(actual, cropX, cropY, cropWidth, cropHeight);
        const refCrop = this._extractRegion(reference, cropX, cropY, cropWidth, cropHeight);
        const diffCrop = this._extractRegion(diff, cropX, cropY, cropWidth, cropHeight);

        // Copy into composite (with 10px spacing)
        this._copyPNG(actualCrop, composite, 10, 50);
        this._copyPNG(refCrop, composite, singleWidth + 20, 50);
        this._copyPNG(diffCrop, composite, singleWidth * 2 + 30, 50);

        // Draw borders around each section
        const borderColor = [200, 200, 200, 255];
        this._drawRect(composite, 9, 49, singleWidth + 2, singleHeight + 2, borderColor);
        this._drawRect(composite, singleWidth + 19, 49, singleWidth + 2, singleHeight + 2, borderColor);
        this._drawRect(composite, singleWidth * 2 + 29, 49, singleWidth + 2, singleHeight + 2, borderColor);

        // Convert to buffer
        const buffer = PNG.sync.write(composite);

        crops.push({
          index: i,
          region: {
            x: cropX,
            y: cropY,
            width: cropWidth,
            height: cropHeight,
            originalRegion: region
          },
          buffer,
          description: `Issue ${i + 1}: ${region.type || 'unknown'} (${cropWidth}x${cropHeight}px)`
        });
      } catch (err) {
        console.warn(`[VisualCompare] Failed to generate crop ${i}:`, err.message);
      }
    }

    return crops;
  }

  /**
   * Extract a rectangular region from a PNG
   */
  _extractRegion(png, x, y, width, height) {
    const crop = new PNG({ width, height });

    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) {
        const srcX = x + dx;
        const srcY = y + dy;

        if (srcX >= 0 && srcX < png.width && srcY >= 0 && srcY < png.height) {
          const srcIdx = (srcY * png.width + srcX) * 4;
          const destIdx = (dy * width + dx) * 4;

          crop.data[destIdx] = png.data[srcIdx];
          crop.data[destIdx + 1] = png.data[srcIdx + 1];
          crop.data[destIdx + 2] = png.data[srcIdx + 2];
          crop.data[destIdx + 3] = png.data[srcIdx + 3];
        }
      }
    }

    return crop;
  }
}

module.exports = { VisualCompareEngine };
