(function () {
  // Update zoom display
  window.updateZoomDisplay = function() {
    const zoomDisplay = document.getElementById('zoomDisplay');
    if (!zoomDisplay || typeof window.getPDFZoom !== 'function') return;

    const zoom = window.getPDFZoom();
    if (zoom && zoom.value) {
      zoomDisplay.textContent = Math.round(zoom.value * 100) + '%';
    } else {
      zoomDisplay.textContent = '100%';
    }
  };

  window.updateFileNameDisplay = function(filename) {
    const fileTitle = document.getElementById('fileName');
    if (fileTitle) {
      fileTitle.textContent = filename || 'No document loaded';
    }
  };

  window.__currentPdfFileName__ = null;
  window.__textboxPanelOpen = false;
  window.__textboxSelectedLineId = null;
  window.__textboxOperatorModalOpen = false;
  window.__textboxOperatorModalLineId = null;
  window.__textboxInlineEditorLineId = null;
  window.__textboxInlineSelectionStart = 0;
  window.__textboxInlineSelectionEnd = 0;
  let applyingTextboxOutlines = false;

  function getTextboxManagerContainer() {
    return document.getElementById('outputContainer');
  }

  function getTextboxLineHosts() {
    const container = getTextboxManagerContainer();
    if (!container) return [];
    const hosts = [];
    if (Array.isArray(container.__pdfTextLines)) {
      hosts.push(container);
    }
    container.querySelectorAll('.pdf-page').forEach((page) => {
      if (Array.isArray(page.__pdfTextLines)) {
        hosts.push(page);
      }
    });
    return hosts.length ? hosts : [container];
  }

  function getTextboxPanelState() {
    const container = getTextboxManagerContainer();
    const hosts = getTextboxLineHosts();
    const lines = [];
    hosts.forEach((host) => {
      const hostLines = Array.isArray(host && host.__pdfTextLines) ? host.__pdfTextLines : [];
      hostLines.forEach((line) => {
        if (line && typeof line === 'object') {
          line.__textboxHost = host;
        }
        lines.push(line);
      });
    });
    if (!lines.length && container) {
      const seenLayerIds = new Set();
      Array.from(container.querySelectorAll('.custom-textbox-layer, .custom-rebuilt-textbox-layer')).forEach((layer, index) => {
        const rawId = String(layer && layer.dataset ? (layer.dataset.lineId || layer.dataset.textboxIndex || `layer-${index}`) : `layer-${index}`);
        const host = layer.closest && layer.closest('.pdf-page') ? layer.closest('.pdf-page') : container;
        const key = `${rawId}::${hosts.indexOf(host)}`;
        if (seenLayerIds.has(key)) return;
        seenLayerIds.add(key);
        const left = Number.parseFloat(layer.style.left) || 0;
        const top = Number.parseFloat(layer.style.top) || 0;
        const width = Number.parseFloat(layer.style.width) || layer.offsetWidth || 0;
        const height = Number.parseFloat(layer.style.height) || layer.offsetHeight || 0;
        lines.push({
          id: rawId,
          text: String(layer.dataset && layer.dataset.text ? layer.dataset.text : ''),
          left,
          top,
          width,
          height,
          hidden: layer.dataset && layer.dataset.hidden === 'true',
          __textboxHost: host,
          __layerElement: layer,
          __layerOnly: true
        });
      });
    }
    return { container, hosts, lines };
  }

  function findTextboxLineEntry(lineId) {
    const { lines } = getTextboxPanelState();
    const id = String(lineId || '');
    const line = lines.find((item) => item && String(item.id) === id) || null;
    return {
      line,
      host: line && line.__textboxHost ? line.__textboxHost : getTextboxManagerContainer(),
      lines
    };
  }

  function getLineFontSize(line) {
    const run = line && Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
    return Math.max(1, Number(run && run.fontSize) || Number(line && line.height) || 12);
  }

  function getLineEdges(line) {
    const left = Number(line && line.left) || 0;
    const width = Math.max(0, Number(line && line.width) || 0);
    return {
      left,
      right: left + width,
      width,
      center: left + width * 0.5
    };
  }

  function horizontalOverlapRatio(a, b) {
    const left = Math.max(a.left, b.left);
    const right = Math.min(a.right, b.right);
    const overlap = Math.max(0, right - left);
    return overlap / Math.max(1, Math.min(a.width || 1, b.width || 1));
  }

  function medianNumber(values, fallback = 0) {
    const nums = (Array.isArray(values) ? values : [])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    if (!nums.length) return fallback;
    const mid = Math.floor(nums.length / 2);
    return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) * 0.5;
  }

  function getTextboxPageSize(lines, host) {
    const model = host && host.__pdfTextSelectionModel;
    const maxRight = Math.max(0, ...lines.map((line) => (Number(line.left) || 0) + (Number(line.width) || 0)));
    const maxBottom = Math.max(0, ...lines.map((line) => (Number(line.top) || 0) + (Number(line.height) || 0)));
    return {
      width: Number(model && model.pageWidth) || Number(host && host.clientWidth) || maxRight,
      height: Number(model && model.pageHeight) || Number(host && host.clientHeight) || maxBottom
    };
  }

  function detectArticlePageTextboxGroups(lines, host) {
    if (!Array.isArray(lines) || lines.length < 24) return null;
    const sorted = lines.slice().sort((a, b) => {
      const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
      if (Math.abs(dy) > 3) return dy;
      return (Number(a.left) || 0) - (Number(b.left) || 0);
    });
    const page = getTextboxPageSize(sorted, host);
    const pageW = Math.max(1, Number(page.width) || 0);
    const pageH = Math.max(1, Number(page.height) || 0);
    const medianHeight = medianNumber(sorted.map(getLineFontSize), 10);
    const isTwoColumnJoinedLine = (line) => {
      const text = String(line && line.text || '');
      return text.includes('\t');
    };
    const lowerPageLines = sorted.filter((line) => (Number(line.top) || 0) > pageH * 0.28);
    const joinedLines = lowerPageLines.filter(isTwoColumnJoinedLine);
    const lineCenter = (line) => (Number(line.left) || 0) + (Number(line.width) || 0) * 0.5;
    const leftAnchored = lowerPageLines.filter((line) => lineCenter(line) < pageW * 0.5);
    const rightAnchored = lowerPageLines.filter((line) => lineCenter(line) >= pageW * 0.5);
    const leftAnchorXs = leftAnchored.map((line) => Number(line.left) || 0).sort((a, b) => a - b);
    const rightAnchorXs = rightAnchored.map((line) => Number(line.left) || 0).sort((a, b) => a - b);
    const medianOf = (values) => {
      if (!values.length) return 0;
      const mid = Math.floor(values.length / 2);
      return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) * 0.5;
    };
    const leftColX = medianOf(leftAnchorXs);
    const rightColX = medianOf(rightAnchorXs);
    const columnGap = rightColX - (leftColX + pageW * 0.35);
    const bimodalBody = leftAnchored.length >= 6
      && rightAnchored.length >= 6
      && rightColX - leftColX > pageW * 0.25
      && columnGap > 0;
    if (joinedLines.length < 8 && !bimodalBody) return null;

    const sortedByTop = lowerPageLines
      .slice()
      .sort((a, b) => (Number(a.top) || 0) - (Number(b.top) || 0));
    // Find the first line where the two-column body actually begins: the
    // topmost Y where both columns have a line within medianHeight*3 of each
    // other. Affiliations/emails land in one column only, so they fail this
    // test and stay in preBody with the title.
    const findBimodalBodyStart = () => {
      if (!bimodalBody) return null;
      const leftSorted = leftAnchored.slice().sort((a, b) => (Number(a.top) || 0) - (Number(b.top) || 0));
      const rightSorted = rightAnchored.slice().sort((a, b) => (Number(a.top) || 0) - (Number(b.top) || 0));
      const tol = Math.max(18, medianHeight * 3);
      for (const ll of leftSorted) {
        const ly = Number(ll.top) || 0;
        const match = rightSorted.find((rl) => Math.abs((Number(rl.top) || 0) - ly) <= tol);
        if (match) {
          const my = Number(match.top) || 0;
          return ly <= my ? ll : match;
        }
      }
      return null;
    };
    const firstBodyLine = joinedLines.length
      ? joinedLines.slice().sort((a, b) => (Number(a.top) || 0) - (Number(b.top) || 0))[0]
      : (findBimodalBodyStart() || sortedByTop[0]);
    const bodyTop = Math.max(0, (Number(firstBodyLine.top) || 0) - Math.max(18, medianHeight * 1.8));
    const preBody = sorted.filter((line) => (Number(line.top) || 0) < bodyTop);
    const body = sorted.filter((line) => (Number(line.top) || 0) >= bodyTop);
    if (preBody.length < 3 || body.length < 8) return null;

    const leftBody = [];
    const rightBody = [];
    const splitJoinedBodyLine = (line) => {
      const text = String(line && line.text || '');
      const left = Number(line && line.left) || 0;
      const top = Number(line && line.top) || 0;
      const width = Number(line && line.width) || 0;
      const hasTab = text.includes('\t');
      if (!hasTab && width < pageW * 0.62) return null;
      const parts = hasTab ? text.split(/\t+/) : (() => {
        const words = text.trim().split(/\s+/).filter(Boolean);
        if (words.length < 8) return [text];
        const mid = Math.ceil(words.length * 0.5);
        return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
      })();
      const leftText = String(parts.shift() || '').trim();
      const rightText = parts.join(' ').trim();
      if (!leftText || !rightText) return null;
      const rightLeft = Math.max(pageW * 0.50, left + width * 0.52);
      const leftWidth = Math.max(1, rightLeft - left - Math.max(8, medianHeight));
      const rightWidth = Math.max(1, left + width - rightLeft);
      const allRuns = Array.isArray(line.runs) ? line.runs : [];
      const runCenter = (r) => (Number(r && r.x) || 0) + (Number(r && r.width) || 0) * 0.5;
      const leftRuns = allRuns.filter((r) => runCenter(r) < rightLeft);
      const rightRuns = allRuns.filter((r) => runCenter(r) >= rightLeft);
      return [
        { ...line, text: leftText, left, top, width: leftWidth, runs: leftRuns },
        { ...line, text: rightText, left: rightLeft, top, width: rightWidth, runs: rightRuns }
      ];
    };
    for (const line of body) {
      const split = splitJoinedBodyLine(line);
      if (split) {
        leftBody.push(split[0]);
        rightBody.push(split[1]);
        continue;
      }
      const left = Number(line && line.left) || 0;
      const width = Number(line && line.width) || 0;
      const center = left + width * 0.5;
      if (center < pageW * 0.5 || left < pageW * 0.35) leftBody.push(line);
      else rightBody.push(line);
    }
    if (leftBody.length < 4 || rightBody.length < 4) return null;

    const groups = [];
    groups.push(preBody);
    groups.push(leftBody);
    groups.push(rightBody);

    return groups
      .filter((group) => group.length)
      .map((group) => group.slice().sort((a, b) => {
        const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
        if (Math.abs(dy) > 3) return dy;
        return (Number(a.left) || 0) - (Number(b.left) || 0);
      }));
  }

  function sortTextboxGroup(group) {
    return (Array.isArray(group) ? group : []).slice().sort((a, b) => {
      const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
      if (Math.abs(dy) > 3) return dy;
      return (Number(a.left) || 0) - (Number(b.left) || 0);
    });
  }

  function textboxGroupBounds(group) {
    const lines = Array.isArray(group) ? group : [];
    const left = Math.min(...lines.map((line) => Number(line.left) || 0));
    const top = Math.min(...lines.map((line) => Number(line.top) || 0));
    const right = Math.max(...lines.map((line) => (Number(line.left) || 0) + (Number(line.width) || 0)));
    const bottom = Math.max(...lines.map((line) => (Number(line.top) || 0) + (Number(line.height) || 0)));
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  function isIsolatedPageNumberGroup(group, pageW) {
    const lines = Array.isArray(group) ? group : [];
    if (lines.length !== 1) return false;
    const line = lines[0];
    const text = String(line && line.text || '').trim();
    const width = Number(line && line.width) || 0;
    return /^[0-9ivxlcdm]+$/i.test(text) && width <= Math.max(40, pageW * 0.12);
  }

  function mergeLooseTextboxGroups(hostGroups, host) {
    const groups = (Array.isArray(hostGroups) ? hostGroups : []).filter((group) => Array.isArray(group) && group.length);
    if (groups.length < 2) return groups;
    const allLines = groups.flat();
    const page = getTextboxPageSize(allLines, host);
    const pageW = Math.max(1, Number(page.width) || 0);
    const medianHeight = medianNumber(allLines.map(getLineFontSize), 10);
    const sorted = groups.slice().sort((a, b) => textboxGroupBounds(a).top - textboxGroupBounds(b).top);
    const merged = [];
    for (const group of sorted) {
      const current = sortTextboxGroup(group);
      const currentBounds = textboxGroupBounds(current);
      const prev = merged[merged.length - 1] || null;
      if (!prev || isIsolatedPageNumberGroup(prev, pageW) || isIsolatedPageNumberGroup(current, pageW)) {
        merged.push(current);
        continue;
      }
      const prevBounds = textboxGroupBounds(prev);
      const gap = currentBounds.top - prevBounds.bottom;
      const overlap = Math.max(0, Math.min(prevBounds.right, currentBounds.right) - Math.max(prevBounds.left, currentBounds.left));
      const verticalOverlap = Math.max(0, Math.min(prevBounds.bottom, currentBounds.bottom) - Math.max(prevBounds.top, currentBounds.top));
      const overlapRatio = overlap / Math.max(1, Math.min(prevBounds.width || 1, currentBounds.width || 1));
      const leftClose = Math.abs(currentBounds.left - prevBounds.left) <= Math.max(36, medianHeight * 4);
      const verticallyRelated = gap >= -Math.max(2, medianHeight * 0.6) && gap <= Math.max(72, medianHeight * 7);
      const overlappingSameColumn = verticalOverlap > 0.5 && overlapRatio >= 0.25;
      if (overlappingSameColumn || (verticallyRelated && (overlapRatio >= 0.25 || leftClose))) {
        prev.push(...current);
        prev.sort((a, b) => {
          const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
          if (Math.abs(dy) > 3) return dy;
          return (Number(a.left) || 0) - (Number(b.left) || 0);
        });
      } else {
        merged.push(current);
      }
    }
    return merged;
  }

  function partitionLinesByColumn(lines) {
    const columns = [];
    const medianHeight = (() => {
      const values = lines.map(getLineFontSize).filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b);
      if (!values.length) return 12;
      const mid = Math.floor(values.length / 2);
      return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) * 0.5;
    })();
    const sorted = lines.slice().sort((a, b) => {
      const ae = getLineEdges(a);
      const be = getLineEdges(b);
      return ae.left - be.left || (Number(a.top) || 0) - (Number(b.top) || 0);
    });
    for (const line of sorted) {
      const edges = getLineEdges(line);
      let best = null;
      let bestScore = -Infinity;
      for (const column of columns) {
        const colEdges = { left: column.left, right: column.right, width: Math.max(1, column.right - column.left), center: (column.left + column.right) * 0.5 };
        const overlap = horizontalOverlapRatio(edges, colEdges);
        const leftClose = Math.abs(edges.left - column.anchorLeft) <= Math.max(36, medianHeight * 3.5);
        const centerInside = edges.center >= column.left - Math.max(12, medianHeight) && edges.center <= column.right + Math.max(12, medianHeight);
        if (overlap >= 0.25 || leftClose || centerInside) {
          const score = overlap * 100 - Math.abs(edges.left - column.anchorLeft) * 0.01;
          if (score > bestScore) {
            best = column;
            bestScore = score;
          }
        }
      }
      if (!best) {
        columns.push({
          left: edges.left,
          right: edges.right,
          anchorLeft: edges.left,
          lines: [line]
        });
      } else {
        best.lines.push(line);
        best.left = Math.min(best.left, edges.left);
        best.right = Math.max(best.right, edges.right);
        const sortedLefts = best.lines.map((item) => getLineEdges(item).left).sort((a, b) => a - b);
        best.anchorLeft = sortedLefts[Math.floor(sortedLefts.length / 2)];
      }
    }
    return columns
      .sort((a, b) => a.left - b.left)
	      .map((column) => column.lines);
	  }

  function groupAdjacentTextboxLines(lines) {
    if (!Array.isArray(lines) || !lines.length) return [];
    const byHost = new Map();
    for (const line of lines) {
      if (!line) continue;
      const host = line.__textboxHost || getTextboxManagerContainer();
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(line);
    }
    const groups = [];
    byHost.forEach((hostLines, host) => {
      const hostGroups = [];
      const explicitGroups = new Map();
      const ungrouped = [];
      hostLines.forEach((line) => {
        const gid = line && line.__textboxEditGroupId ? String(line.__textboxEditGroupId) : '';
        if (!gid) {
          ungrouped.push(line);
          return;
        }
        if (!explicitGroups.has(gid)) explicitGroups.set(gid, []);
        explicitGroups.get(gid).push(line);
      });
      explicitGroups.forEach((group) => {
        hostGroups.push(group.slice().sort((a, b) => {
          const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
          if (Math.abs(dy) > 3) return dy;
          return (Number(a.left) || 0) - (Number(b.left) || 0);
        }));
      });
      const articleGroups = detectArticlePageTextboxGroups(ungrouped, host);
      const columns = articleGroups && articleGroups.length
        ? articleGroups
        : partitionLinesByColumn(ungrouped);
      for (const columnLines of columns) {
        const sorted = columnLines.slice().sort((a, b) => {
          const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
          if (Math.abs(dy) > 3) return dy;
          return (Number(a.left) || 0) - (Number(b.left) || 0);
        });
        if (!sorted.length) continue;
        const positiveBottomGaps = [];
        for (let gi = 1; gi < sorted.length; gi++) {
          const prev = sorted[gi - 1];
          const line = sorted[gi];
          const gap = (Number(line.top) || 0) - ((Number(prev.top) || 0) + Math.max(4, Number(prev.height) || getLineFontSize(prev)));
          if (Number.isFinite(gap) && gap >= 0) positiveBottomGaps.push(gap);
        }
        const typicalBottomGap = positiveBottomGaps.length
          ? medianNumber(
              positiveBottomGaps
                .slice()
                .sort((a, b) => a - b)
                .slice(0, Math.max(1, Math.ceil(positiveBottomGaps.length * 0.65))),
              0
            )
          : 0;
        const _gapMax = positiveBottomGaps.reduce((m, g) => g > m ? g : m, 0);
        const _gapMean = positiveBottomGaps.length ? positiveBottomGaps.reduce((s, g) => s + g, 0) / positiveBottomGaps.length : 0;
        const _gapStdDev = positiveBottomGaps.length > 1 ? Math.sqrt(positiveBottomGaps.reduce((s, g) => s + (g - _gapMean) ** 2, 0) / positiveBottomGaps.length) : 0;
        const _medianFs = medianNumber(sorted.map(getLineFontSize), 12);
        const _avgWords = sorted.length ? sorted.reduce((s, l) => s + String(l && l.text || '').trim().split(/\s+/).filter(Boolean).length, 0) / sorted.length : 0;
        const isTableLike = positiveBottomGaps.length >= 8
          && _gapStdDev < Math.max(1.0, _gapMean * 0.25)
          && _gapMax < _medianFs
          && typicalBottomGap < _medianFs
          && _avgWords > 0 && _avgWords < 6;
        let cur = [sorted[0]];
        for (let i = 1; i < sorted.length; i++) {
          const prev = cur[cur.length - 1];
          const line = sorted[i];
          const prevBottom = (Number(prev.top) || 0) + (Number(prev.height) || 0);
          const yGap = (Number(line.top) || 0) - prevBottom;
          const maxH = Math.max(Number(prev.height) || 0, Number(line.height) || 0, 1);
          const groupLeft = Math.min(...cur.map((item) => Number(item.left) || 0));
          const leftDiff = Math.abs((Number(line.left) || 0) - groupLeft);
          const overlapTolerance = Math.max(2, maxH * 0.55);
          const maxJoinGap = isTableLike
            ? Math.max(0, typicalBottomGap * 0.5 + 1)
            : Math.min(Math.max(10, maxH * 1.35, typicalBottomGap + maxH * 0.75), maxH * 1.85);
          const yClose = yGap >= -overlapTolerance && yGap <= maxJoinGap;
          const xAligned = leftDiff < Math.max(50, maxH * 4);
          const prevFs = getLineFontSize(prev);
          const curFs = getLineFontSize(line);
          const fsOk = Math.min(prevFs, curFs) / Math.max(prevFs, curFs) > 0.6;
          const gapSuggestsParagraphBreak = yGap > Math.max(10, maxH * 0.55)
            && Math.min(prevFs, curFs) / Math.max(prevFs, curFs) < 0.82;
          if (yClose && xAligned && fsOk && !gapSuggestsParagraphBreak) {
            cur.push(line);
          } else {
            hostGroups.push(cur);
            cur = [line];
          }
        }
        hostGroups.push(cur);
      }
      groups.push(...hostGroups);
    });
    return groups;
  }

  function getTextboxPanelGroups(lines) {
    return groupAdjacentTextboxLines(lines)
      .filter((group) => {
        const host = Array.isArray(group) && group.length ? (group[0].__textboxHost || null) : null;
        const page = getTextboxPageSize(group, host);
        const pageW = Math.max(1, Number(page && page.width) || 0);
        return !isIsolatedPageNumberGroup(group, pageW);
      })
      .map((group, index) => {
      const ids = group.map((line) => String(line && line.id || '')).filter(Boolean);
      const lefts = group
        .map((line) => Number(line && line.left))
        .filter((value) => Number.isFinite(value))
        .sort((a, b) => a - b);
      const groupLeft = lefts.length ? lefts[0] : 0;
      const rights = group
        .map((line) => (Number(line && line.left) || 0) + (Number(line && line.width) || 0))
        .filter((value) => Number.isFinite(value))
        .sort((a, b) => a - b);
      const groupRight = rights.length ? rights[rights.length - 1] : groupLeft;
      const groupWidth = Math.max(0, groupRight - groupLeft);
      const fontSizes = group
        .map((line) => getLineFontSize(line))
        .filter((value) => Number.isFinite(value) && value > 0)
        .sort((a, b) => a - b);
      const medianFont = fontSizes.length
        ? (fontSizes[Math.floor((fontSizes.length - 1) / 2)] + fontSizes[Math.floor(fontSizes.length / 2)]) * 0.5
        : 12;
      const tabWidth = Math.max(12, medianFont * 2.5);
      const text = group.map((line) => {
        const raw = line && typeof line.rebuiltText === 'string' && line.rebuiltText.trim()
          ? line.rebuiltText.trim()
          : (line && typeof line.text === 'string' ? line.text.trim() : '');
        if (!raw) return '';
        const alignment = String(line && line.alignment || '').toLowerCase();
        if (alignment === 'center' || alignment === 'right') return raw;
        const lineLeft = Number(line && line.left) || 0;
        const lineWidth = Math.max(0, Number(line && line.width) || 0);
        const leftIndent = Math.max(0, lineLeft - groupLeft);
        const rightIndent = Math.max(0, groupRight - (lineLeft + lineWidth));
        const looksCentered = groupWidth > 0
          && lineWidth < groupWidth * 0.92
          && Math.abs(leftIndent - rightIndent) <= Math.max(4, getLineFontSize(line) * 0.75);
        if (looksCentered) return raw;
        const indent = Math.max(0, (Number(line && line.left) || 0) - groupLeft);
        const tabs = Math.max(0, Math.round(indent / tabWidth));
        return `${'\t'.repeat(tabs)}${raw}`;
      }).filter(Boolean).join('\n');
      const hidden = group.length > 0 && group.every((line) => !!(line && line.hidden));
      return {
        id: `textbox-group-${index}`,
        ids,
        lines: group,
        text,
        hidden
      };
      });
  }

  window.__textboxDebug = window.__textboxDebug || {};
  window.__textboxDebug.getTextboxPanelGroups = getTextboxPanelGroups;

  function encodeTextboxGroupIds(ids) {
    return (Array.isArray(ids) ? ids : []).map((id) => encodeURIComponent(String(id))).join('|');
  }

  function decodeTextboxGroupIds(value) {
    return String(value || '').split('|').filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch (_) {
        return part;
      }
    });
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function applyTextboxOutlineState() {
    const { container, lines } = getTextboxPanelState();
    if (!container) return;
    applyingTextboxOutlines = true;
    try {
      container.classList.remove('show-textbox-bounds');
      container.querySelectorAll('.debug-textbox-group-outline').forEach((node) => node.remove());
      const layers = Array.from(container.querySelectorAll('.custom-textbox-layer, .custom-rebuilt-textbox-layer'));
      layers.forEach((layer) => {
        const lineId = String(layer.dataset.lineId || '');
        const isSelected = !!lineId && lineId === String(window.__textboxSelectedLineId || '');
        layer.classList.toggle('is-selected', isSelected);
      });
      if (!window.__textboxPanelOpen) return;
      const groups = getTextboxPanelGroups(lines);
      const boxes = [];
      groups.forEach((group, index) => {
        const groupLines = Array.isArray(group.lines) ? group.lines : [];
        if (!groupLines.length) return;
        const host = groupLines[0].__textboxHost || container;
        if (!host) return;
        const left = Math.min(...groupLines.map((line) => Number(line.left) || 0));
        const top = Math.min(...groupLines.map((line) => Number(line.top) || 0));
        const right = Math.max(...groupLines.map((line) => (Number(line.left) || 0) + (Number(line.width) || 0)));
        const bottom = Math.max(...groupLines.map((line) => (Number(line.top) || 0) + (Number(line.height) || 0)));
        if (!(right > left && bottom > top)) return;
        boxes.push({ group, index, host, left, top, right, bottom });
      });

      const intersectingGroupIndexes = new Set();
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          const a = boxes[i];
          const b = boxes[j];
          if (a.host !== b.host) continue;
          const overlapWidth = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapHeight = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapWidth > 0.5 && overlapHeight > 0.5) {
            intersectingGroupIndexes.add(a.index);
            intersectingGroupIndexes.add(b.index);
          }
        }
      }

      boxes.forEach(({ group, index, host, left, top, right, bottom }) => {
        const outline = document.createElement('div');
        outline.className = 'debug-textbox-group-outline';
        outline.dataset.groupIndex = String(index);
        outline.style.left = `${Math.max(0, left - 2)}px`;
        outline.style.top = `${Math.max(0, top - 2)}px`;
        outline.style.width = `${Math.max(1, right - left + 4)}px`;
        outline.style.height = `${Math.max(1, bottom - top + 4)}px`;
        if (group.ids.includes(String(window.__textboxSelectedLineId || ''))) {
          outline.classList.add('is-selected');
        }
        if (intersectingGroupIndexes.has(index)) {
          outline.classList.add('has-intersection');
          outline.style.borderColor = 'rgba(221,85,58,.95)';
        }
        if (window.getComputedStyle(host).position === 'static') {
          host.style.position = 'relative';
        }
        host.appendChild(outline);
      });
    } finally {
      setTimeout(() => { applyingTextboxOutlines = false; }, 0);
    }
  }

  function getTextboxInlineEditor() {
    return document.getElementById('textboxInlineEditor');
  }

  function getTextboxInlineCaret() {
    return document.getElementById('textboxInlineCaret');
  }

  function getTextboxActiveLayer(lineId) {
    const { container } = getTextboxPanelState();
    if (!container || !lineId) return null;
    const escapedLineId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(String(lineId))
      : String(lineId);
    return container.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${escapedLineId}"], .custom-textbox-layer[data-line-id="${escapedLineId}"]`);
  }

  function buildInlineCaret(line) {
    const container = line && line.__textboxHost ? line.__textboxHost : getTextboxManagerContainer();
    if (!container || !line) return null;
    let caret = getTextboxInlineCaret();
    if (!caret) {
      caret = document.createElement('div');
      caret.id = 'textboxInlineCaret';
      caret.className = 'textbox-inline-caret';
      container.appendChild(caret);
    }
    return caret;
  }

  function getSelectionCharsForLine(line) {
    const container = line && line.__textboxHost ? line.__textboxHost : getTextboxManagerContainer();
    const model = container && container.__pdfTextSelectionModel;
    if (!model || !Array.isArray(model.chars) || !line) return [];
    const sourceRunIds = new Set(Array.isArray(line.sourceRunIds) ? line.sourceRunIds.map((id) => Number(id)).filter(Number.isFinite) : []);
    return model.chars
      .filter((ch) => ch && sourceRunIds.has(Number(ch.sourceRunId)))
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  }

  function computeTextboxSpacingMetrics(line) {
    const chars = getSelectionCharsForLine(line);
    if (!chars.length) {
      return {
        pdfCharSpacing: 0,
        pdfWordSpacing: 0,
        computedSpaceWidth: 0,
        computedAvgAdvance: 0
      };
    }
    const primaryRun = line && Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
    const ux = Number.isFinite(Number(primaryRun && primaryRun.ux)) ? Number(primaryRun.ux) : 1;
    const uy = Number.isFinite(Number(primaryRun && primaryRun.uy)) ? Number(primaryRun.uy) : 0;
    const project = (rect) => {
      const left = Number(rect && rect.left) || 0;
      const right = Number(rect && rect.right) || 0;
      const top = Number(rect && rect.top) || 0;
      const bottom = Number(rect && rect.bottom) || 0;
      const cx = (left + right) * 0.5;
      const cy = (top + bottom) * 0.5;
      return cx * ux + cy * uy;
    };
    const widths = [];
    const spaceWidths = [];
    for (let i = 0; i < chars.length; i++) {
      const current = chars[i];
      const rect = current && current.rect;
      if (!rect) continue;
      widths.push(Number(rect.width) || 0);
      if (String(current.ch || '') === ' ') {
        spaceWidths.push(Number(rect.width) || 0);
        continue;
      }
      const next = chars[i + 1];
      if (!next || !next.rect) continue;
      const currentPos = project(rect);
      const nextPos = project(next.rect);
      const gap = Math.max(0, nextPos - currentPos);
      if (String(next.ch || '') === ' ') {
        spaceWidths.push(gap);
      }
    }
    const avg = (values) => {
      const valid = values.filter((value) => Number.isFinite(value) && value > 0);
      if (!valid.length) return 0;
      return valid.reduce((sum, value) => sum + value, 0) / valid.length;
    };
    return {
      pdfCharSpacing: Number(primaryRun && primaryRun.charSpacing) || 0,
      pdfWordSpacing: Number(primaryRun && primaryRun.wordSpacing) || 0,
      computedSpaceWidth: avg(spaceWidths),
      computedAvgAdvance: avg(widths)
    };
  }

  function getCaretIndexFromPoint(line, clientX, clientY) {
    const chars = getSelectionCharsForLine(line);
    if (!chars.length) return 0;
    let bestIndex = chars.length;
    let bestScore = Infinity;
    for (let i = 0; i < chars.length; i++) {
      const rect = chars[i] && chars[i].rect;
      if (!rect) continue;
      const midX = (Number(rect.left) + Number(rect.right)) * 0.5;
      const midY = (Number(rect.top) + Number(rect.bottom)) * 0.5;
      const dx = clientX - midX;
      const dy = clientY - midY;
      const score = dx * dx + dy * dy;
      if (score < bestScore) {
        bestScore = score;
        bestIndex = clientX < midX ? i : (i + 1);
      }
    }
    return Math.max(0, Math.min(bestIndex, chars.length));
  }

  function updateTextboxInlineCaret(lineId) {
    const { line, host } = findTextboxLineEntry(lineId);
    if (!host || !lineId || !line) return false;
    const caret = buildInlineCaret(line);
    if (!caret) return false;
    const chars = getSelectionCharsForLine(line);
    const caretIndex = Math.max(0, Math.min(Number(window.__textboxInlineSelectionEnd) || 0, chars.length));
    const targetRect = chars.length
      ? (caretIndex <= 0
          ? chars[0].rect
          : chars[Math.min(chars.length - 1, caretIndex - 1)].rect)
      : { left: Number(line.left) || 0, top: Number(line.top) || 0, height: Number(line.height) || 18, width: 0, right: Number(line.left) || 0 };
    const placeAtEnd = chars.length && caretIndex > 0;
    const left = placeAtEnd
      ? Number(targetRect.right)
      : Number(targetRect.left);
    const top = Number(targetRect.top);
    const height = Math.max(14, Number(targetRect.height) || Number(line.height) || 18);
    const caretWidth = Math.max(2, Math.min(5, height * 0.08));
    const outlineWidth = Math.max(2, Math.min(6, height * 0.1));
    caret.dataset.lineId = String(lineId);
    caret.style.left = `${left}px`;
    caret.style.top = `${top}px`;
    caret.style.height = `${height}px`;
    caret.style.setProperty('--textbox-caret-width', `${caretWidth}px`);
    caret.style.display = 'block';
    const activeLayer = getTextboxActiveLayer(lineId);
    if (activeLayer) {
      activeLayer.classList.add('is-editing');
      activeLayer.style.setProperty('--textbox-edit-outline-width', `${outlineWidth}px`);
    }
    return true;
  }

  function removeTextboxInlineEditor(commit = true) {
    const editor = getTextboxInlineEditor();
    const caret = getTextboxInlineCaret();
    if (!editor) return false;
    const lineId = String(editor.dataset.lineId || '');
    if (commit && lineId) {
      commitTextboxInlineEdit(lineId, editor.value || '');
    }
    if (editor.parentNode) editor.parentNode.removeChild(editor);
    if (caret && caret.parentNode) caret.parentNode.removeChild(caret);
    const activeLayer = getTextboxActiveLayer(lineId);
    if (activeLayer) {
      activeLayer.classList.remove('is-editing');
      activeLayer.style.removeProperty('--textbox-edit-outline-width');
    }
    window.__textboxInlineEditorLineId = null;
    window.__textboxInlineSelectionStart = 0;
    window.__textboxInlineSelectionEnd = 0;
    return true;
  }

  function commitTextboxInlineEdit(lineId, value) {
    const { line, host } = findTextboxLineEntry(lineId);
    if (!host || !lineId || !line) return false;
    const editedText = typeof window.__pdfNormalizeTextboxEditableText === 'function'
      ? window.__pdfNormalizeTextboxEditableText(value || '')
      : String(value || '');
    if (typeof host.__pdfRebuildTextboxOperators === 'function') {
      const rebuilt = host.__pdfRebuildTextboxOperators(lineId, editedText);
      line.rebuiltText = editedText;
      line.rebuiltOperatorGroups = Array.isArray(rebuilt) ? rebuilt.slice() : [];
      line.hidden = false;
    }
    window.refreshTextboxPanel();
    if (typeof window.__queueCurrentThumbnailSync === 'function') {
      window.__queueCurrentThumbnailSync();
    }
    updateTextboxInlineCaret(lineId);
    return true;
  }

  function openTextboxInlineEditor(lineId, clientX = null, clientY = null) {
    const { line, host } = findTextboxLineEntry(lineId);
    if (!host || !lineId || !line) return false;
    const existingEditor = getTextboxInlineEditor();
    if (existingEditor && String(existingEditor.dataset.lineId || '') === String(lineId)) {
      const caretIndex = (Number.isFinite(Number(clientX)) && Number.isFinite(Number(clientY)))
        ? getCaretIndexFromPoint(line, Number(clientX), Number(clientY))
        : (existingEditor.selectionEnd || existingEditor.value.length);
      existingEditor.focus({ preventScroll: true });
      existingEditor.setSelectionRange(caretIndex, caretIndex);
      window.__textboxInlineSelectionStart = caretIndex;
      window.__textboxInlineSelectionEnd = caretIndex;
      updateTextboxInlineCaret(lineId);
      return true;
    }
    removeTextboxInlineEditor(false);
    const editor = document.createElement('textarea');
    editor.id = 'textboxInlineEditor';
    editor.className = 'textbox-inline-editor';
    editor.dataset.lineId = String(lineId);
    editor.value = typeof line.rebuiltText === 'string' ? line.rebuiltText : (line.text || '');
    editor.setAttribute('aria-hidden', 'true');
    editor.setAttribute('tabindex', '-1');
    editor.style.position = 'fixed';
    editor.style.left = '-10000px';
    editor.style.top = '0';
    editor.style.width = '1px';
    editor.style.height = '1px';
    editor.style.opacity = '0';
    editor.style.pointerEvents = 'none';
    editor.style.padding = '0';
    editor.style.border = '0';
    editor.style.margin = '0';
    document.body.appendChild(editor);
    window.__textboxInlineEditorLineId = String(lineId);
    window.__textboxSelectedLineId = String(lineId);
    const initialCaretIndex = (Number.isFinite(Number(clientX)) && Number.isFinite(Number(clientY)))
      ? getCaretIndexFromPoint(line, Number(clientX), Number(clientY))
      : editor.value.length;
    window.__textboxInlineSelectionStart = initialCaretIndex;
    window.__textboxInlineSelectionEnd = initialCaretIndex;
    applyTextboxOutlineState();
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(initialCaretIndex, initialCaretIndex);
    updateTextboxInlineCaret(lineId);
    editor.addEventListener('input', function() {
      window.__textboxInlineSelectionStart = editor.selectionStart || 0;
      window.__textboxInlineSelectionEnd = editor.selectionEnd || 0;
      commitTextboxInlineEdit(String(lineId), editor.value || '');
    });
    editor.addEventListener('select', function() {
      window.__textboxInlineSelectionStart = editor.selectionStart || 0;
      window.__textboxInlineSelectionEnd = editor.selectionEnd || 0;
      updateTextboxInlineCaret(lineId);
    });
    editor.addEventListener('click', function() {
      window.__textboxInlineSelectionStart = editor.selectionStart || 0;
      window.__textboxInlineSelectionEnd = editor.selectionEnd || 0;
      updateTextboxInlineCaret(lineId);
    });
    editor.addEventListener('blur', function() {
      removeTextboxInlineEditor(true);
    });
    editor.addEventListener('keydown', function(event) {
      if (!event) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        removeTextboxInlineEditor(false);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        removeTextboxInlineEditor(true);
      }
    });
    return true;
  }

  function ensureTextboxOperatorModal() {
    let modal = document.getElementById('textboxOperatorModal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'textboxOperatorModal';
    modal.className = 'textbox-operator-modal';
    modal.innerHTML = `
      <div class="textbox-operator-card">
        <div class="textbox-operator-head">
          <div>
            <div class="textbox-operator-title" id="textboxOperatorTitle">Textbox Operators</div>
            <div class="textbox-operator-subtitle" id="textboxOperatorSubtitle"></div>
          </div>
          <div class="textbox-operator-actions">
            <button class="textbox-operator-rebuild" type="button" onclick="rebuildTextboxOperatorsFromModal()">Rebuild Textbox</button>
            <button class="textbox-operator-close" type="button" onclick="closeTextboxOperatorModal()">Close</button>
          </div>
        </div>
        <div class="textbox-operator-editor">
          <textarea id="textboxOperatorTextarea" class="textbox-operator-textarea" spellcheck="false"></textarea>
        </div>
        <div class="textbox-operator-meta" id="textboxOperatorMeta"></div>
        <div class="textbox-operator-spacing-row">
          <label class="textbox-operator-spacing-label" for="textboxOperatorSpaceWidth">Space Width</label>
          <input id="textboxOperatorSpaceWidth" class="textbox-operator-spacing-input" type="number" step="0.001" min="0">
        </div>
        <div class="textbox-operator-list" id="textboxOperatorList"></div>
      </div>
    `;
    modal.addEventListener('click', function(event) {
      if (event.target === modal) {
        window.closeTextboxOperatorModal();
      }
    });
    document.body.appendChild(modal);
    return modal;
  }

  window.closeTextboxOperatorModal = function() {
    const modal = document.getElementById('textboxOperatorModal');
    if (!modal) return;
    modal.classList.remove('open');
    window.__textboxOperatorModalOpen = false;
  };

  window.showTextboxOperatorsForLine = function(lineId) {
    const { line, host, lines } = findTextboxLineEntry(lineId);
    if (!host || !lineId || !line) return false;
    const modal = ensureTextboxOperatorModal();
    const title = document.getElementById('textboxOperatorTitle');
    const subtitle = document.getElementById('textboxOperatorSubtitle');
    const meta = document.getElementById('textboxOperatorMeta');
    const spaceWidthInput = document.getElementById('textboxOperatorSpaceWidth');
    const list = document.getElementById('textboxOperatorList');
    const textarea = document.getElementById('textboxOperatorTextarea');
    const operators = typeof host.__pdfGetTextOperators === 'function'
      ? host.__pdfGetTextOperators(lineId)
      : (Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : []);
    const lineIndex = Math.max(0, lines.findIndex((item) => item && String(item.id) === String(lineId)));
    window.__textboxSelectedLineId = lineId;
    window.__textboxOperatorModalLineId = lineId;
    applyTextboxOutlineState();
    if (title) {
      title.textContent = `Textbox ${lineIndex + 1} Operators`;
    }
    if (subtitle) {
      subtitle.textContent = line && typeof line.rebuiltText === 'string' && line.rebuiltText.trim()
        ? line.rebuiltText.trim()
        : line && typeof line.text === 'string' && line.text.trim()
        ? line.text.trim()
        : 'No textbox text available';
    }
    if (textarea) {
      const extractedText = line && Array.isArray(line.operatorGroups) && typeof window.__pdfExtractTextboxTextFromOperators === 'function'
        ? window.__pdfExtractTextboxTextFromOperators(line.operatorGroups)
        : '';
      const fallbackText = line && typeof line.text === 'string' ? line.text : '';
      const preferredSourceText = (typeof window.__pdfShouldPreferOperatorExtractedText === 'function'
        ? window.__pdfShouldPreferOperatorExtractedText(extractedText, fallbackText)
        : !!extractedText)
        ? extractedText
        : fallbackText;
      const normalizedSourceText = typeof window.__pdfNormalizeTextboxEditableText === 'function'
        ? window.__pdfNormalizeTextboxEditableText(preferredSourceText)
        : preferredSourceText;
      textarea.value = line && typeof line.rebuiltText === 'string'
        ? line.rebuiltText
        : normalizedSourceText;
    }
    if (meta) {
      const spacing = computeTextboxSpacingMetrics(line);
      meta.textContent = [
        `pdfCharSpacing: ${spacing.pdfCharSpacing}`,
        `pdfWordSpacing: ${spacing.pdfWordSpacing}`,
        `computedSpaceWidth: ${Number(spacing.computedSpaceWidth.toFixed(3))}`,
        `computedAvgAdvance: ${Number(spacing.computedAvgAdvance.toFixed(3))}`
      ].join(' | ');
    }
    if (spaceWidthInput) {
      const spacing = computeTextboxSpacingMetrics(line);
      const override = Number(line && line.__rebuiltSpaceWidthOverride);
      const value = Number.isFinite(override) && override > 0
        ? override
        : spacing.computedSpaceWidth;
      spaceWidthInput.value = value > 0 ? String(Number(value.toFixed(3))) : '';
    }
    if (list) {
      list.innerHTML = operators.length
        ? operators.map((block, index) => `
            <div class="textbox-operator-item">
              <div class="textbox-operator-item-head">Operator Block ${index + 1}</div>
              <pre class="textbox-operator-code">${escapeHtml(block)}</pre>
            </div>
          `).join('')
        : '<div class="textbox-item"><div class="textbox-copy"><div class="textbox-preview">No full text operators were captured for this textbox.</div></div></div>';
    }
    modal.classList.add('open');
    window.__textboxOperatorModalOpen = true;
    return true;
  };

  window.rebuildTextboxOperatorsFromModal = function() {
    const lineId = String(window.__textboxOperatorModalLineId || '');
    const { line, host } = findTextboxLineEntry(lineId);
    const textarea = document.getElementById('textboxOperatorTextarea');
    const spaceWidthInput = document.getElementById('textboxOperatorSpaceWidth');
    const list = document.getElementById('textboxOperatorList');
    if (!lineId || !host || !textarea || !list) return false;
    const editedText = typeof window.__pdfNormalizeTextboxEditableText === 'function'
      ? window.__pdfNormalizeTextboxEditableText(textarea.value || '')
      : (textarea.value || '');
    if (line) {
      const spaceWidthOverride = Number(spaceWidthInput && spaceWidthInput.value);
      if (Number.isFinite(spaceWidthOverride) && spaceWidthOverride > 0) {
        line.__rebuiltSpaceWidthOverride = spaceWidthOverride;
      } else {
        delete line.__rebuiltSpaceWidthOverride;
      }
    }
    const rebuilt = typeof host.__pdfRebuildTextboxOperators === 'function'
      ? host.__pdfRebuildTextboxOperators(lineId, editedText)
      : [];
    if (line) {
      line.rebuiltText = editedText;
      line.rebuiltOperatorGroups = Array.isArray(rebuilt) ? rebuilt.slice() : [];
      line.hidden = false;
    }
    list.innerHTML = rebuilt.length
      ? rebuilt.map((block, index) => `
          <div class="textbox-operator-item">
            <div class="textbox-operator-item-head">Rebuilt Block ${index + 1}</div>
            <pre class="textbox-operator-code">${escapeHtml(block)}</pre>
          </div>
        `).join('')
      : '<div class="textbox-item"><div class="textbox-copy"><div class="textbox-preview">No rebuilt operators were generated for this textbox.</div></div></div>';
    return true;
  };

  function findTextboxLayerAtClientPoint(clientX, clientY) {
    const { container } = getTextboxPanelState();
    if (!container) return null;
    const layers = Array.from(container.querySelectorAll('.custom-rebuilt-textbox-layer, .custom-textbox-layer'))
      .filter((layer) => layer && layer.dataset && layer.dataset.hidden !== 'true');
    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index];
      const rect = layer.getBoundingClientRect();
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return layer;
      }
    }
    return null;
  }

  function updateTextboxStatus(lineCount, hiddenCount) {
    const status = document.getElementById('textboxStatus');
    if (!status) return;
    if (!(lineCount > 0)) {
      status.textContent = 'No textboxes loaded';
      return;
    }
    status.textContent = hiddenCount > 0
      ? `${lineCount} boxes, ${hiddenCount} hidden`
      : `${lineCount} boxes`;
  }

  window.refreshTextboxPanel = function() {
    const list = document.getElementById('textboxList');
    const toggle = document.getElementById('textboxPanelToggle');
    const { lines } = getTextboxPanelState();
    const groups = getTextboxPanelGroups(lines);
    if (!list || !toggle) return;
    list.classList.toggle('open', !!window.__textboxPanelOpen);
    toggle.textContent = window.__textboxPanelOpen ? 'Hide Boxes' : 'Show Boxes';
    toggle.classList.toggle('active', !!window.__textboxPanelOpen);
    const hiddenCount = groups.filter((group) => group && group.hidden).length;
    updateTextboxStatus(groups.length, hiddenCount);
    if (!window.__textboxPanelOpen) {
      list.innerHTML = '';
      applyTextboxOutlineState();
      return;
    }
    if (!groups.length) {
      list.innerHTML = '<div class="textbox-item"><div class="textbox-copy"><div class="textbox-preview">No textboxes available on this page.</div></div></div>';
      applyTextboxOutlineState();
      return;
    }
    list.innerHTML = groups.map((group, index) => {
      const groupId = escapeHtml(group.id);
      const encodedIds = encodeTextboxGroupIds(group.ids);
      const encodedIdsJs = encodedIds.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const preview = escapeHtml(group.text || '');
      const isHidden = !!group.hidden;
      const actionLabel = isHidden ? 'Show' : 'Hide';
      return `
        <div class="textbox-item${isHidden ? ' is-hidden' : ''}" data-line-id="${groupId}">
          <div class="textbox-copy">
            <div class="textbox-label">Textbox ${index + 1}</div>
            <div class="textbox-preview" title="${preview}">${preview}</div>
          </div>
          <button class="textbox-action" type="button" onclick="toggleTextboxGroupVisibility('${encodedIdsJs}')">${actionLabel}</button>
        </div>
      `;
    }).join('');
    applyTextboxOutlineState();
  };

  window.toggleTextboxPanel = function(forceOpen) {
    if (typeof forceOpen === 'boolean') {
      window.__textboxPanelOpen = forceOpen;
    } else {
      window.__textboxPanelOpen = !window.__textboxPanelOpen;
    }
    if (!window.__textboxPanelOpen) {
      window.__textboxSelectedLineId = null;
    }
    window.refreshTextboxPanel();
  };

  window.toggleTextboxVisibility = async function(lineId) {
    const { line, host } = findTextboxLineEntry(lineId);
    if (!host || !lineId || !line) return false;
    window.__textboxSelectedLineId = lineId;
    if (line.__layerOnly) {
      const escapedLineId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(String(lineId))
        : String(lineId);
      let layers = Array.from(host.querySelectorAll(`.custom-rebuilt-textbox-layer[data-line-id="${escapedLineId}"], .custom-textbox-layer[data-line-id="${escapedLineId}"]`));
      if (!layers.length && line.__layerElement) {
        layers = [line.__layerElement];
      }
      const nextHidden = !line.hidden;
      layers.forEach((layer) => {
        layer.dataset.hidden = nextHidden ? 'true' : 'false';
        layer.style.visibility = nextHidden ? 'hidden' : 'visible';
      });
      window.refreshTextboxPanel();
      if (typeof window.__queueCurrentThumbnailSync === 'function') {
        window.__queueCurrentThumbnailSync();
      }
      return true;
    }
    const action = line.hidden ? host.__pdfShowTextLine : host.__pdfHideTextLine;
    if (typeof action !== 'function') return false;
    await action(lineId);
    window.refreshTextboxPanel();
    if (typeof window.__queueCurrentThumbnailSync === 'function') {
      window.__queueCurrentThumbnailSync();
    }
    return true;
  };

  window.toggleTextboxGroupVisibility = async function(encodedIds) {
    const ids = decodeTextboxGroupIds(encodedIds);
    if (!ids.length) return false;
    const entries = ids.map((id) => ({ id, ...findTextboxLineEntry(id) })).filter((entry) => entry.line && entry.host);
    if (!entries.length) return false;
    const nextHidden = !entries.every((entry) => !!entry.line.hidden);
    for (const entry of entries) {
      const { id, line, host } = entry;
      window.__textboxSelectedLineId = id;
      if (line.__layerOnly) {
        const escapedLineId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(String(id))
          : String(id);
        let layers = Array.from(host.querySelectorAll(`.custom-rebuilt-textbox-layer[data-line-id="${escapedLineId}"], .custom-textbox-layer[data-line-id="${escapedLineId}"]`));
        if (!layers.length && line.__layerElement) {
          layers = [line.__layerElement];
        }
        line.hidden = nextHidden;
        layers.forEach((layer) => {
          layer.dataset.hidden = nextHidden ? 'true' : 'false';
          layer.style.visibility = nextHidden ? 'hidden' : 'visible';
        });
        continue;
      }
      const action = nextHidden ? host.__pdfHideTextLine : host.__pdfShowTextLine;
      if (typeof action === 'function') {
        await action(id);
      }
    }
    window.refreshTextboxPanel();
    if (typeof window.__queueCurrentThumbnailSync === 'function') {
      window.__queueCurrentThumbnailSync();
    }
    return true;
  };

  document.addEventListener('click', function(event) {
    if (window.__useRichTextboxEditor) return;
    if (!event || window.__textboxOperatorModalOpen) return;
    const container = getTextboxManagerContainer();
    if (!container) return;
    const insideContainer = event.target === container || (event.target instanceof Node && container.contains(event.target));
    if (!insideContainer) return;
    const layer = findTextboxLayerAtClientPoint(event.clientX, event.clientY);
    const lineId = layer && layer.dataset ? String(layer.dataset.lineId || '') : '';
    if (!lineId) return;
    window.showTextboxOperatorsForLine(lineId);
  }, true);

  document.addEventListener('keydown', function(event) {
    if (event && event.key === 'Escape' && window.__textboxOperatorModalOpen) {
      window.closeTextboxOperatorModal();
    }
  });

  const originalFileInput = document.getElementById('file');
  if (originalFileInput) {
    originalFileInput.addEventListener('change', function() {
      if (this.files && this.files[0]) {
        window.__currentPdfFileName__ = this.files[0].name;
        updateFileNameDisplay(this.files[0].name);
      }
    });
  }

  window.addEventListener('drop', function(e) {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      const file = e.dataTransfer.files[0];
      window.__currentPdfFileName__ = file.name;
      setTimeout(() => {
        updateFileNameDisplay(file.name);
      }, 100);
    }
  }, true);

  setInterval(function() {
    if (typeof window.getPDFZoom === 'function') {
      updateZoomDisplay();
    }
  }, 200);

  document.addEventListener('DOMContentLoaded', function() {
    updateZoomDisplay();
  });

  window.__thumbRenderObserver = null;
  window.__thumbRenderQueue = new Set();

  function destroyThumbnailObserver() {
    if (window.__thumbRenderObserver) {
      window.__thumbRenderObserver.disconnect();
      window.__thumbRenderObserver = null;
    }
    if (window.__thumbRenderQueue instanceof Set) {
      window.__thumbRenderQueue.clear();
    }
  }

  function ensureThumbnailObserver(rootEl) {
    if (window.__thumbRenderObserver || typeof IntersectionObserver !== 'function') return window.__thumbRenderObserver;
    window.__thumbRenderObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const target = entry.target;
        const canvas = target && target.querySelector ? target.querySelector('canvas') : null;
        const pageNum = Number(target && target.dataset ? target.dataset.page : 0);
        if (!canvas || !(pageNum > 0) || canvas.dataset.rendered === '1' || window.__thumbRenderQueue.has(canvas)) {
          continue;
        }
        window.__thumbRenderQueue.add(canvas);
        renderThumbnailPreview(pageNum, canvas).finally(() => {
          canvas.dataset.rendered = '1';
          window.__thumbRenderQueue.delete(canvas);
        });
        window.__thumbRenderObserver.unobserve(target);
      }
    }, {
      root: rootEl || null,
      rootMargin: '200px 0px',
      threshold: 0.01
    });
    return window.__thumbRenderObserver;
  }

  window.generatePageThumbnails = async function(pageCount) {
    const thumbsContainer = document.getElementById('pageThumbs');
    if (!thumbsContainer) return;

    destroyThumbnailObserver();
    thumbsContainer.innerHTML = '';
    const autoRenderThumbnails = window.__pdfAutoRenderThumbnails === true;
    const observer = autoRenderThumbnails ? ensureThumbnailObserver(thumbsContainer) : null;

    for (let i = 1; i <= pageCount; i++) {
      const thumbRow = document.createElement('div');
      thumbRow.className = 'thumb-row';

      const pageNo = document.createElement('div');
      pageNo.className = 'page-no';
      pageNo.textContent = i;

      const thumb = document.createElement('div');
      thumb.className = `thumb ${i === 1 ? 'active' : ''}`;
      thumb.dataset.page = i;

      const canvas = document.createElement('canvas');
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.objectFit = 'contain';
      canvas.dataset.rendered = '0';
      thumb.appendChild(canvas);

      thumbRow.appendChild(pageNo);
      thumbRow.appendChild(thumb);
      thumbsContainer.appendChild(thumbRow);

      thumb.addEventListener('click', function() {
        const pageSelector = document.getElementById('pageSel');
        if (pageSelector) {
          pageSelector.value = i;
          pageSelector.dispatchEvent(new Event('change'));
        }
        document.querySelectorAll('.thumb').forEach(t => t.classList.remove('active'));
        this.classList.add('active');
      });

      if (autoRenderThumbnails && observer) {
        observer.observe(thumb);
      } else if (autoRenderThumbnails) {
        renderThumbnailPreview(i, canvas).then(() => {
          canvas.dataset.rendered = '1';
        });
      }
    }
  };

  async function renderThumbnailPreview(pageNum, canvas) {
    try {
      if (typeof window.__pdfRenderPageThumbnail !== 'function') {
        return;
      }
      await window.__pdfRenderPageThumbnail(pageNum, canvas);
    } catch (err) {
      console.warn(`Failed to render thumbnail for page ${pageNum}:`, err);
    }
  }

  function findCurrentPreviewCanvas() {
    const outputContainer = document.getElementById('outputContainer');
    if (!outputContainer) return null;
    const tagged = outputContainer.querySelector('canvas.pdf-main-canvas');
    if (tagged) return tagged;
    const canvases = Array.from(outputContainer.querySelectorAll('canvas'));
    if (!canvases.length) return null;
    return canvases
      .filter((node) =>
        !node.classList.contains('custom-text-render-layer') &&
        !node.classList.contains('custom-textbox-layer') &&
        !node.classList.contains('segment-overlay-canvas'))
      .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
  }

  function getCurrentPreviewVisualLayers() {
    const outputContainer = document.getElementById('outputContainer');
    if (!outputContainer) return [];
    const baseCanvas = findCurrentPreviewCanvas();
    if (!baseCanvas || !baseCanvas.width || !baseCanvas.height) return [];
    const layers = [{
      kind: 'canvas',
      node: baseCanvas,
      left: 0,
      top: 0,
      width: baseCanvas.width,
      height: baseCanvas.height
    }];
    const hostRect = outputContainer.getBoundingClientRect();
    const scaleX = hostRect.width > 0 ? (baseCanvas.width / hostRect.width) : 1;
    const scaleY = hostRect.height > 0 ? (baseCanvas.height / hostRect.height) : 1;
    const overlays = Array.from(outputContainer.querySelectorAll('canvas.custom-text-render-layer, .custom-textbox-layer'));
    overlays.forEach((node) => {
      if (!(node instanceof HTMLCanvasElement)) return;
      if (!node.width || !node.height) return;
      const rect = node.getBoundingClientRect();
      const left = (rect.left - hostRect.left) * scaleX;
      const top = (rect.top - hostRect.top) * scaleY;
      const width = rect.width * scaleX;
      const height = rect.height * scaleY;
      if (!(width > 0) || !(height > 0)) return;
      layers.push({
        kind: 'canvas',
        node,
        left,
        top,
        width,
        height
      });
    });
    return layers;
  }

  function syncCurrentPageThumbnailFromCanvas() {
    const pageSelector = document.getElementById('pageSel');
    if (!pageSelector) return;
    const pageNum = Math.max(1, parseInt(pageSelector.value, 10) || 1);
    const thumb = document.querySelector(`.thumb[data-page="${pageNum}"]`);
    const thumbCanvas = thumb && thumb.querySelector ? thumb.querySelector('canvas') : null;
    const layers = getCurrentPreviewVisualLayers();
    const sourceCanvas = layers.length ? layers[0].node : null;
    if (!thumbCanvas || !sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return;
    const ctx = thumbCanvas.getContext('2d');
    if (!ctx) return;
    const maxWidth = 140;
    const maxHeight = 180;
    const scale = Math.min(maxWidth / Math.max(1, sourceCanvas.width), maxHeight / Math.max(1, sourceCanvas.height));
    thumbCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
    thumbCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
    ctx.clearRect(0, 0, thumbCanvas.width, thumbCanvas.height);
    layers.forEach((layer) => {
      if (!layer || layer.kind !== 'canvas' || !layer.node) return;
      ctx.drawImage(
        layer.node,
        0,
        0,
        layer.node.width,
        layer.node.height,
        layer.left * scale,
        layer.top * scale,
        layer.width * scale,
        layer.height * scale
      );
    });
    thumbCanvas.dataset.rendered = '1';
  }

  let thumbnailSyncRaf = 0;
  function queueCurrentThumbnailSync() {
    if (thumbnailSyncRaf) return;
    thumbnailSyncRaf = requestAnimationFrame(() => {
      thumbnailSyncRaf = 0;
      syncCurrentPageThumbnailFromCanvas();
    });
  }
  window.__queueCurrentThumbnailSync = queueCurrentThumbnailSync;

  document.addEventListener('DOMContentLoaded', function() {
    const pageSelector = document.getElementById('pageSel');
    if (pageSelector) {
      pageSelector.addEventListener('change', function() {
        const pageNum = parseInt(this.value) || 1;
        document.querySelectorAll('.thumb').forEach((thumb, idx) => {
          thumb.classList.toggle('active', idx === pageNum - 1);
        });
        queueCurrentThumbnailSync();
      });

      pageSelector.addEventListener('keypress', function(e) {
        if (e.key === 'Enter') {
          this.dispatchEvent(new Event('change'));
        }
      });
    }
  });

  window.addEventListener('pdfLoaded', function(event) {
    if (event.detail && event.detail.pageCount) {
      const pageCount = event.detail.pageCount;
      generatePageThumbnails(pageCount);
      setupPageInput(pageCount);
    }
  });

  window.setupPageInput = function(pageCount) {
    const pageInput = document.getElementById('pageSel');
    if (pageInput) {
      pageInput.max = pageCount;
      pageInput.value = 1;
      pageInput.disabled = false;
    }
  };

  const observer = new MutationObserver(function(mutations) {
    mutations.forEach(function(mutation) {
      if (mutation.target.id === 'pageSel' && mutation.type === 'attributes' && mutation.attributeName === 'max') {
        const pageSelector = document.getElementById('pageSel');
        if (pageSelector && pageSelector.max > 0) {
          const pageCount = parseInt(pageSelector.max);
          generatePageThumbnails(pageCount);
          if (window.__currentPdfFileName__) {
            updateFileNameDisplay(window.__currentPdfFileName__);
          }
        }
      }
    });
  });

  const pageSel = document.getElementById('pageSel');
  if (pageSel) {
    observer.observe(pageSel, { attributes: true });
  }

  document.addEventListener('DOMContentLoaded', function() {
    const pageCount = (typeof window.__pdfGetPageCount === 'function')
      ? Number(window.__pdfGetPageCount()) || 0
      : 0;
    if (pageCount > 0) {
      generatePageThumbnails(pageCount);
      setupPageInput(pageCount);
    }
  });

  const outputObserver = new MutationObserver(function(mutations) {
    if (applyingTextboxOutlines) return;
    const hasOnlyDebugOutlineMutations = mutations.every((mutation) => {
      const nodes = Array.from(mutation.addedNodes || []).concat(Array.from(mutation.removedNodes || []));
      return nodes.length > 0 && nodes.every((node) => node instanceof Element && node.classList.contains('debug-textbox-group-outline'));
    });
    if (hasOnlyDebugOutlineMutations) return;
    if (window.__currentPdfFileName__ && mutations.length > 0) {
      updateFileNameDisplay(window.__currentPdfFileName__);
    }
    if (mutations.length > 0) {
      window.refreshTextboxPanel();
      queueCurrentThumbnailSync();
    }
  });

  const outputContainer = document.getElementById('outputContainer');
  if (outputContainer) {
    outputObserver.observe(outputContainer, { childList: true, subtree: true });
  }

  document.addEventListener('DOMContentLoaded', function() {
    window.refreshTextboxPanel();
  });
})();
