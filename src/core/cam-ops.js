import {
  nextId,
  dist,
  clamp,
  round2,
  arcSweep,
  segmentLength,
  pointAtSegment,
  tangentAtSegment,
  splitSegmentAt,
  contourSignedArea,
  contourBBox,
  contourToPolyline,
  pointInPolygon,
  detectCircle,
  reverseSegments,
  closestPointOnSegment,
  contourPerimeter,
  createDefaultLeadIn,
  createDefaultLeadOut,
  getSheetMargins
} from './model.js';

function cloneSeg(s) {
  return { ...s };
}

function getWasteNormal(contour, orderedSegments, tang) {
  const area = contour.isClosed ? contourSignedArea(orderedSegments) : 0;
  const left = { x: -tang.y, y: tang.x };
  const right = { x: tang.y, y: -tang.x };

  if (Math.abs(area) > 1e-4) {
    const isCCW = area > 0;
    if (contour.isHole) {
      // Waste is INSIDE the loop
      return isCCW ? left : right;
    }
    // Waste is OUTSIDE the loop
    return isCCW ? right : left;
  }

  // Open contour fallback based on G41/G42 and inner/outer side
  const base = contour.kerf === 'G42' ? right : left;
  return contour.isHole ? { x: -base.x, y: -base.y } : base;
}

export function setContourSide(contour, isHole) {
  if (!contour) return null;
  contour.isHole = Boolean(isHole);
  if (contour.isClosed && Array.isArray(contour.segments) && contour.segments.length > 0) {
    const area = contourSignedArea(contour.segments);
    if ((contour.isHole && area < 0) || (!contour.isHole && area > 0)) {
      const n = contour.segments.length;
      const oldIdx = clamp(Math.floor(contour.pierceSegIndex || 0), 0, n - 1);
      const oldT = clamp(contour.pierceT || 0, 0, 1);
      contour.segments = reverseSegments(contour.segments);
      contour.pierceSegIndex = n - 1 - oldIdx;
      contour.pierceT = 1 - oldT;
    }
  }
  contour.rawLeadInSegments = null;
  contour.rawLeadOutSegments = null;
  if (!contour.circleInfo && (contour.name === 'Otwór' || contour.name === 'Kontur zewnętrzny' || !contour.name)) {
    contour.name = contour.isHole ? 'Otwór' : 'Kontur zewnętrzny';
  }
  return contour;
}

function clampHolePoint(circleInfo, entryPt, candidatePtFn, initialParam) {
  if (!circleInfo || circleInfo.r <= 0.1) return initialParam;
  const { cx, cy, r } = circleInfo;
  const vx = entryPt.x - cx;
  const vy = entryPt.y - cy;

  const isValid = (pt) => {
    const d = dist(pt.x, pt.y, cx, cy);
    if (d > r * 0.92) return false;
    // Must not cross past the circle center opposite to entryPt
    const dot = (pt.x - cx) * vx + (pt.y - cy) * vy;
    return dot >= -0.05 * r * r;
  };

  if (isValid(candidatePtFn(initialParam))) return initialParam;

  let lo = Math.min(initialParam, Math.max(0.2, r * 0.1));
  let hi = initialParam;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5;
    if (isValid(candidatePtFn(mid))) lo = mid;
    else hi = mid;
  }
  return Math.max(0.2, lo);
}

