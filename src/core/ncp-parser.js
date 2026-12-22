import {
  createContour,
  createProject,
  detectCircle,
  contourSignedArea,
  contourBBox,
  contourToPolyline,
  pointInPolygon,
  segmentLength,
  pointAtSegment,
  tangentAtSegment,
  dist,
  round2,
  nextId
} from './model.js';

/**
 * Strips comments and line numbers from an Eckert DIN line.
 */
function cleanLine(raw) {
  let s = raw.trim();
  if (!s) return '';
  // Remove (...) and ;... comments
  s = s.replace(/\([^)]*\)/g, ' ').replace(/;.*$/, ' ').trim();
  // Strip leading N-number (e.g. N10, N200)
  s = s.replace(/^N\d+\s*/i, '').trim();
  return s;
}

/**
 * Parses numeric words (X, Y, I, J) from a G-code line.
 */
function parseWords(line) {
  const words = {};
  const re = /([XYIJ])\s*([-+]?(?:\d+\.?\d*|\.\d+))/gi;
  let m;
  while ((m = re.exec(line)) !== null) {
    words[m[1].toUpperCase()] = parseFloat(m[2]);
  }
  return words;
}

/**
 * Returns an interior test point for a closed contour (works for concave/C-shaped contours too).
 */
function getInteriorTestPoint(segments, poly, area) {
  const bbox = contourBBox(segments);
  if (poly.length >= 3 && pointInPolygon(bbox.cx, bbox.cy, poly)) {
    return { x: bbox.cx, y: bbox.cy };
  }
  // Sample midpoint of longest segment nudged slightly inward using area sign
  const ccwSign = area >= 0 ? 1 : -1;
  let bestSeg = segments[0];
  let bestLen = -1;
  for (const s of segments) {
    const len = segmentLength(s);
    if (len > bestLen) {
      bestLen = len;
      bestSeg = s;
    }
  }
  if (bestSeg) {
    const mid = pointAtSegment(bestSeg, 0.5);
    const tang = tangentAtSegment(bestSeg, 0.5);
    // Inward normal: left of tangent for CCW, right for CW
    const nx = -tang.y * ccwSign;
    const ny = tang.x * ccwSign;
    const eps = Math.min(0.5, Math.max(0.05, bestLen * 0.05));
    const probe = { x: mid.x + nx * eps, y: mid.y + ny * eps };
    if (poly.length >= 3 && pointInPolygon(probe.x, probe.y, poly)) {
      return probe;
    }
  }
  return poly[0] || { x: bbox.cx, y: bbox.cy };
}

/**
 * Checks if segments[i..j] forms a valid closed sub-loop.
 */
function isClosedSubLoop(segs, i, j) {
  const first = segs[i];
  const last = segs[j];
  if (i === j) {
    return first.type === 'arc' && (first.fullCircle || (dist(first.x1, first.y1, first.x2, first.y2) < 0.08 && first.r > 1e-3));
  }
  if (dist(first.x1, first.y1, last.x2, last.y2) >= 0.08) return false;
  const count = j - i + 1;
  let totalLen = 0;
  let hasArc = false;
  for (let k = i; k <= j; k++) {
    totalLen += segmentLength(segs[k]);
    if (segs[k].type === 'arc') hasArc = true;
  }
  if (totalLen <= 0.2) return false;
  if (count >= 3 || hasArc) return true;
  // 2-line loop only if non-degenerate
  return Math.abs(contourSignedArea(segs.slice(i, j + 1))) > 0.05;
}

/**
 * Finds the largest closed sub-loop [i, j] within segs[lo..hi].
 */