function translateSeg(s, dx, dy) {
  if (s.type === 'line') {
    return { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
  }
  return {
    ...s,
    x1: s.x1 + dx,
    y1: s.y1 + dy,
    x2: s.x2 + dx,
    y2: s.y2 + dy,
    cx: s.cx + dx,
    cy: s.cy + dy
  };
}

function rotatePoint(x, y, cx, cy, cosA, sinA) {
  const dx = x - cx;
  const dy = y - cy;
  return {
    x: cx + dx * cosA - dy * sinA,
    y: cy + dx * sinA + dy * cosA
  };
}

function rotateSeg(s, cx, cy, cosA, sinA) {
  const p1 = rotatePoint(s.x1, s.y1, cx, cy, cosA, sinA);
  const p2 = rotatePoint(s.x2, s.y2, cx, cy, cosA, sinA);
  if (s.type === 'line') {
    return { ...s, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }
  const pc = rotatePoint(s.cx, s.cy, cx, cy, cosA, sinA);
  return { ...s, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, cx: pc.x, cy: pc.y };
}

function mirrorPoint(x, y, cx, cy, axis) {
  return axis === 'y'
    ? { x, y: 2 * cy - y }
    : { x: 2 * cx - x, y };
}

function mirrorSeg(s, cx, cy, axis) {
  const p1 = mirrorPoint(s.x1, s.y1, cx, cy, axis);
  const p2 = mirrorPoint(s.x2, s.y2, cx, cy, axis);
  if (s.type === 'line') {
    return { ...s, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }
  const pc = mirrorPoint(s.cx, s.cy, cx, cy, axis);
  return {
    ...s,
    x1: p1.x,
    y1: p1.y,
    x2: p2.x,
    y2: p2.y,
    cx: pc.x,
    cy: pc.y,
    ccw: !s.ccw
  };
}

function updateBridgesAfterGeometryChange(contour) {
  if (!Array.isArray(contour.bridges)) return;
  for (const b of contour.bridges) {
    const seg = contour.segments[b.segIndex];
    if (seg) {
      const pt = pointAtSegment(seg, b.t);
      b.x = pt.x;
      b.y = pt.y;
    }
  }
}

/**
 * Returns contour segments ordered/split to start at pierceSegIndex & pierceT.
 */
export function getOrderedContourSegments(contour) {
  if (!contour || !Array.isArray(contour.segments) || contour.segments.length === 0) {
    return [];
  }
  const segs = contour.segments;
  if (!contour.isClosed) {
    return segs.map(cloneSeg);
  }

  const n = segs.length;
  const idx = clamp(Math.floor(contour.pierceSegIndex || 0), 0, n - 1);
  const t = clamp(contour.pierceT || 0, 0, 1);

  if (t <= 1e-6) {
    return [...segs.slice(idx), ...segs.slice(0, idx)].map(cloneSeg);
  }
  if (t >= 1 - 1e-6) {
    const startIdx = (idx + 1) % n;
    return [...segs.slice(startIdx), ...segs.slice(0, startIdx)].map(cloneSeg);
  }

  const [firstHalf, secondHalf] = splitSegmentAt(segs[idx], t);
  const out = [];
  if (secondHalf) out.push(secondHalf);
  for (let k = idx + 1; k < n; k++) out.push(cloneSeg(segs[k]));
  for (let k = 0; k < idx; k++) out.push(cloneSeg(segs[k]));
  if (firstHalf) out.push(firstHalf);
  return out;
}

/**
 * Builds lead-in segments for a contour (uses rawLeadInSegments if present, else synthesizes from leadIn config).
 */
function getCornerLeadInfo(contour, ordered) {
  if (!contour?.isClosed || ordered.length < 2) return null;
  const prevSeg = ordered[ordered.length - 1];
  const nextSeg = ordered[0];
  const Tprev = tangentAtSegment(prevSeg, 1);
  const Tnext = tangentAtSegment(nextSeg, 0);
  const dot = Tprev.x * Tnext.x + Tprev.y * Tnext.y;
  if (dot >= 0.996) return null;

  const Nprev = getWasteNormal(contour, ordered, Tprev);
  const Nnext = getWasteNormal(contour, ordered, Tnext);
  // Convex corner: extending nextSeg backward (-Tnext) goes into waste side of prevSeg
  const isConvex = (-Tnext.x * Nprev.x - Tnext.y * Nprev.y) > 0.05;
  const bx = Nprev.x + Nnext.x;
  const by = Nprev.y + Nnext.y;
  const blen = Math.hypot(bx, by);
  const Nbisect = blen > 1e-4 ? { x: bx / blen, y: by / blen } : Nnext;
  return { Tprev, Tnext, Nprev, Nnext, Nbisect, isConvex };
}

export function buildLeadInSegments(contour) {
  if (!contour) return [];
  if (Array.isArray(contour.rawLeadInSegments) && contour.rawLeadInSegments.length > 0) {
    return contour.rawLeadInSegments.map(cloneSeg);
  }
  const cfg = contour.leadIn;
  if (!cfg || cfg.type === 'none') return [];

  const ordered = getOrderedContourSegments(contour);
  if (ordered.length === 0) return [];

  const first = ordered[0];
  const P = { x: first.x1, y: first.y1 };
  const T = tangentAtSegment(first, 0);
  const N = getWasteNormal(contour, ordered, T);
  const corner = getCornerLeadInfo(contour, ordered);
  const holeCircle = contour.isHole ? contour.circleInfo : null;

  if (cfg.type === 'linear' || cfg.type === 'edge') {
    const angleDeg = cfg.type === 'edge' && cfg.angle === undefined ? 90 : (cfg.angle ?? 90);
    let dir;
    if (corner && !holeCircle) {
      if (corner.isConvex) {
        // Convex corner: tangential extension along -T at 90°, tilting toward N if angle != 90°
        const delta = ((clamp(angleDeg, 0, 180) - 90) * Math.PI) / 180;
        dir = {
          x: -T.x * Math.cos(delta) + N.x * Math.sin(delta),
          y: -T.y * Math.cos(delta) + N.y * Math.sin(delta)
        };
      } else {
        // Concave corner: bisect inward/waste corner so lead-in doesn't cross part
        dir = corner.Nbisect;
      }
    } else {
      const rad = (clamp(angleDeg, 0, 180) * Math.PI) / 180;
      dir = {
        x: N.x * Math.sin(rad) - T.x * Math.cos(rad),
        y: N.y * Math.sin(rad) - T.y * Math.cos(rad)
      };
    }
    let len = Math.max(0.2, cfg.length || 5);
    if (holeCircle) {
      len = clampHolePoint(
        holeCircle,
        P,
        (l) => ({ x: P.x + dir.x * l, y: P.y + dir.y * l }),
        Math.min(len, holeCircle.r * 0.85)
      );
    }
    const pierce = { x: P.x + dir.x * len, y: P.y + dir.y * len };
    return [{ type: 'line', x1: pierce.x, y1: pierce.y, x2: P.x, y2: P.y }];
  }

  if (cfg.type === 'arc' || cfg.type === 'linear-arc') {
    let rLead = Math.max(0.5, cfg.arcRadius || 5);
    const totalLen = Math.max(0.5, cfg.length ?? rLead);
    const concaveCorner = Boolean(corner && !corner.isConvex && !holeCircle);
    const maxAlpha = concaveCorner ? Math.PI * 0.25 : Math.PI * 0.5;
    const alpha = clamp(totalLen / rLead, 0.15, maxAlpha);

    if (holeCircle) {
      const maxR = alpha > Math.PI * 0.6 ? holeCircle.r * 0.65 : holeCircle.r * 0.9;
      rLead = Math.min(rLead, Math.max(0.4, maxR));
    }

    // At a concave waste corner (e.g. inside a hole), curve in along Nbisect so arc stays strictly inside waste
    const arcT = concaveCorner ? { x: -corner.Nbisect.x, y: -corner.Nbisect.y } : T;
    const arcN = concaveCorner ? { x: -arcT.y, y: arcT.x } : N;

    const makeArc = (rad) => {
      const C = { x: P.x + arcN.x * rad, y: P.y + arcN.y * rad };
      const vx = P.x - C.x;
      const vy = P.y - C.y;
      // CCW tangent at P around C is (-vy, vx)
      const ccw = (-vy * arcT.x + vx * arcT.y) > 0;
      const aEnd = Math.atan2(vy, vx);
      const aStart = aEnd - (ccw ? alpha : -alpha);
      const S = { x: C.x + rad * Math.cos(aStart), y: C.y + rad * Math.sin(aStart) };
      return {
        type: 'arc',
        x1: S.x,
        y1: S.y,
        x2: P.x,
        y2: P.y,
        cx: C.x,
        cy: C.y,
        r: rad,
        ccw,
        fullCircle: false
      };
    };

    if (holeCircle) {
      rLead = clampHolePoint(holeCircle, P, (r) => {
        const a = makeArc(r);
        return { x: a.x1, y: a.y1 };
      }, rLead);
    }

    const arcSeg = makeArc(rLead);
    const arcLen = alpha * rLead;
    const extraLineLen = cfg.type === 'linear-arc'
      ? Math.max(0.2, cfg.length || 4)
      : Math.max(0, totalLen - arcLen);

    if (extraLineLen <= 0.2) {
      return [arcSeg];
    }

    // Tangential straight segment into arc start A
    const A = { x: arcSeg.x1, y: arcSeg.y1 };
    const Ta = tangentAtSegment(arcSeg, 0);
    let len = extraLineLen;
    if (holeCircle) {
      len = clampHolePoint(
        holeCircle,
        P,
        (l) => ({ x: A.x - Ta.x * l, y: A.y - Ta.y * l }),
        Math.min(len, holeCircle.r * 0.7)
      );
    }
    const pierce = { x: A.x - Ta.x * len, y: A.y - Ta.y * len };
    if (dist(pierce.x, pierce.y, A.x, A.y) < 1e-3) {
      return [arcSeg];
    }
    return [
      { type: 'line', x1: pierce.x, y1: pierce.y, x2: A.x, y2: A.y },
      arcSeg
    ];
  }

  return [];
}

/**
 * Builds overcut segments extending leadIn.overcut mm past the contour end along contour start.
 */
export function buildOvercutSegments(contour) {
  if (!contour || !contour.isClosed) return [];
  const overcut = contour.leadIn?.overcut || 0;
  if (overcut <= 1e-4) return [];

  const ordered = getOrderedContourSegments(contour);
  if (ordered.length === 0) return [];

  const out = [];
  let remaining = overcut;
  let idx = 0;
  while (remaining > 1e-4 && idx < ordered.length * 2) {
    const seg = ordered[idx % ordered.length];
    const len = segmentLength(seg);
    if (len <= 1e-6) {
      idx++;
      continue;
    }
    if (len <= remaining + 1e-6) {
      out.push(cloneSeg(seg));
      remaining -= len;
      idx++;
    } else {
      const [part] = splitSegmentAt(seg, remaining / len);
      if (part) out.push(part);
      remaining = 0;
    }
  }
  return out;
}

/**
 * Builds lead-out segments for a contour (uses rawLeadOutSegments if present, else synthesizes from leadOut config).
 */
export function buildLeadOutSegments(contour) {
  if (!contour) return [];
  if (Array.isArray(contour.rawLeadOutSegments) && contour.rawLeadOutSegments.length > 0) {
    return contour.rawLeadOutSegments.map(cloneSeg);
  }
  const cfg = contour.leadOut;
  if (!cfg || cfg.type === 'none') return [];

  const ordered = getOrderedContourSegments(contour);
  if (ordered.length === 0) return [];

  const overcut = buildOvercutSegments(contour);
  const lastSeg = overcut.length > 0 ? overcut[overcut.length - 1] : ordered[ordered.length - 1];
  const E = { x: lastSeg.x2, y: lastSeg.y2 };
  const T = tangentAtSegment(lastSeg, 1);
  const N = getWasteNormal(contour, ordered, T);
  const corner = overcut.length === 0 ? getCornerLeadInfo(contour, ordered) : null;
  const holeCircle = contour.isHole ? contour.circleInfo : null;

  if (cfg.type === 'linear') {
    const angleDeg = cfg.angle ?? 90;
    let dir;
    if (corner && !holeCircle) {
      if (corner.isConvex) {
        // Convex corner: tangential extension along +T at 90°, tilting toward N if angle != 90°
        const delta = ((clamp(angleDeg, 0, 180) - 90) * Math.PI) / 180;
        dir = {
          x: T.x * Math.cos(delta) + N.x * Math.sin(delta),
          y: T.y * Math.cos(delta) + N.y * Math.sin(delta)
        };
      } else {
        dir = corner.Nbisect;
      }
    } else {
      const rad = (clamp(angleDeg, 0, 180) * Math.PI) / 180;
      dir = {
        x: N.x * Math.sin(rad) + T.x * Math.cos(rad),
        y: N.y * Math.sin(rad) + T.y * Math.cos(rad)
      };
    }
    let len = Math.max(0.2, cfg.length || 3);
    if (holeCircle) {
      len = clampHolePoint(
        holeCircle,
        E,
        (l) => ({ x: E.x + dir.x * l, y: E.y + dir.y * l }),
        Math.min(len, holeCircle.r * 0.85)
      );
    }
    const exitPt = { x: E.x + dir.x * len, y: E.y + dir.y * len };
    return [{ type: 'line', x1: E.x, y1: E.y, x2: exitPt.x, y2: exitPt.y }];
  }

  if (cfg.type === 'arc') {
    let rLead = Math.max(0.5, cfg.arcRadius || 3);
    const totalLen = Math.max(0.5, cfg.length ?? rLead);
    const concaveCorner = Boolean(corner && !corner.isConvex && !holeCircle);
    const maxAlpha = concaveCorner ? Math.PI * 0.25 : Math.PI * 0.5;
    const alpha = clamp(totalLen / rLead, 0.15, maxAlpha);
    if (holeCircle) {
      const maxR = alpha > Math.PI * 0.6 ? holeCircle.r * 0.65 : holeCircle.r * 0.9;
      rLead = Math.min(rLead, Math.max(0.4, maxR));
    }

    const arcT = concaveCorner ? corner.Nbisect : T;
    const arcN = concaveCorner ? { x: arcT.y, y: -arcT.x } : N;

    const makeArc = (rad) => {
      const C = { x: E.x + arcN.x * rad, y: E.y + arcN.y * rad };
      const vx = E.x - C.x;
      const vy = E.y - C.y;
      const ccw = (-vy * arcT.x + vx * arcT.y) > 0;
      const aStart = Math.atan2(vy, vx);
      const aEnd = aStart + (ccw ? alpha : -alpha);
      const exitPt = { x: C.x + rad * Math.cos(aEnd), y: C.y + rad * Math.sin(aEnd) };
      return {
        type: 'arc',
        x1: E.x,
        y1: E.y,
        x2: exitPt.x,
        y2: exitPt.y,
        cx: C.x,
        cy: C.y,
        r: rad,
        ccw,
        fullCircle: false
      };
    };

    if (holeCircle) {
      rLead = clampHolePoint(holeCircle, E, (r) => {
        const a = makeArc(r);
        return { x: a.x2, y: a.y2 };
      }, rLead);
    }

    const arcSeg = makeArc(rLead);
    const arcLen = alpha * rLead;
    const extraLineLen = Math.max(0, totalLen - arcLen);
    if (extraLineLen <= 0.2) {
      return [arcSeg];
    }
    const B = { x: arcSeg.x2, y: arcSeg.y2 };
    const Tb = tangentAtSegment(arcSeg, 1);
    let len = extraLineLen;
    if (holeCircle) {
      len = clampHolePoint(
        holeCircle,
        E,
        (l) => ({ x: B.x + Tb.x * l, y: B.y + Tb.y * l }),
        Math.min(len, holeCircle.r * 0.7)
      );
    }
    const exitPt = { x: B.x + Tb.x * len, y: B.y + Tb.y * len };
    if (dist(B.x, B.y, exitPt.x, exitPt.y) < 1e-3) {
      return [arcSeg];
    }
    return [
      arcSeg,
      { type: 'line', x1: B.x, y1: B.y, x2: exitPt.x, y2: exitPt.y }
    ];
  }

  return [];
}

/**
 * Splits an ordered segment list into cut spans (Segment[][]), omitting bridge.width mm gaps.
 */
export function applyBridgesToSegments(orderedSegments, bridges) {
  if (!Array.isArray(orderedSegments) || orderedSegments.length === 0) return [];
  if (!Array.isArray(bridges) || bridges.length === 0) {
    return [orderedSegments.map(cloneSeg)];
  }

  // Build cumulative arc-length table for orderedSegments
  const cumStart = [];
  const segLens = [];
  let totalLen = 0;
  for (let i = 0; i < orderedSegments.length; i++) {
    cumStart.push(totalLen);
    const l = segmentLength(orderedSegments[i]);
    segLens.push(l);
    totalLen += l;
  }
  if (totalLen <= 1e-4) return [orderedSegments.map(cloneSeg)];

  // Locate each bridge center along orderedSegments
  const gaps = [];
  for (const b of bridges) {
    const width = Math.max(0.1, b.width || 3.0);
    let centerS = null;

    if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
      let bestDist = Infinity;
      for (let i = 0; i < orderedSegments.length; i++) {
        const hit = closestPointOnSegment(b.x, b.y, orderedSegments[i]);
        if (hit.dist < bestDist) {
          bestDist = hit.dist;
          centerS = cumStart[i] + segLens[i] * hit.t;
        }
      }
    } else if (Number.isInteger(b.segIndex) && b.segIndex >= 0 && b.segIndex < orderedSegments.length) {
      const idx = b.segIndex;
      const t = clamp(b.t ?? 0.5, 0, 1);
      centerS = cumStart[idx] + segLens[idx] * t;
    }

    if (centerS === null) continue;
    const gStart = Math.max(0, centerS - width * 0.5);
    const gEnd = Math.min(totalLen, centerS + width * 0.5);
    if (gEnd - gStart > 1e-4) {
      gaps.push([gStart, gEnd]);
    }
  }

  if (gaps.length === 0) return [orderedSegments.map(cloneSeg)];

  // Sort and merge overlapping gaps
  gaps.sort((a, b) => a[0] - b[0]);
  const merged = [gaps[0]];
  for (let i = 1; i < gaps.length; i++) {
    const prev = merged[merged.length - 1];
    if (gaps[i][0] <= prev[1] + 1e-4) {
      prev[1] = Math.max(prev[1], gaps[i][1]);
    } else {
      merged.push(gaps[i]);
    }
  }

  // Complement intervals = kept cut spans
  const keepIntervals = [];
  let cursor = 0;
  for (const [gStart, gEnd] of merged) {
    if (gStart - cursor > 1e-3) {
      keepIntervals.push([cursor, gStart]);
    }
    cursor = Math.max(cursor, gEnd);
  }
  if (totalLen - cursor > 1e-3) {
    keepIntervals.push([cursor, totalLen]);
  }

  const sliceInterval = (s0, s1) => {
    const span = [];
    for (let i = 0; i < orderedSegments.length; i++) {
      const segA = cumStart[i];
      const segB = segA + segLens[i];
      if (segB <= s0 + 1e-6 || segA >= s1 - 1e-6) continue;
      const len = segLens[i];
      if (len <= 1e-6) continue;
      const tA = clamp((Math.max(segA, s0) - segA) / len, 0, 1);
      const tB = clamp((Math.min(segB, s1) - segA) / len, 0, 1);
      if (tB - tA <= 1e-6) continue;

      let sub = orderedSegments[i];
      if (tA > 1e-6) {
        const [, right] = splitSegmentAt(sub, tA);
        if (!right) continue;
        sub = right;
        const mappedTB = clamp((tB - tA) / (1 - tA), 0, 1);
        if (mappedTB < 1 - 1e-6) {
          const [left] = splitSegmentAt(sub, mappedTB);
          if (left) span.push(left);
        } else {
          span.push(sub);
        }
      } else if (tB < 1 - 1e-6) {
        const [left] = splitSegmentAt(sub, tB);
        if (left) span.push(left);
      } else {
        span.push(cloneSeg(sub));
      }
    }
    return span;
  };

  return keepIntervals.map(([s0, s1]) => sliceInterval(s0, s1)).filter((sp) => sp.length > 0);
}

export function setPiercePoint(contour, segIndex, t) {
  if (!contour || !contour.segments || contour.segments.length === 0) return contour;
  const idx = clamp(Math.floor(segIndex), 0, contour.segments.length - 1);
  const clampedT = clamp(t, 0, 1);

  if (!contour.isClosed) {
    // Open contour/line: always cut from one endpoint to the other.
    // Clicking closer to the end reverses the contour so cutting starts from that end.
    let totalLen = 0;
    let clickLen = 0;
    for (let i = 0; i < contour.segments.length; i++) {
      const l = segmentLength(contour.segments[i]);
      if (i < idx) clickLen += l;
      else if (i === idx) clickLen += l * clampedT;
      totalLen += l;
    }
    if (totalLen > 1e-6 && clickLen > totalLen * 0.5) {
      reverseContourDirection(contour);
    }
    contour.pierceSegIndex = 0;
    contour.pierceT = 0;
    contour.rawLeadInSegments = null;
    contour.rawLeadOutSegments = null;
    return contour;
  }

  contour.pierceSegIndex = idx;
  contour.pierceT = clampedT;
  contour.rawLeadInSegments = null;
  contour.rawLeadOutSegments = null;
  return contour;
}

export function reverseContourDirection(contour) {
  if (!contour || !contour.segments || contour.segments.length === 0) return contour;
  const n = contour.segments.length;
  contour.segments = reverseSegments(contour.segments);
  const oldIdx = clamp(Math.floor(contour.pierceSegIndex || 0), 0, n - 1);
  const oldT = clamp(contour.pierceT || 0, 0, 1);
  contour.pierceSegIndex = n - 1 - oldIdx;
  contour.pierceT = 1 - oldT;
  if (Array.isArray(contour.bridges)) {
    for (const b of contour.bridges) {
      b.segIndex = n - 1 - clamp(Math.floor(b.segIndex || 0), 0, n - 1);
      b.t = 1 - clamp(b.t ?? 0.5, 0, 1);
    }
    updateBridgesAfterGeometryChange(contour);
  }
  contour.rawLeadInSegments = null;
  contour.rawLeadOutSegments = null;
  return contour;
}

export function resizeHole(project, contourId, newDiameter) {
  if (!project || !Array.isArray(project.contours)) return null;
  const contour = project.contours.find((c) => c.id === contourId);
  if (!contour || !contour.segments || contour.segments.length === 0) return null;
  const targetDia = Number(newDiameter);
  if (!Number.isFinite(targetDia) || targetDia <= 0.1) return null;

  let cx, cy, curDia;
  if (contour.circleInfo && contour.circleInfo.diameter > 1e-4) {
    cx = contour.circleInfo.cx;
    cy = contour.circleInfo.cy;
    curDia = contour.circleInfo.diameter;
  } else {
    const det = detectCircle(contour.segments);
    if (det && det.diameter > 1e-4) {
      cx = det.cx;
      cy = det.cy;
      curDia = det.diameter;
    } else {
      const bb = contourBBox(contour.segments);
      cx = bb.cx;
      cy = bb.cy;
      curDia = Math.max(bb.width, bb.height);
    }
  }
  if (curDia <= 1e-5) return null;

  const scale = targetDia / curDia;
  contour.segments = contour.segments.map((s) => {
    if (s.type === 'line') {
      return {
        ...s,
        x1: cx + (s.x1 - cx) * scale,
        y1: cy + (s.y1 - cy) * scale,
        x2: cx + (s.x2 - cx) * scale,
        y2: cy + (s.y2 - cy) * scale
      };
    }
    return {
      ...s,
      x1: cx + (s.x1 - cx) * scale,
      y1: cy + (s.y1 - cy) * scale,
      x2: cx + (s.x2 - cx) * scale,
      y2: cy + (s.y2 - cy) * scale,
      cx: cx + (s.cx - cx) * scale,
      cy: cy + (s.cy - cy) * scale,
      r: s.r * scale
    };
  });

  contour.circleInfo = detectCircle(contour.segments);
  if (contour.circleInfo && contour.isHole) {
    contour.name = `Otwór Ø${contour.circleInfo.diameter}`;
  }
  contour.rawLeadInSegments = null;
  contour.rawLeadOutSegments = null;
  updateBridgesAfterGeometryChange(contour);
  return contour;
}

export function batchResizeHoles(project, targetDiameter, newDiameter, tolerance = 0.15) {
  if (!project || !Array.isArray(project.contours)) return 0;
  let count = 0;
  for (const c of project.contours) {
    if (c.isHole && c.circleInfo && Math.abs(c.circleInfo.diameter - targetDiameter) <= tolerance) {
      if (resizeHole(project, c.id, newDiameter)) {
        count++;
      }
    }
  }
  return count;
}

export function isSameHoleGeometry(a, b, tol = 0.2) {
  if (!a || !b || !a.isHole || !b.isHole) return false;
  if (a.circleInfo && b.circleInfo) {
    return Math.abs(a.circleInfo.diameter - b.circleInfo.diameter) <= tol;
  }
  if ((a.segments?.length || 0) !== (b.segments?.length || 0) || !a.segments?.length) {
    return false;
  }
  const ba = contourBBox(a.segments);
  const bb = contourBBox(b.segments);
  if (Math.abs(ba.width - bb.width) > tol || Math.abs(ba.height - bb.height) > tol) {
    return false;
  }
  return Math.abs(contourPerimeter(a.segments) - contourPerimeter(b.segments)) <= tol * 2.5;
}

export function expandMatchingHolesInPart(project, contourIds) {
  const result = new Set(contourIds || []);
  if (!project || !Array.isArray(project.contours)) return result;
  const seeds = project.contours.filter((c) => result.has(c.id) && c.isHole);
  for (const seed of seeds) {
    for (const candidate of project.contours) {
      if (candidate.isHole && candidate.partId === seed.partId && isSameHoleGeometry(seed, candidate)) {
        result.add(candidate.id);
      }
    }
  }
  return result;
}

export function translateContourObj(c, dx, dy) {
  c.segments = c.segments.map((s) => translateSeg(s, dx, dy));
  if (Array.isArray(c.rawLeadInSegments)) {
    c.rawLeadInSegments = c.rawLeadInSegments.map((s) => translateSeg(s, dx, dy));
  }
  if (Array.isArray(c.rawLeadOutSegments)) {
    c.rawLeadOutSegments = c.rawLeadOutSegments.map((s) => translateSeg(s, dx, dy));
  }
  if (c.circleInfo) {
    c.circleInfo = {
      ...c.circleInfo,
      cx: round2(c.circleInfo.cx + dx),
      cy: round2(c.circleInfo.cy + dy)
    };
  }
  if (Array.isArray(c.bridges)) {
    for (const b of c.bridges) {
      if (Number.isFinite(b.x)) b.x += dx;
      if (Number.isFinite(b.y)) b.y += dy;
    }
  }
  return c;
}

export function moveContour(project, contourId, dx, dy) {
  if (!project || !Array.isArray(project.contours)) return null;
  const c = project.contours.find((cnt) => cnt.id === contourId);
  if (!c) return null;
  return translateContourObj(c, dx, dy);
}

export function moveContours(project, contourIds, dx, dy) {
  if (!project || !Array.isArray(project.contours) || !Array.isArray(contourIds)) return false;
  const uniqueIds = new Set(contourIds);
  let moved = 0;
  for (const id of uniqueIds) {
    if (moveContour(project, id, dx, dy)) moved++;
  }
  return moved > 0;
}

export function deleteContour(project, contourId) {
  if (!project || !Array.isArray(project.contours)) return false;
  const idx = project.contours.findIndex((c) => c.id === contourId);
  if (idx === -1) return false;
  project.contours.splice(idx, 1);
  project.contours.forEach((c, i) => {
    c.cutOrder = i;
  });
  unlinkContourFromChain(project, contourId);
  return true;
}

export function getPartBBox(project, partId) {
  const partContours = project.contours.filter((c) => c.partId === partId);
  if (partContours.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of partContours) {
    const bb = contourBBox(c.segments);
    if (bb.minX < minX) minX = bb.minX;
    if (bb.minY < minY) minY = bb.minY;
    if (bb.maxX > maxX) maxX = bb.maxX;
    if (bb.maxY > maxY) maxY = bb.maxY;
  }
  return {
    partId,
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
    contours: partContours
  };
}

export function movePart(project, partId, dx, dy) {
  if (!project || !Array.isArray(project.contours)) return 0;
  let moved = 0;
  for (const c of project.contours) {
    if (c.partId === partId) {
      translateContourObj(c, dx, dy);
      moved++;
    }
  }
  return moved;
}

export function rotatePart(project, partId, angleDeg) {
  const info = getPartBBox(project, partId);
  if (!info) return 0;
  const rad = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);
  const { cx, cy, contours } = info;

  for (const c of contours) {
    c.segments = c.segments.map((s) => rotateSeg(s, cx, cy, cosA, sinA));
    if (Array.isArray(c.rawLeadInSegments)) {
      c.rawLeadInSegments = c.rawLeadInSegments.map((s) => rotateSeg(s, cx, cy, cosA, sinA));
    }
    if (Array.isArray(c.rawLeadOutSegments)) {
      c.rawLeadOutSegments = c.rawLeadOutSegments.map((s) => rotateSeg(s, cx, cy, cosA, sinA));
    }
    if (c.circleInfo) {
      const p = rotatePoint(c.circleInfo.cx, c.circleInfo.cy, cx, cy, cosA, sinA);
      c.circleInfo = { ...c.circleInfo, cx: round2(p.x), cy: round2(p.y) };
    }
    updateBridgesAfterGeometryChange(c);
  }
  return contours.length;
}

/**
 * Mirrors a part across 'x' (horizontal flip x -> 2*cx - x) or 'y' (vertical flip y -> 2*cy - y),
 * reversing segment order afterwards to preserve CW/CCW winding for G41/G42!
 */
export function mirrorPart(project, partId, axis = 'x') {
  const info = getPartBBox(project, partId);
  if (!info) return 0;
  const { cx, cy, contours } = info;

  for (const c of contours) {
    const reflected = c.segments.map((s) => mirrorSeg(s, cx, cy, axis));
    const n = reflected.length;
    c.segments = reverseSegments(reflected);

    const oldIdx = clamp(Math.floor(c.pierceSegIndex || 0), 0, n - 1);
    const oldT = clamp(c.pierceT || 0, 0, 1);
    c.pierceSegIndex = n - 1 - oldIdx;
    c.pierceT = 1 - oldT;

    if (Array.isArray(c.bridges)) {
      for (const b of c.bridges) {
        b.segIndex = n - 1 - clamp(Math.floor(b.segIndex || 0), 0, n - 1);
        b.t = 1 - clamp(b.t ?? 0.5, 0, 1);
      }
      updateBridgesAfterGeometryChange(c);
    }

    if (c.circleInfo) {
      const p = mirrorPoint(c.circleInfo.cx, c.circleInfo.cy, cx, cy, axis);
      c.circleInfo = { ...c.circleInfo, cx: round2(p.x), cy: round2(p.y) };
    }

    c.rawLeadInSegments = null;
    c.rawLeadOutSegments = null;
  }
  return contours.length;
}

export function cloneContour(c, newPartId, dx, dy, cutOrder) {
  const cloned = {
    ...c,
    id: nextId('cnt'),
    partId: newPartId,
    cutOrder,
    segments: c.segments.map((s) => translateSeg(s, dx, dy)),
    leadIn: c.leadIn ? { ...c.leadIn } : createDefaultLeadIn(c.isHole),
    leadOut: c.leadOut ? { ...c.leadOut } : createDefaultLeadOut(c.isHole),
    rawLeadInSegments: Array.isArray(c.rawLeadInSegments)
      ? c.rawLeadInSegments.map((s) => translateSeg(s, dx, dy))
      : null,
    rawLeadOutSegments: Array.isArray(c.rawLeadOutSegments)
      ? c.rawLeadOutSegments.map((s) => translateSeg(s, dx, dy))
      : null,
    bridges: Array.isArray(c.bridges)
      ? c.bridges.map((b) => ({
          ...b,
          id: nextId('br'),
          x: Number.isFinite(b.x) ? b.x + dx : undefined,
          y: Number.isFinite(b.y) ? b.y + dy : undefined
        }))
      : [],
    circleInfo: c.circleInfo
      ? {
          ...c.circleInfo,
          cx: round2(c.circleInfo.cx + dx),
          cy: round2(c.circleInfo.cy + dy)
        }
      : null
  };
  return cloned;
}

export function arrayNestPart(project, partId, cols, rows, gapX = 10, gapY = 10) {
  const info = getPartBBox(project, partId);
  if (!info) return [];
  const stepX = info.width + gapX;
  const stepY = info.height + gapY;
  const newPartIds = [];

  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      if (r === 0 && col === 0) continue;
      const newPartId = nextId('part');
      newPartIds.push(newPartId);
      const dx = col * stepX;
      const dy = r * stepY;
      for (const c of info.contours) {
        project.contours.push(cloneContour(c, newPartId, dx, dy, project.contours.length));
      }
    }
  }
  return newPartIds;
}

// ---- SAFE SPACING & SHEET COLLISION ENGINE ----

function pointToSegDistSq(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    const ex = px - x1;
    const ey = py - y1;
    return ex * ex + ey * ey;
  }
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  const cx = x1 + dx * t - px;
  const cy = y1 + dy * t - py;
  return cx * cx + cy * cy;
}

function segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2, strict = false) {
  const d1x = ax2 - ax1;
  const d1y = ay2 - ay1;
  const d2x = bx2 - bx1;
  const d2y = by2 - by1;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) <= 1e-10) return false;
  const dx = bx1 - ax1;
  const dy = by1 - ay1;
  const t = (dx * d2y - dy * d2x) / denom;
  const u = (dx * d1y - dy * d1x) / denom;
  if (strict) {
    return t > 1e-4 && t < 1 - 1e-4 && u > 1e-4 && u < 1 - 1e-4;
  }
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

function segToSegDistSq(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2) {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  const d1 = pointToSegDistSq(ax1, ay1, bx1, by1, bx2, by2);
  const d2 = pointToSegDistSq(ax2, ay2, bx1, by1, bx2, by2);
  const d3 = pointToSegDistSq(bx1, by1, ax1, ay1, ax2, ay2);
  const d4 = pointToSegDistSq(bx2, by2, ax1, ay1, ax2, ay2);
  return Math.min(d1, d2, d3, d4);
}