function findLargestClosedSubLoop(segs, lo, hi) {
  let best = null;
  for (let i = lo; i <= hi; i++) {
    for (let j = hi; j >= i; j--) {
      const count = j - i + 1;
      if (best && count < best.count) break;
      if (!isClosedSubLoop(segs, i, j)) continue;

      // Guard against exact retracing lead-in + lead-out wrapping an inner closed loop
      if (
        count >= 3 &&
        segs[i].type === 'line' &&
        segs[j].type === 'line' &&
        isClosedSubLoop(segs, i + 1, j - 1)
      ) {
        const lenA = segmentLength(segs[i]);
        const lenB = segmentLength(segs[j]);
        if (Math.abs(lenA - lenB) < 0.08 && dist(segs[i].x2, segs[i].y2, segs[j].x1, segs[j].y1) < 0.08) {
          continue;
        }
      }

      let len = 0;
      for (let k = i; k <= j; k++) len += segmentLength(segs[k]);
      if (!best || count > best.count || (count === best.count && len > best.len)) {
        best = { i, j, count, len };
      }
      break; // largest j for this i found
    }
  }
  return best;
}

/**
 * Recursively extracts all disjoint sequential closed sub-loops from a cut block.
 */
function extractClosedSubLoops(segs, lo = 0, hi = segs.length - 1, out = []) {
  if (lo > hi) return out;
  const found = findLargestClosedSubLoop(segs, lo, hi);
  if (!found) return out;
  extractClosedSubLoops(segs, lo, found.i - 1, out);
  out.push({ i: found.i, j: found.j });
  extractClosedSubLoops(segs, found.j + 1, hi, out);
  return out;
}

function inferLeadInConfig(rawLeadIn, isHole) {
  if (!rawLeadIn || rawLeadIn.length === 0) {
    return { type: 'none', length: isHole ? 5 : 8, angle: 90, arcRadius: 4, overcut: 0 };
  }
  let totalLen = 0;
  for (const s of rawLeadIn) totalLen += segmentLength(s);
  const last = rawLeadIn[rawLeadIn.length - 1];
  if (rawLeadIn.length === 1 && last.type === 'line') {
    return { type: 'linear', length: round2(totalLen) || 5, angle: 90, arcRadius: 4, overcut: 0 };
  }
  if (rawLeadIn.length === 1 && last.type === 'arc') {
    return { type: 'arc', length: round2(totalLen) || 5, angle: 90, arcRadius: round2(last.r) || 4, overcut: 0 };
  }
  if (rawLeadIn.length >= 2 && last.type === 'arc') {
    return {
      type: 'linear-arc',
      length: round2(segmentLength(rawLeadIn[0])) || 4,
      angle: 90,
      arcRadius: round2(last.r) || 4,
      overcut: 0
    };
  }
  return { type: 'linear', length: round2(totalLen) || 5, angle: 90, arcRadius: 4, overcut: 0 };
}

function inferLeadOutConfig(rawLeadOut) {
  if (!rawLeadOut || rawLeadOut.length === 0) {
    return { type: 'none', length: 3, angle: 90, arcRadius: 3 };
  }
  const last = rawLeadOut[rawLeadOut.length - 1];
  const len = rawLeadOut.reduce((acc, s) => acc + segmentLength(s), 0);
  if (last.type === 'arc') {
    return { type: 'arc', length: round2(len) || 3, angle: 90, arcRadius: round2(last.r) || 3 };
  }
  return { type: 'linear', length: round2(len) || 3, angle: 90, arcRadius: 3 };
}

/**
 * Parses an Eckert DIN .NCP program into a canonical Project.
 * @param {string} content
 * @param {string} [filename='program.ncp']
 */