function simplifyPolyline(pts, tol = 0.8) {
  if (!pts || pts.length <= 32) return pts;
  const out = [pts[0]];
  let last = pts[0];
  const tolSq = tol * tol;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i];
    const dx = p.x - last.x;
    const dy = p.y - last.y;
    if (dx * dx + dy * dy >= tolSq) {
      out.push(p);
      last = p;
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function bboxOfPoly(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX: Number.isFinite(minX) ? minX : 0,
    minY: Number.isFinite(minY) ? minY : 0,
    maxX: Number.isFinite(maxX) ? maxX : 0,
    maxY: Number.isFinite(maxY) ? maxY : 0
  };
}

function buildPartGeometry(project, partId) {
  const partContours = (project.contours || []).filter(
    (c) => c.partId === partId && c.enabled !== false && c.segments && c.segments.length > 0
  );
  if (partContours.length === 0) return null;

  const outers = partContours.filter((c) => !c.isHole);
  const source = outers.length > 0 ? outers : partContours;

  const polys = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

  for (const c of source) {
    const rawPoly = contourToPolyline(c.segments, 0.8);
    const poly = simplifyPolyline(rawPoly, 1.0);
    if (poly.length < 2) continue;
    const bb = bboxOfPoly(poly);
    polys.push({ poly, bbox: bb, isClosed: c.isClosed !== false });
    if (bb.minX < minX) minX = bb.minX;
    if (bb.minY < minY) minY = bb.minY;
    if (bb.maxX > maxX) maxX = bb.maxX;
    if (bb.maxY > maxY) maxY = bb.maxY;

    if (!c.isHole) {
      for (const leadSegs of [buildLeadInSegments(c), buildLeadOutSegments(c)]) {
        if (leadSegs.length === 0) continue;
        const lPoly = simplifyPolyline(contourToPolyline(leadSegs, 0.8), 0.6);
        if (lPoly.length >= 2) {
          const lbb = bboxOfPoly(lPoly);
          polys.push({ poly: lPoly, bbox: lbb, isClosed: false });
        }
      }
    }
  }

  // Also include holes in overall part bbox in case an outer contour doesn't enclose a sub-feature
  for (const c of partContours) {
    const bb = contourBBox(c.segments);
    if (bb.minX < minX) minX = bb.minX;
    if (bb.minY < minY) minY = bb.minY;
    if (bb.maxX > maxX) maxX = bb.maxX;
    if (bb.maxY > maxY) maxY = bb.maxY;
  }

  if (!Number.isFinite(minX)) return null;
  return {
    partId,
    bbox: {
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
      cx: (minX + maxX) * 0.5,
      cy: (minY + maxY) * 0.5
    },
    polys
  };
}

function pointStrictlyInPoly(px, py, poly, isClosed) {
  if (!isClosed || !poly || poly.length < 3) return false;
  if (!pointInPolygon(px, py, poly)) return false;
  // Exclude boundary points within 1e-3 mm so flush touching at 0mm spacing is permitted
  const tolSq = 1e-6;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    if (pointToSegDistSq(px, py, a.x, a.y, b.x, b.y) <= tolSq) return false;
  }
  return true;
}

function polygonsWithinClearance(itemA, dx, dy, itemB, minClearance) {
  const bA = itemA.bbox;
  const bB = itemB.bbox;
  const pad = minClearance > 1e-3 ? minClearance - 1e-3 : 0;

  if (
    bA.maxX + dx + pad <= bB.minX ||
    bA.minX + dx - pad >= bB.maxX ||
    bA.maxY + dy + pad <= bB.minY ||
    bA.minY + dy - pad >= bB.maxY
  ) {
    return false;
  }

  const pA = itemA.poly;
  const pB = itemB.poly;
  const zeroGap = minClearance <= 1e-3;

  // Point-in-polygon containment (handles nested parts; at 0mm gap check vertices + edge midpoints strictly inside)
  if (itemB.isClosed && pB.length >= 3) {
    for (let i = 0; i < pA.length; i++) {
      const px = pA[i].x + dx;
      const py = pA[i].y + dy;
      if (zeroGap ? pointStrictlyInPoly(px, py, pB, true) : pointInPolygon(px, py, pB)) {
        return true;
      }
      if (zeroGap) {
        const next = pA[(i + 1) % pA.length];
        if (pointStrictlyInPoly((pA[i].x + next.x) * 0.5 + dx, (pA[i].y + next.y) * 0.5 + dy, pB, true)) {
          return true;
        }
      }
    }
  }
  if (itemA.isClosed && pA.length >= 3) {
    for (let i = 0; i < pB.length; i++) {
      const px = pB[i].x - dx;
      const py = pB[i].y - dy;
      if (zeroGap ? pointStrictlyInPoly(px, py, pA, true) : pointInPolygon(px, py, pA)) {
        return true;
      }
      if (zeroGap) {
        const next = pB[(i + 1) % pB.length];
        if (pointStrictlyInPoly((pB[i].x + next.x) * 0.5 - dx, (pB[i].y + next.y) * 0.5 - dy, pA, true)) {
          return true;
        }
      }
    }
  }

  // Exact edge-to-edge clearance check
  const threshSq = pad * pad;
  const nA = pA.length;
  const nB = pB.length;
  const edgeLimitA = itemA.isClosed ? nA : nA - 1;
  const edgeLimitB = itemB.isClosed ? nB : nB - 1;

  for (let i = 0; i < edgeLimitA; i++) {
    const a1 = pA[i];
    const a2 = pA[(i + 1) % nA];
    const ax1 = a1.x + dx;
    const ay1 = a1.y + dy;
    const ax2 = a2.x + dx;
    const ay2 = a2.y + dy;

    const minAx = Math.min(ax1, ax2) - pad;
    const maxAx = Math.max(ax1, ax2) + pad;
    const minAy = Math.min(ay1, ay2) - pad;
    const maxAy = Math.max(ay1, ay2) + pad;

    for (let j = 0; j < edgeLimitB; j++) {
      const b1 = pB[j];
      const b2 = pB[(j + 1) % nB];
      if (
        Math.max(b1.x, b2.x) <= minAx ||
        Math.min(b1.x, b2.x) >= maxAx ||
        Math.max(b1.y, b2.y) <= minAy ||
        Math.min(b1.y, b2.y) >= maxAy
      ) {
        continue;
      }
      if (zeroGap) {
        if (segmentsIntersect(ax1, ay1, ax2, ay2, b1.x, b1.y, b2.x, b2.y, true)) {
          return true;
        }
      } else if (segToSegDistSq(ax1, ay1, ax2, ay2, b1.x, b1.y, b2.x, b2.y) < threshSq) {
        return true;
      }
    }
  }

  return false;
}

function partsCollideAt(geomA, dx, dy, geomB, minClearance) {
  const bA = geomA.bbox;
  const bB = geomB.bbox;
  const pad = Math.max(0, minClearance - 1e-3);
  if (
    bA.maxX + dx + pad <= bB.minX ||
    bA.minX + dx - pad >= bB.maxX ||
    bA.maxY + dy + pad <= bB.minY ||
    bA.minY + dy - pad >= bB.maxY
  ) {
    return false;
  }
  for (const polyA of geomA.polys) {
    for (const polyB of geomB.polys) {
      if (polygonsWithinClearance(polyA, dx, dy, polyB, minClearance)) {
        return true;
      }
    }
  }
  return false;
}

function findCollidingParts(scene, dx, dy, spacing) {
  const ids = [];
  for (const other of scene.others) {
    if (partsCollideAt(scene.moving, dx, dy, other, spacing)) {
      ids.push(other.partId);
    }
  }
  return ids;
}

function hasAnyCollision(moving, others, dx, dy, spacing) {
  for (let i = 0; i < others.length; i++) {
    if (partsCollideAt(moving, dx, dy, others[i], spacing)) {
      return true;
    }
  }
  return false;
}

function filterNearbyOthers(moving, others, dx1, dy1, dx2, dy2, spacing) {
  const b = moving.bbox;
  const pad = Math.max(0, spacing + 0.5);
  const minX = b.minX + Math.min(dx1, dx2) - pad;
  const maxX = b.maxX + Math.max(dx1, dx2) + pad;
  const minY = b.minY + Math.min(dy1, dy2) - pad;
  const maxY = b.maxY + Math.max(dy1, dy2) + pad;
  const out = [];
  for (let i = 0; i < others.length; i++) {
    const ob = others[i].bbox;
    if (ob.maxX > minX && ob.minX < maxX && ob.maxY > minY && ob.minY < maxY) {
      out.push(others[i]);
    }
  }
  return out;
}

function minDistToOthers(moving, others, dx, dy) {
  let minSq = Infinity;
  const bA = moving.bbox;
  for (const other of others) {
    const bB = other.bbox;
    const gdx = Math.max(0, bB.minX - (bA.maxX + dx), (bA.minX + dx) - bB.maxX);
    const gdy = Math.max(0, bB.minY - (bA.maxY + dy), (bA.minY + dy) - bB.maxY);
    if (gdx * gdx + gdy * gdy >= minSq) continue;
    for (const itemA of moving.polys) {
      for (const itemB of other.polys) {
        const pA = itemA.poly;
        const pB = itemB.poly;
        const eA = itemA.isClosed ? pA.length : pA.length - 1;
        const eB = itemB.isClosed ? pB.length : pB.length - 1;
        for (let i = 0; i < eA; i++) {
          const a1 = pA[i];
          const a2 = pA[(i + 1) % pA.length];
          for (let j = 0; j < eB; j++) {
            const b1 = pB[j];
            const b2 = pB[(j + 1) % pB.length];
            const dSq = segToSegDistSq(a1.x + dx, a1.y + dy, a2.x + dx, a2.y + dy, b1.x, b1.y, b2.x, b2.y);
            if (dSq < minSq) minSq = dSq;
          }
        }
      }
    }
  }
  return Math.sqrt(minSq);
}

export function createDragConstraintContext(project, partId) {
  if (!project || !partId) return null;
  const moving = buildPartGeometry(project, partId);
  if (!moving) return null;
  const otherPartIds = new Set();
  for (const c of project.contours || []) {
    if (c.partId && c.partId !== partId && c.enabled !== false && c.segments?.length > 0) {
      otherPartIds.add(c.partId);
    }
  }
  const others = [];
  for (const oid of otherPartIds) {
    const g = buildPartGeometry(project, oid);
    if (g) others.push(g);
  }
  return {
    __isConstraintScene: true,
    partId,
    sheet: project.sheet || {},
    moving,
    others
  };
}

function clampDeltaToSheet(bbox, sheet, dx, dy) {
  const sw = Math.max(1, sheet.width ?? 3000);
  const sh = Math.max(1, sheet.height ?? 1500);
  const m = getSheetMargins(sheet);

  const usableMinX = bbox.width <= sw - m.left - m.right ? m.left : (bbox.width <= sw ? 0 : null);
  const usableMaxX = bbox.width <= sw - m.left - m.right ? sw - m.right : (bbox.width <= sw ? sw : null);
  const usableMinY = bbox.height <= sh - m.bottom - m.top ? m.bottom : (bbox.height <= sh ? 0 : null);
  const usableMaxY = bbox.height <= sh - m.bottom - m.top ? sh - m.top : (bbox.height <= sh ? sh : null);

  let cx = dx;
  let cy = dy;
  if (usableMinX !== null && usableMaxX !== null) {
    cx = clamp(dx, usableMinX - bbox.minX, usableMaxX - bbox.maxX);
  }
  if (usableMinY !== null && usableMaxY !== null) {
    cy = clamp(dy, usableMinY - bbox.minY, usableMaxY - bbox.maxY);
  }
  return {
    dx: cx,
    dy: cy,
    blockedBySheet: Math.abs(cx - dx) > 1e-4 || Math.abs(cy - dy) > 1e-4
  };
}