export function parseNCP(content, filename = 'program.ncp') {
  const lines = String(content || '').split(/\r?\n/);

  let x = 0;
  let y = 0;
  let kerf = 'G41';
  let feedOverride = 100;
  let modalG = 0; // 0, 1, 2, 3
  let techOn = false;
  let activeBlock = null;
  const cutBlocks = [];

  const closeBlock = () => {
    if (activeBlock && activeBlock.segments.length > 0) {
      cutBlocks.push(activeBlock);
    }
    activeBlock = null;
    techOn = false;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const cleaned = cleanLine(lines[lineIdx]);
    if (!cleaned) continue;
    const upper = cleaned.toUpperCase();

    if (upper === 'PROGRAM' || upper === 'INIT' || upper === 'USE_PRESELECTED' || upper === 'DONE' || upper === 'ENDPROGRAM') {
      if (upper === 'DONE' || upper === 'ENDPROGRAM') {
        closeBlock();
      }
      continue;
    }

    const feedMatch = upper.match(/FEEDOVR\s*=\s*([-+]?\d*\.?\d+)/);
    if (feedMatch) {
      feedOverride = parseFloat(feedMatch[1]);
      if (activeBlock) activeBlock.feedOverride = feedOverride;
    }

    if (/\bG41\b/.test(upper)) kerf = 'G41';
    else if (/\bG42\b/.test(upper)) kerf = 'G42';
    else if (/\bG40\b/.test(upper) && !/\bTECHNOLOGY_OFF\b/.test(upper) && !/\bM0?5\b/.test(upper)) {
      kerf = 'G40';
    }

    if (/\bTECHNOLOGY_ON\b/.test(upper) || /\bM0?3\b/.test(upper)) {
      if (techOn) closeBlock();
      techOn = true;
      activeBlock = {
        kerf,
        feedOverride,
        segments: []
      };
      continue;
    }

    if (/\bTECHNOLOGY_OFF\b/.test(upper) || /\bM0?5\b/.test(upper)) {
      closeBlock();
      continue;
    }

    const gMatch = upper.match(/\bG0*([0-3])\b/);
    if (gMatch) {
      modalG = parseInt(gMatch[1], 10);
    }

    const words = parseWords(upper);
    const hasCoords = words.X !== undefined || words.Y !== undefined || words.I !== undefined || words.J !== undefined;
    if (!hasCoords) continue;

    const nx = words.X !== undefined ? words.X : x;
    const ny = words.Y !== undefined ? words.Y : y;

    if (modalG === 0) {
      // Rapid positioning move; if somehow inside techOn, close prior block
      if (techOn && activeBlock && activeBlock.segments.length > 0) {
        closeBlock();
      }
      x = nx;
      y = ny;
      if (activeBlock) {
        activeBlock.kerf = kerf;
      }
      continue;
    }

    if (!techOn) {
      // Tolerate missing TECHNOLOGY_ON if cutting moves appear directly
      techOn = true;
      activeBlock = {
        kerf,
        feedOverride,
        segments: []
      };
    }

    if (modalG === 1) {
      if (dist(x, y, nx, ny) > 1e-6) {
        activeBlock.segments.push({
          type: 'line',
          x1: x,
          y1: y,
          x2: nx,
          y2: ny
        });
      }
      x = nx;
      y = ny;
    } else if (modalG === 2 || modalG === 3) {
      const iVal = words.I !== undefined ? words.I : 0;
      const jVal = words.J !== undefined ? words.J : 0;
      const cx = x + iVal;
      const cy = y + jVal;
      const r = Math.hypot(iVal, jVal);
      const ccw = modalG === 3;
      const fullCircle = Math.hypot(nx - x, ny - y) < 1e-3 && r > 1e-3;
      if (r > 1e-6) {
        activeBlock.segments.push({
          type: 'arc',
          x1: x,
          y1: y,
          x2: nx,
          y2: ny,
          cx,
          cy,
          r,
          ccw,
          fullCircle
        });
      } else if (dist(x, y, nx, ny) > 1e-6) {
        activeBlock.segments.push({ type: 'line', x1: x, y1: y, x2: nx, y2: ny });
      }
      x = nx;
      y = ny;
    }
  }

  closeBlock();

  // Extract contours from each cut block
  const contours = [];
  const chains = [];

  for (const block of cutBlocks) {
    const rawSegs = block.segments;
    const loops = extractClosedSubLoops(rawSegs);

    if (loops.length === 0) {
      contours.push(
        createContour({
          isClosed: false,
          isHole: false,
          kerf: block.kerf,
          feedOverride: block.feedOverride,
          cutOrder: contours.length,
          segments: rawSegs,
          rawLeadInSegments: null,
          rawLeadOutSegments: null,
          leadIn: { type: 'none' },
          leadOut: { type: 'none' }
        })
      );
      continue;
    }

    const chainIds = [];
    for (let li = 0; li < loops.length; li++) {
      const { i, j } = loops[li];
      const loopSegs = rawSegs.slice(i, j + 1);
      const rawLeadIn = li === 0 && i > 0 ? rawSegs.slice(0, i) : null;
      const rawLeadOut = li === loops.length - 1 && j < rawSegs.length - 1 ? rawSegs.slice(j + 1) : null;

      const cnt = createContour({
        isClosed: true,
        isHole: false,
        kerf: block.kerf,
        feedOverride: block.feedOverride,
        cutOrder: contours.length,
        segments: loopSegs,
        rawLeadInSegments: rawLeadIn,
        rawLeadOutSegments: rawLeadOut,
        leadIn: inferLeadInConfig(rawLeadIn, false),
        leadOut: inferLeadOutConfig(rawLeadOut)
      });
      contours.push(cnt);
      chainIds.push(cnt.id);
    }

    if (chainIds.length > 1) {
      chains.push({
        id: nextId('chn'),
        contourIds: chainIds
      });
    }
  }

  // Compute polygon containment depth and group holes with enclosing outer contours
  const closedMeta = contours.map((c) => {
    if (!c.isClosed || c.segments.length === 0) {
      return { contour: c, closed: false, area: 0, absArea: 0, bbox: null, poly: null, testPt: null };
    }
    const poly = contourToPolyline(c.segments, 0.2);
    const area = contourSignedArea(c.segments);
    const bbox = contourBBox(c.segments);
    const testPt = getInteriorTestPoint(c.segments, poly, area);
    return { contour: c, closed: true, area, absArea: Math.abs(area), bbox, poly, testPt };
  });

  const closedList = closedMeta.filter((m) => m.closed);

  for (const m of closedList) {
    const containers = [];
    for (const other of closedList) {
      if (other === m) continue;
      if (other.absArea <= m.absArea + 1e-3) continue;
      if (
        m.testPt.x < other.bbox.minX - 0.1 ||
        m.testPt.x > other.bbox.maxX + 0.1 ||
        m.testPt.y < other.bbox.minY - 0.1 ||
        m.testPt.y > other.bbox.maxY + 0.1
      ) {
        continue;
      }
      if (pointInPolygon(m.testPt.x, m.testPt.y, other.poly)) {
        containers.push(other);
      }
    }

    const depth = containers.length;
    let isHole = depth % 2 === 1;

    // Fallback: single small CCW circle with G41 -> hole
    if (
      depth === 0 &&
      closedList.length === 1 &&
      m.contour.circleInfo &&
      m.area > 0 &&
      m.contour.kerf === 'G41' &&
      m.contour.circleInfo.diameter <= 200
    ) {
      isHole = true;
    }

    m.contour.isHole = isHole;
    m.contour.name = isHole
      ? (m.contour.circleInfo ? `Otwór Ø${m.contour.circleInfo.diameter}` : 'Otwór')
      : 'Kontur zewnętrzny';

    if (m.contour.rawLeadInSegments === null) {
      m.contour.leadIn = inferLeadInConfig(null, isHole);
    }

    m.containers = containers;
  }

  // Assign shared partId to enclosed holes and their immediate enclosing outer contour
  for (const m of closedList) {
    if (!m.contour.isHole || !m.containers || m.containers.length === 0) continue;
    // Smallest containing outer contour (even depth)
    let bestOuter = null;
    for (const c of m.containers) {
      if (!c.contour.isHole) {
        if (!bestOuter || c.absArea < bestOuter.absArea) {
          bestOuter = c;
        }
      }
    }
    if (bestOuter) {
      m.contour.partId = bestOuter.contour.partId;
    }
  }

  const baseName = String(filename || 'program.ncp').split(/[\\/]/).pop();
  return createProject({
    name: baseName,
    contours,
    chains
  });
}