export function resolveSafePartDelta(projectOrScene, partId, targetDx, targetDy, prevDx = 0, prevDy = 0, options = {}) {
  const scene = projectOrScene?.__isConstraintScene
    ? projectOrScene
    : createDragConstraintContext(projectOrScene, partId);

  if (!scene) {
    return { dx: targetDx, dy: targetDy, blockedBySheet: false, blockedByPartIds: [], clamped: false };
  }

  const sheet = scene.sheet || {};
  const enforce = options.enforce !== undefined ? options.enforce : (sheet.enforceSafeSpacing !== false);
  if (!enforce) {
    return { dx: targetDx, dy: targetDy, blockedBySheet: false, blockedByPartIds: [], clamped: false };
  }

  const spacing = Math.max(0, sheet.partSpacing ?? 0);
  const sheetRes = clampDeltaToSheet(scene.moving.bbox, sheet, targetDx, targetDy);
  const clampedDx = sheetRes.dx;
  const clampedDy = sheetRes.dy;
  const blockedBySheet = sheetRes.blockedBySheet;

  const collidingAtTarget = findCollidingParts(scene, clampedDx, clampedDy, spacing);
  if (collidingAtTarget.length === 0) {
    return {
      dx: clampedDx,
      dy: clampedDy,
      blockedBySheet,
      blockedByPartIds: [],
      clamped: blockedBySheet
    };
  }

  // Check if previous position itself was already colliding (e.g. opened file with overlapping parts)
  const collidingAtPrev = findCollidingParts(scene, prevDx, prevDy, spacing);
  if (collidingAtPrev.length > 0) {
    const collideSet = new Set(collidingAtPrev);
    const prevSubset = scene.others.filter((o) => collideSet.has(o.partId));
    const prevClear = minDistToOthers(scene.moving, prevSubset, prevDx, prevDy);
    const nextClear = minDistToOthers(scene.moving, prevSubset, clampedDx, clampedDy);
    if (nextClear >= prevClear - 0.05) {
      return {
        dx: clampedDx,
        dy: clampedDy,
        blockedBySheet,
        blockedByPartIds: collidingAtTarget,
        clamped: blockedBySheet
      };
    }
    return {
      dx: prevDx,
      dy: prevDy,
      blockedBySheet,
      blockedByPartIds: collidingAtTarget,
      clamped: true
    };
  }

  const nearbyOthers = filterNearbyOthers(scene.moving, scene.others, prevDx, prevDy, clampedDx, clampedDy, spacing);

  // 1. Binary search along ray (prevDx, prevDy) -> (clampedDx, clampedDy)
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 12; iter++) {
    const mid = (lo + hi) * 0.5;
    const mx = prevDx + (clampedDx - prevDx) * mid;
    const my = prevDy + (clampedDy - prevDy) * mid;
    if (!hasAnyCollision(scene.moving, nearbyOthers, mx, my, spacing)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const hitDx = prevDx + (clampedDx - prevDx) * lo;
  const hitDy = prevDy + (clampedDy - prevDy) * lo;

  // 2. Smooth wall-sliding along X and Y from (hitDx, hitDy)
  let bestDx = hitDx;
  let bestDy = hitDy;
  let bestSlideDist = 0;

  if (Math.abs(clampedDx - hitDx) > 1e-4) {
    let sLo = 0;
    let sHi = 1;
    if (!hasAnyCollision(scene.moving, nearbyOthers, clampedDx, hitDy, spacing)) {
      sLo = 1;
    } else {
      for (let iter = 0; iter < 10; iter++) {
        const mid = (sLo + sHi) * 0.5;
        const sx = hitDx + (clampedDx - hitDx) * mid;
        if (!hasAnyCollision(scene.moving, nearbyOthers, sx, hitDy, spacing)) {
          sLo = mid;
        } else {
          sHi = mid;
        }
      }
    }
    const candDx = hitDx + (clampedDx - hitDx) * sLo;
    const d = Math.abs(candDx - hitDx);
    if (d > bestSlideDist) {
      bestSlideDist = d;
      bestDx = candDx;
      bestDy = hitDy;
    }
  }

  if (Math.abs(clampedDy - hitDy) > 1e-4) {
    let sLo = 0;
    let sHi = 1;
    if (!hasAnyCollision(scene.moving, nearbyOthers, hitDx, clampedDy, spacing)) {
      sLo = 1;
    } else {
      for (let iter = 0; iter < 10; iter++) {
        const mid = (sLo + sHi) * 0.5;
        const sy = hitDy + (clampedDy - hitDy) * mid;
        if (!hasAnyCollision(scene.moving, nearbyOthers, hitDx, sy, spacing)) {
          sLo = mid;
        } else {
          sHi = mid;
        }
      }
    }
    const candDy = hitDy + (clampedDy - hitDy) * sLo;
    const d = Math.abs(candDy - hitDy);
    if (d > bestSlideDist) {
      bestSlideDist = d;
      bestDx = hitDx;
      bestDy = candDy;
    }
  }

  return {
    dx: bestDx,
    dy: bestDy,
    blockedBySheet,
    blockedByPartIds: collidingAtTarget,
    clamped: true
  };
}

export function movePartSafe(project, partId, dx, dy, options = {}) {
  const res = resolveSafePartDelta(project, partId, dx, dy, 0, 0, options);
  const moved = movePart(project, partId, round2(res.dx), round2(res.dy));
  return { moved, ...res };
}

export function clampPartInsideSheet(project, partId) {
  if (!project || !project.sheet || project.sheet.enforceSafeSpacing === false) {
    return { dx: 0, dy: 0, clamped: false };
  }
  const info = getPartBBox(project, partId);
  if (!info) return { dx: 0, dy: 0, clamped: false };
  const sheetRes = clampDeltaToSheet(info, project.sheet, 0, 0);
  if (sheetRes.blockedBySheet) {
    movePart(project, partId, round2(sheetRes.dx), round2(sheetRes.dy));
  }
  return { dx: round2(sheetRes.dx), dy: round2(sheetRes.dy), clamped: sheetRes.blockedBySheet };
}

export function reconcileSafeSpacing(project) {
  if (!project || !project.sheet || project.sheet.enforceSafeSpacing === false || !Array.isArray(project.contours)) {
    return { movedCount: 0 };
  }
  const sheet = project.sheet;
  const sw = sheet.width ?? 3000;
  const m = getSheetMargins(sheet);
  const spacing = Math.max(0, sheet.partSpacing ?? 0);

  const seen = new Set();
  const partIds = [];
  for (const c of project.contours) {
    if (c.partId && !seen.has(c.partId) && c.enabled !== false && c.segments?.length > 0) {
      seen.add(c.partId);
      partIds.push(c.partId);
    }
  }
  if (partIds.length === 0) return { movedCount: 0 };

  // Sort parts bottom-to-top, left-to-right so lower-left parts act as anchors
  partIds.sort((idA, idB) => {
    const a = getPartBBox(project, idA);
    const b = getPartBBox(project, idB);
    if (!a || !b) return 0;
    return Math.abs(a.minY - b.minY) > 1 ? a.minY - b.minY : a.minX - b.minX;
  });

  let movedCount = 0;
  for (const id of partIds) {
    if (clampPartInsideSheet(project, id).clamped) movedCount++;
  }

  // Separate any parts that now violate the updated part-to-part spacing
  for (let i = 1; i < partIds.length; i++) {
    const id = partIds[i];
    for (let pass = 0; pass < 4; pass++) {
      const cur = getPartBBox(project, id);
      if (!cur) break;
      let shifted = false;
      for (let j = 0; j < i; j++) {
        const other = getPartBBox(project, partIds[j]);
        if (!other) continue;
        const overlapX = cur.minX < other.maxX + spacing - 0.05 && cur.maxX + spacing - 0.05 > other.minX;
        const overlapY = cur.minY < other.maxY + spacing - 0.05 && cur.maxY + spacing - 0.05 > other.minY;
        if (!overlapX || !overlapY) continue;

        const needRight = other.maxX + spacing - cur.minX;
        const needUp = other.maxY + spacing - cur.minY;
        if (needRight > 0.05 && cur.maxX + needRight <= sw - m.right + 0.05) {
          movePart(project, id, round2(needRight), 0);
          shifted = true;
          movedCount++;
          break;
        } else if (needUp > 0.05) {
          movePart(project, id, 0, round2(needUp));
          clampPartInsideSheet(project, id);
          shifted = true;
          movedCount++;
          break;
        }
      }
      if (!shifted) break;
    }
  }

  return { movedCount };
}

export function arrayNestPartSafe(project, partId, cols, rows, gapX = 10, gapY = 10) {
  const info = getPartBBox(project, partId);
  if (!info) return { newPartIds: [], skippedCount: 0, effectiveGapX: gapX, effectiveGapY: gapY };

  const sheet = project.sheet || {};
  const enforce = sheet.enforceSafeSpacing !== false;
  const spacing = enforce ? Math.max(0, sheet.partSpacing ?? 0) : 0;
  const margins = enforce ? getSheetMargins(sheet) : { left: 0, right: 0, bottom: 0, top: 0 };
  const effectiveGapX = enforce ? Math.max(gapX, spacing) : gapX;
  const effectiveGapY = enforce ? Math.max(gapY, spacing) : gapY;

  const stepX = info.width + effectiveGapX;
  const stepY = info.height + effectiveGapY;
  const newPartIds = [];
  let skippedCount = 0;

  const baseGeom = buildPartGeometry(project, partId);
  const existingGeoms = [];
  if (enforce) {
    const seen = new Set();
    for (const c of project.contours || []) {
      if (c.partId && !seen.has(c.partId) && c.enabled !== false && c.segments?.length > 0) {
        seen.add(c.partId);
        const g = buildPartGeometry(project, c.partId);
        if (g) existingGeoms.push(g);
      }
    }
  }

  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      if (r === 0 && col === 0) continue;
      const dx = col * stepX;
      const dy = r * stepY;

      if (enforce && baseGeom) {
        const sw = sheet.width ?? 3000;
        const sh = sheet.height ?? 1500;
        const nMinX = info.minX + dx;
        const nMaxX = info.maxX + dx;
        const nMinY = info.minY + dy;
        const nMaxY = info.maxY + dy;
        if (
          nMinX < margins.left - 0.01 ||
          nMaxX > sw - margins.right + 0.01 ||
          nMinY < margins.bottom - 0.01 ||
          nMaxY > sh - margins.top + 0.01
        ) {
          skippedCount++;
          continue;
        }
        let hits = false;
        for (const eg of existingGeoms) {
          if (partsCollideAt(baseGeom, dx, dy, eg, spacing)) {
            hits = true;
            break;
          }
        }
        if (hits) {
          skippedCount++;
          continue;
        }
      }

      const newPartId = nextId('part');
      newPartIds.push(newPartId);
      for (const c of info.contours) {
        project.contours.push(cloneContour(c, newPartId, dx, dy, project.contours.length));
      }
      if (enforce) {
        const addedGeom = buildPartGeometry(project, newPartId);
        if (addedGeom) existingGeoms.push(addedGeom);
      }
    }
  }

  return { newPartIds, skippedCount, effectiveGapX, effectiveGapY };
}

export function autoPackParts(project) {
  if (!project || !project.sheet || !Array.isArray(project.contours)) {
    return { packedCount: 0, overflowPartIds: [] };
  }
  const sheet = project.sheet;
  const sw = sheet.width ?? 3000;
  const sh = sheet.height ?? 1500;
  const m = getSheetMargins(sheet);
  const spacing = Math.max(0, sheet.partSpacing ?? 0);

  const partIds = [];
  const seen = new Set();
  for (const c of project.contours) {
    if (c.partId && !seen.has(c.partId) && c.enabled !== false && c.segments?.length > 0) {
      seen.add(c.partId);
      partIds.push(c.partId);
    }
  }

  const infos = partIds
    .map((id) => getPartBBox(project, id))
    .filter(Boolean)
    .sort((a, b) => b.height - a.height || b.width - a.width);

  let curX = m.left;
  let curY = m.bottom;
  let rowHeight = 0;
  let packedCount = 0;
  const overflowPartIds = [];

  for (const info of infos) {
    if (curX > m.left && curX + info.width > sw - m.right + 0.01) {
      curX = m.left;
      curY += rowHeight + spacing;
      rowHeight = 0;
    }

    const dx = round2(curX - info.minX);
    const dy = round2(curY - info.minY);
    movePart(project, info.partId, dx, dy);

    const fits =
      curX + info.width <= sw - m.right + 0.01 &&
      curY + info.height <= sh - m.top + 0.01;
    if (fits) {
      packedCount++;
    } else {
      overflowPartIds.push(info.partId);
    }

    curX += info.width + spacing;
    rowHeight = Math.max(rowHeight, info.height);
  }

  return { packedCount, overflowPartIds };
}

export function validateSheetBounds(project) {
  const outOfBoundsIds = [];
  const overlaps = [];
  if (!project || !project.sheet || !Array.isArray(project.contours)) {
    return { outOfBoundsIds, overlaps };
  }

  const { width, height } = project.sheet;
  const enforce = project.sheet.enforceSafeSpacing !== false;
  const m = enforce ? getSheetMargins(project.sheet) : { left: 0, right: 0, bottom: 0, top: 0 };
  const spacing = enforce ? Math.max(0, project.sheet.partSpacing ?? 0) : 0;

  const partIds = [];
  const seenParts = new Set();

  for (const c of project.contours) {
    if (c.enabled === false || !c.segments || c.segments.length === 0) continue;
    const bb = contourBBox(c.segments);
    if (
      bb.minX < m.left - 0.05 ||
      bb.minY < m.bottom - 0.05 ||
      bb.maxX > width - m.right + 0.05 ||
      bb.maxY > height - m.top + 0.05
    ) {
      outOfBoundsIds.push(c.id);
    }
    if (c.partId && !seenParts.has(c.partId)) {
      seenParts.add(c.partId);
      partIds.push(c.partId);
    }
  }

  const partGeoms = partIds.map((id) => buildPartGeometry(project, id)).filter(Boolean);
  for (let i = 0; i < partGeoms.length; i++) {
    for (let j = i + 1; j < partGeoms.length; j++) {
      if (partsCollideAt(partGeoms[i], 0, 0, partGeoms[j], spacing)) {
        overlaps.push([partGeoms[i].partId, partGeoms[j].partId]);
      }
    }
  }

  return { outOfBoundsIds, overlaps };
}

export function addBridge(contour, segIndex, t, width = 3.0) {
  if (!contour || !contour.segments || contour.segments.length === 0) return null;
  const idx = clamp(Math.floor(segIndex), 0, contour.segments.length - 1);
  const tt = clamp(t, 0.02, 0.98);
  const pt = pointAtSegment(contour.segments[idx], tt);
  const bridge = {
    id: nextId('br'),
    segIndex: idx,
    t: tt,
    width: Math.max(0.5, Number(width) || 3.0),
    x: pt.x,
    y: pt.y
  };
  if (!Array.isArray(contour.bridges)) contour.bridges = [];
  contour.bridges.push(bridge);
  return bridge;
}

export function removeBridge(contour, bridgeId) {
  if (!contour || !Array.isArray(contour.bridges)) return false;
  const idx = contour.bridges.findIndex((b) => b.id === bridgeId);
  if (idx === -1) return false;
  contour.bridges.splice(idx, 1);
  return true;
}

export function clearBridges(contour) {
  if (!contour) return;
  contour.bridges = [];
}

export function autoAddBridges(contour, { mode = 'count', count = 2, spacing = 150, width = 3.0 } = {}) {
  if (!contour || !contour.segments || contour.segments.length === 0) return [];
  contour.bridges = [];
  const totalLen = contourPerimeter(contour.segments);
  if (totalLen <= 1) return [];

  const n = mode === 'spacing'
    ? Math.max(1, Math.floor(totalLen / Math.max(10, spacing || 150)))
    : Math.max(1, Math.floor(count || 2));

  const lens = contour.segments.map((s) => segmentLength(s));
  for (let k = 0; k < n; k++) {
    const targetS = ((k + 0.5) / n) * totalLen;
    let acc = 0;
    for (let i = 0; i < contour.segments.length; i++) {
      const l = lens[i];
      if (acc + l >= targetS || i === contour.segments.length - 1) {
        const localT = l > 1e-6 ? clamp((targetS - acc) / l, 0.05, 0.95) : 0.5;
        addBridge(contour, i, localT, width);
        break;
      }
      acc += l;
    }
  }
  return contour.bridges;
}

export function createChain(project, contourIds, links = []) {
  if (!project || !Array.isArray(contourIds) || contourIds.length < 2) return null;
  if (!Array.isArray(project.chains)) project.chains = [];
  const idSet = new Set(contourIds);
  for (const ch of project.chains) {
    ch.contourIds = ch.contourIds.filter((id) => !idSet.has(id));
    if (Array.isArray(ch.links)) ch.links = [];
  }
  project.chains = project.chains.filter((ch) => ch.contourIds.length >= 2);
  const normalizedLinks = [];
  for (let i = 0; i < contourIds.length - 1; i++) {
    const raw = Array.isArray(links?.[i]) ? links[i] : [];
    normalizedLinks.push(
      raw
        .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
        .map((p) => ({ x: round2(p.x), y: round2(p.y) }))
    );
  }
  const chain = {
    id: nextId('chn'),
    contourIds: [...contourIds],
    links: normalizedLinks
  };
  project.chains.push(chain);
  return chain;
}

export function removeChain(project, chainId) {
  if (!project || !Array.isArray(project.chains)) return false;
  const idx = project.chains.findIndex((ch) => ch.id === chainId);
  if (idx === -1) return false;
  project.chains.splice(idx, 1);
  return true;
}

export function unlinkContourFromChain(project, contourId) {
  if (!project || !Array.isArray(project.chains)) return false;
  let changed = false;
  for (const ch of project.chains) {
    const before = ch.contourIds.length;
    ch.contourIds = ch.contourIds.filter((id) => id !== contourId);
    if (ch.contourIds.length !== before) {
      changed = true;
      if (Array.isArray(ch.links)) ch.links = [];
    }
  }
  project.chains = project.chains.filter((ch) => ch.contourIds.length >= 2);
  return changed;
}

/**
 * Detects collinear overlapping outer contour edges within tolerance and removes the duplicate
 * shared cut segment on the second contour (snapping part B flush if gap > 0).
 */
export function applyCommonLineCut(project, tolerance = 0.5) {
  if (!project || !Array.isArray(project.contours)) return { mergedCount: 0, pairs: [] };
  const outers = project.contours.filter((c) => c.enabled !== false && !c.isHole && c.isClosed && c.segments.length > 0);
  const pairs = [];
  const consumedContours = new Set();

  for (let i = 0; i < outers.length; i++) {
    const cA = outers[i];
    for (let j = i + 1; j < outers.length; j++) {
      const cB = outers[j];
      if (cA.partId === cB.partId || consumedContours.has(cB.id)) continue;

      let match = null;
      for (let saIdx = 0; saIdx < cA.segments.length && !match; saIdx++) {
        const sA = cA.segments[saIdx];
        if (sA.type !== 'line') continue;
        const lenA = segmentLength(sA);
        if (lenA < 1.0) continue;
        const ux = (sA.x2 - sA.x1) / lenA;
        const uy = (sA.y2 - sA.y1) / lenA;
        const nx = -uy;
        const ny = ux;

        for (let sbIdx = 0; sbIdx < cB.segments.length; sbIdx++) {
          const sB = cB.segments[sbIdx];
          if (sB.type !== 'line') continue;
          const lenB = segmentLength(sB);
          if (lenB < 1.0) continue;
          const vx = (sB.x2 - sB.x1) / lenB;
          const vy = (sB.y2 - sB.y1) / lenB;

          const dot = ux * vx + uy * vy;
          if (Math.abs(dot) < 0.998) continue;

          // Signed perpendicular offset from A to B
          const d1 = (sB.x1 - sA.x1) * nx + (sB.y1 - sA.y1) * ny;
          const d2 = (sB.x2 - sA.x1) * nx + (sB.y2 - sA.y1) * ny;
          if (Math.abs(d1) > tolerance || Math.abs(d2) > tolerance) continue;

          // Project sB onto line A's parameter [0, lenA]
          const p1 = (sB.x1 - sA.x1) * ux + (sB.y1 - sA.y1) * uy;
          const p2 = (sB.x2 - sA.x1) * ux + (sB.y2 - sA.y1) * uy;
          const bMin = Math.min(p1, p2);
          const bMax = Math.max(p1, p2);
          const ovStart = Math.max(0, bMin);
          const ovEnd = Math.min(lenA, bMax);

          if (ovEnd - ovStart > 1.0) {
            match = { saIdx, sbIdx, nx, ny, perpDist: (d1 + d2) * 0.5, ovStart, ovEnd, lenB, p1, p2 };
            break;
          }
        }
      }

      if (!match) continue;

      // Snap part B flush onto A's edge
      if (Math.abs(match.perpDist) > 1e-4) {
        movePart(project, cB.partId, -match.nx * match.perpDist, -match.ny * match.perpDist);
      }

      // Remove shared segment (or overlapped sub-part) from cB
      const sb = cB.segments[match.sbIdx];
      const coverRatio = (match.ovEnd - match.ovStart) / match.lenB;
      if (coverRatio >= 0.98) {
        const before = cB.segments.slice(0, match.sbIdx);
        const after = cB.segments.slice(match.sbIdx + 1);
        cB.segments = [...after, ...before];
      } else {
        // Split sb at overlap interval in sb's own [0..1] parameter
        const lo = Math.min(match.p1, match.p2);
        const span = Math.abs(match.p2 - match.p1) || 1;
        let tA = clamp((match.ovStart - lo) / span, 0, 1);
        let tB = clamp((match.ovEnd - lo) / span, 0, 1);
        if (match.p1 > match.p2) {
          const origTA = tA;
          tA = 1 - tB;
          tB = 1 - origTA;
        }
        const [head] = tA > 0.02 ? splitSegmentAt(sb, tA) : [null];
        const [, tail] = tB < 0.98 ? splitSegmentAt(sb, tB) : [null, null];
        const before = cB.segments.slice(0, match.sbIdx);
        const after = cB.segments.slice(match.sbIdx + 1);
        const nextSegs = [];
        if (tail) nextSegs.push(tail);
        nextSegs.push(...after, ...before);
        if (head) nextSegs.push(head);
        cB.segments = nextSegs;
      }

      cB.isClosed = false;
      cB.pierceSegIndex = 0;
      cB.pierceT = 0;
      cB.rawLeadInSegments = null;
      cB.rawLeadOutSegments = null;
      cB.leadIn = { ...cB.leadIn, overcut: 0 };
      consumedContours.add(cB.id);
      pairs.push([cA.id, cB.id]);
    }
  }

  return { mergedCount: pairs.length, pairs };
}

function getContourStartEnd(contour) {
  const ordered = getOrderedContourSegments(contour);
  if (ordered.length === 0) return { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } };
  const leadIn = buildLeadInSegments(contour);
  const leadOut = buildLeadOutSegments(contour);
  const start = leadIn.length > 0 ? { x: leadIn[0].x1, y: leadIn[0].y1 } : { x: ordered[0].x1, y: ordered[0].y1 };
  const end = leadOut.length > 0
    ? { x: leadOut[leadOut.length - 1].x2, y: leadOut[leadOut.length - 1].y2 }
    : { x: ordered[ordered.length - 1].x2, y: ordered[ordered.length - 1].y2 };
  return { start, end };
}

/**
 * Optimizes cut order via nearest-neighbor heuristic while guaranteeing every part's holes
 * are cut before its outer contour.
 */
export function optimizeCutOrder(project) {
  if (!project || !Array.isArray(project.contours) || project.contours.length === 0) return [];

  const remaining = new Set(project.contours.map((c) => c.id));
  const byId = new Map(project.contours.map((c) => [c.id, c]));
  const result = [];
  let curX = 0;
  let curY = 0;

  while (remaining.size > 0) {
    // Determine which outer contours still have uncut holes in the same partId
    const partsWithUncutHoles = new Set();
    for (const id of remaining) {
      const c = byId.get(id);
      if (c.isHole) partsWithUncutHoles.add(c.partId);
    }

    let bestId = null;
    let bestDist = Infinity;
    for (const id of remaining) {
      const c = byId.get(id);
      if (!c.isHole && partsWithUncutHoles.has(c.partId)) continue;
      const { start } = getContourStartEnd(c);
      const d = dist(curX, curY, start.x, start.y);
      if (d < bestDist) {
        bestDist = d;
        bestId = id;
      }
    }

    // Fallback if cycle/edge case
    if (!bestId) {
      bestId = remaining.values().next().value;
    }

    const chosen = byId.get(bestId);
    remaining.delete(bestId);
    result.push(chosen);
    const { end } = getContourStartEnd(chosen);
    curX = end.x;
    curY = end.y;
  }

  result.forEach((c, i) => {
    c.cutOrder = i;
  });
  project.contours = result;
  return result;
}

export function reorderContour(project, contourId, direction) {
  if (!project || !Array.isArray(project.contours)) return false;
  const idx = project.contours.findIndex((c) => c.id === contourId);
  if (idx === -1) return false;

  let targetIdx = idx;
  if (direction === 'up' || direction === -1) targetIdx = Math.max(0, idx - 1);
  else if (direction === 'down' || direction === 1) targetIdx = Math.min(project.contours.length - 1, idx + 1);
  else if (direction === 'top') targetIdx = 0;
  else if (direction === 'bottom') targetIdx = project.contours.length - 1;

  if (targetIdx === idx) return false;
  const [item] = project.contours.splice(idx, 1);
  project.contours.splice(targetIdx, 0, item);
  project.contours.forEach((c, i) => {
    c.cutOrder = i;
  });
  return true;
}

export function computeProjectStats(project) {
  if (!project || !Array.isArray(project.contours)) {
    return {
      cutLengthMm: 0,
      rapidLengthMm: 0,
      pierceCount: 0,
      holeCount: 0,
      outerCount: 0,
      estimatedTimeSec: 0,
      sheetUsagePct: 0,
      outOfBoundsIds: []
    };
  }

  const sheet = project.sheet || { width: 3000, height: 1500, cutSpeed: 1800, rapidSpeed: 12000, pierceTimeSec: 0.6 };
  const enabled = project.contours.filter((c) => c.enabled !== false && c.segments && c.segments.length > 0);
  const byId = new Map(enabled.map((c) => [c.id, c]));

  // Map contourId -> chain
  const chainOfContour = new Map();
  if (Array.isArray(project.chains)) {
    for (const ch of project.chains) {
      const activeIds = ch.contourIds.filter((id) => byId.has(id));
      if (activeIds.length >= 2) {
        for (const id of activeIds) chainOfContour.set(id, { ...ch, contourIds: activeIds });
      }
    }
  }

  let cutLengthMm = 0;
  let rapidLengthMm = 0;
  let pierceCount = 0;
  let holeCount = 0;
  let outerCount = 0;
  let curX = 0;
  let curY = 0;
  let usedArea = 0;

  const visited = new Set();

  const processSingleContour = (c, isChainContinue, prevExit, waypoints = []) => {
    if (c.isHole) holeCount++;
    else {
      outerCount++;
      const bb = contourBBox(c.segments);
      usedArea += bb.width * bb.height;
    }

    const leadIn = buildLeadInSegments(c);
    const ordered = getOrderedContourSegments(c);
    const spans = applyBridgesToSegments(ordered, c.bridges);
    const overcut = buildOvercutSegments(c);
    const leadOut = buildLeadOutSegments(c);

    const firstSpan = spans[0] || [];
    const entryPt = leadIn.length > 0
      ? { x: leadIn[0].x1, y: leadIn[0].y1 }
      : (firstSpan.length > 0 ? { x: firstSpan[0].x1, y: firstSpan[0].y1 } : { x: curX, y: curY });

    if (isChainContinue && prevExit) {
      // Straight/polyline G1 cut bridge keeps torch ON
      let bx = prevExit.x;
      let by = prevExit.y;
      for (const wp of waypoints) {
        cutLengthMm += dist(bx, by, wp.x, wp.y);
        bx = wp.x;
        by = wp.y;
      }
      cutLengthMm += dist(bx, by, entryPt.x, entryPt.y);
    } else {
      rapidLengthMm += dist(curX, curY, entryPt.x, entryPt.y);
      pierceCount += 1;
    }

    for (const s of leadIn) cutLengthMm += segmentLength(s);
    for (let si = 0; si < spans.length; si++) {
      const span = spans[si];
      if (si > 0 && span.length > 0) {
        const prevSpan = spans[si - 1];
        const prevEnd = prevSpan[prevSpan.length - 1];
        rapidLengthMm += dist(prevEnd.x2, prevEnd.y2, span[0].x1, span[0].y1);
        pierceCount += 1;
      }
      for (const s of span) cutLengthMm += segmentLength(s);
    }
    for (const s of overcut) cutLengthMm += segmentLength(s);
    for (const s of leadOut) cutLengthMm += segmentLength(s);

    let exitPt = entryPt;
    if (leadOut.length > 0) {
      exitPt = { x: leadOut[leadOut.length - 1].x2, y: leadOut[leadOut.length - 1].y2 };
    } else if (overcut.length > 0) {
      exitPt = { x: overcut[overcut.length - 1].x2, y: overcut[overcut.length - 1].y2 };
    } else if (spans.length > 0) {
      const lastSp = spans[spans.length - 1];
      exitPt = { x: lastSp[lastSp.length - 1].x2, y: lastSp[lastSp.length - 1].y2 };
    }
    curX = exitPt.x;
    curY = exitPt.y;
    return exitPt;
  };

  const hasOuterChain = [...chainOfContour.values()].some((ch) =>
    ch.contourIds.some((id) => {
      const m = byId.get(id);
      return m && !m.isHole;
    })
  );
  const orderedEnabled = hasOuterChain
    ? [
        ...enabled.filter((c) => c.isHole && !chainOfContour.has(c.id)),
        ...enabled.filter((c) => !(c.isHole && !chainOfContour.has(c.id)))
      ]
    : enabled;

  for (const c of orderedEnabled) {
    if (visited.has(c.id)) continue;
    const chain = chainOfContour.get(c.id);
    if (chain) {
      let prevExit = null;
      for (let i = 0; i < chain.contourIds.length; i++) {
        const member = byId.get(chain.contourIds[i]);
        if (!member || visited.has(member.id)) continue;
        visited.add(member.id);
        const wps = i > 0 && Array.isArray(chain.links?.[i - 1]) ? chain.links[i - 1] : [];
        prevExit = processSingleContour(member, i > 0, prevExit, wps);
      }
    } else {
      visited.add(c.id);
      processSingleContour(c, false, null);
    }
  }

  // Return to origin G0 X0 Y0
  if (enabled.length > 0) {
    rapidLengthMm += dist(curX, curY, 0, 0);
  }

  const cutSpeedMmPerSec = Math.max(1, (sheet.cutSpeed || 1800) / 60);
  const rapidSpeedMmPerSec = Math.max(1, (sheet.rapidSpeed || 12000) / 60);
  const pierceSec = sheet.pierceTimeSec ?? 0.6;
  const estimatedTimeSec = cutLengthMm / cutSpeedMmPerSec + rapidLengthMm / rapidSpeedMmPerSec + pierceCount * pierceSec;
  const sheetArea = Math.max(1, (sheet.width || 3000) * (sheet.height || 1500));
  const sheetUsagePct = clamp((usedArea / sheetArea) * 100, 0, 100);
  const { outOfBoundsIds, overlaps } = validateSheetBounds(project);

  return {
    cutLengthMm: round2(cutLengthMm),
    rapidLengthMm: round2(rapidLengthMm),
    pierceCount,
    holeCount,
    outerCount,
    estimatedTimeSec: round2(estimatedTimeSec),
    sheetUsagePct: round2(sheetUsagePct),
    outOfBoundsIds,
    overlaps
  };
}

export function hitTestContour(project, x, y, maxDist = 10) {
  if (!project || !Array.isArray(project.contours)) return null;
  let best = null;
  for (const contour of project.contours) {
    if (!contour.segments || contour.segments.length === 0) continue;
    for (let i = 0; i < contour.segments.length; i++) {
      const hit = closestPointOnSegment(x, y, contour.segments[i]);
      if (hit.dist <= maxDist && (!best || hit.dist < best.dist)) {
        best = {
          contour,
          segIndex: i,
          t: hit.t,
          x: hit.x,
          y: hit.y,
          dist: hit.dist
        };
      }
    }
  }
  return best;
}
