/**
 * Canonical data model and pure 2D CAD/CAM geometry math for cncCUT Pro.
 * Cartesian coordinate system: X right, Y up (millimeters).
 * Arcs: ccw = true -> G3 (counter-clockwise), ccw = false -> G2 (clockwise).
 */

let _idCounter = 1;
export function nextId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${(_idCounter++).toString(36)}`;
}

export function dist(x1, y1, x2, y2) {
  return Math.hypot(x2 - x1, y2 - y1);
}

export function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function round2(v) {
  const r = Math.round((v + Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

export function fmtNum(v) {
  if (!Number.isFinite(v)) return '0';
  const r = round2(v);
  if (r === 0) return '0';
  return Number(r.toFixed(2)).toString();
}

export function createDefaultSheet() {
  return {
    width: 3000,
    height: 1500,
    thickness: 2.0,
    material: 'ST37',
    margin: 10,
    usePerEdgeMargins: false,
    marginLeft: 10,
    marginRight: 10,
    marginBottom: 10,
    marginTop: 10,
    partSpacing: 8,
    enforceSafeSpacing: true,
    kerfWidth: 1.5,
    cutSpeed: 1800,
    rapidSpeed: 12000,
    pierceTimeSec: 0.6
  };
}

export function getSheetMargins(sheet) {
  if (!sheet) return { left: 10, right: 10, bottom: 10, top: 10 };
  const base = Math.max(0, Number.isFinite(sheet.margin) ? sheet.margin : 0);
  if (sheet.usePerEdgeMargins) {
    return {
      left: Math.max(0, Number.isFinite(sheet.marginLeft) ? sheet.marginLeft : base),
      right: Math.max(0, Number.isFinite(sheet.marginRight) ? sheet.marginRight : base),
      bottom: Math.max(0, Number.isFinite(sheet.marginBottom) ? sheet.marginBottom : base),
      top: Math.max(0, Number.isFinite(sheet.marginTop) ? sheet.marginTop : base)
    };
  }
  return { left: base, right: base, bottom: base, top: base };
}

export function createDefaultLeadIn(isHole = false) {
  return {
    type: isHole ? 'arc' : 'linear', // 'none' | 'linear' | 'arc' | 'linear-arc' | 'edge'
    length: isHole ? 5 : 8,
    angle: 90,
    arcRadius: 4,
    overcut: 0
  };
}

export function createDefaultLeadOut(isHole = false) {
  return {
    type: isHole ? 'arc' : 'linear', // 'none' | 'linear' | 'arc'
    length: isHole ? 3 : 4,
    angle: 90,
    arcRadius: 3
  };
}

export function createContour(opts = {}) {
  const isHole = Boolean(opts.isHole);
  const segments = Array.isArray(opts.segments) ? opts.segments : [];
  const circleInfo = opts.circleInfo !== undefined ? opts.circleInfo : detectCircle(segments);
  return {
    id: opts.id || nextId('cnt'),
    partId: opts.partId || nextId('part'),
    templateId: opts.templateId || null,
    partName: opts.partName || null,
    name: opts.name || (isHole ? 'Otwór' : 'Kontur zewnętrzny'),
    isClosed: opts.isClosed !== undefined ? Boolean(opts.isClosed) : true,
    isHole,
    kerf: opts.kerf || 'G41',
    feedOverride: opts.feedOverride !== undefined ? opts.feedOverride : 100,
    cutOrder: opts.cutOrder !== undefined ? opts.cutOrder : 0,
    segments,
    pierceSegIndex: opts.pierceSegIndex !== undefined ? opts.pierceSegIndex : 0,
    pierceT: opts.pierceT !== undefined ? opts.pierceT : 0,
    leadIn: opts.leadIn ? { ...createDefaultLeadIn(isHole), ...opts.leadIn } : createDefaultLeadIn(isHole),
    leadOut: opts.leadOut ? { ...createDefaultLeadOut(isHole), ...opts.leadOut } : createDefaultLeadOut(isHole),
    rawLeadInSegments: opts.rawLeadInSegments !== undefined ? opts.rawLeadInSegments : null,
    rawLeadOutSegments: opts.rawLeadOutSegments !== undefined ? opts.rawLeadOutSegments : null,
    bridges: Array.isArray(opts.bridges) ? opts.bridges : [],
    circleInfo,
    enabled: opts.enabled !== undefined ? Boolean(opts.enabled) : true
  };
}

export function createProject(opts = {}) {
  return {
    name: opts.name || 'Nowy projekt',
    filePath: opts.filePath || null,
    sheet: opts.sheet ? { ...createDefaultSheet(), ...opts.sheet } : createDefaultSheet(),
    contours: Array.isArray(opts.contours) ? opts.contours : [],
    chains: Array.isArray(opts.chains) ? opts.chains : [],
    partLibrary: Array.isArray(opts.partLibrary) ? opts.partLibrary : []
  };
}

/**
 * Signed sweep angle in radians for an arc segment.
 * > 0 for CCW (G3), < 0 for CW (G2).
 */
export function arcSweep(seg) {
  if (!seg || seg.type !== 'arc') return 0;
  if (seg.fullCircle || (dist(seg.x1, seg.y1, seg.x2, seg.y2) < 1e-4 && seg.r > 1e-4)) {
    return seg.ccw ? Math.PI * 2 : -Math.PI * 2;
  }
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  const a2 = Math.atan2(seg.y2 - seg.cy, seg.x2 - seg.cx);
  let delta = a2 - a1;
  if (seg.ccw) {
    while (delta <= 1e-7) delta += Math.PI * 2;
    while (delta > Math.PI * 2 + 1e-7) delta -= Math.PI * 2;
  } else {
    while (delta >= -1e-7) delta -= Math.PI * 2;
    while (delta < -Math.PI * 2 - 1e-7) delta += Math.PI * 2;
  }
  return delta;
}

export function segmentLength(seg) {
  if (!seg) return 0;
  if (seg.type === 'line') {
    return dist(seg.x1, seg.y1, seg.x2, seg.y2);
  }
  if (seg.type === 'arc') {
    return Math.abs(arcSweep(seg)) * (seg.r || dist(seg.x1, seg.y1, seg.cx, seg.cy));
  }
  return 0;
}

export function pointAtSegment(seg, t) {
  const tt = clamp(t, 0, 1);
  if (seg.type === 'line') {
    return {
      x: seg.x1 + (seg.x2 - seg.x1) * tt,
      y: seg.y1 + (seg.y2 - seg.y1) * tt
    };
  }
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  const sweep = arcSweep(seg);
  const a = a1 + sweep * tt;
  return {
    x: seg.cx + seg.r * Math.cos(a),
    y: seg.cy + seg.r * Math.sin(a)
  };
}

export function tangentAtSegment(seg, t) {
  if (seg.type === 'line') {
    const len = dist(seg.x1, seg.y1, seg.x2, seg.y2);
    if (len < 1e-9) return { x: 1, y: 0 };
    return { x: (seg.x2 - seg.x1) / len, y: (seg.y2 - seg.y1) / len };
  }
  const tt = clamp(t, 0, 1);
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  const sweep = arcSweep(seg);
  const a = a1 + sweep * tt;
  const dir = seg.ccw ? 1 : -1;
  return {
    x: -Math.sin(a) * dir,
    y: Math.cos(a) * dir
  };
}

export function splitSegmentAt(seg, t) {
  const tt = clamp(t, 0, 1);
  if (tt <= 1e-6) return [null, { ...seg }];
  if (tt >= 1 - 1e-6) return [{ ...seg }, null];
  const pt = pointAtSegment(seg, tt);
  if (seg.type === 'line') {
    return [
      { type: 'line', x1: seg.x1, y1: seg.y1, x2: pt.x, y2: pt.y },
      { type: 'line', x1: pt.x, y1: pt.y, x2: seg.x2, y2: seg.y2 }
    ];
  }
  return [
    { type: 'arc', x1: seg.x1, y1: seg.y1, x2: pt.x, y2: pt.y, cx: seg.cx, cy: seg.cy, r: seg.r, ccw: seg.ccw, fullCircle: false },
    { type: 'arc', x1: pt.x, y1: pt.y, x2: seg.x2, y2: seg.y2, cx: seg.cx, cy: seg.cy, r: seg.r, ccw: seg.ccw, fullCircle: false }
  ];
}

export function sampleSegment(seg, maxChordError = 0.25) {
  if (!seg) return [];
  if (seg.type === 'line') {
    return [{ x: seg.x1, y: seg.y1 }, { x: seg.x2, y: seg.y2 }];
  }
  const r = seg.r || dist(seg.x1, seg.y1, seg.cx, seg.cy);
  const sweep = arcSweep(seg);
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  let steps = 8;
  if (r > maxChordError && maxChordError > 0) {
    const maxAngle = 2 * Math.acos(clamp(1 - maxChordError / r, -1, 1));
    steps = Math.max(8, Math.ceil(Math.abs(sweep) / Math.max(0.05, maxAngle)));
  }
  steps = clamp(steps, 8, 256);
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = a1 + (sweep * i) / steps;
    pts.push({
      x: i === 0 ? seg.x1 : (i === steps ? seg.x2 : seg.cx + r * Math.cos(a)),
      y: i === 0 ? seg.y1 : (i === steps ? seg.y2 : seg.cy + r * Math.sin(a))
    });
  }
  return pts;
}

export function contourToPolyline(segments, maxChordError = 0.25) {
  const poly = [];
  for (let i = 0; i < segments.length; i++) {
    const pts = sampleSegment(segments[i], maxChordError);
    for (let j = 0; j < pts.length; j++) {
      if (i > 0 && j === 0 && poly.length > 0 && dist(poly[poly.length - 1].x, poly[poly.length - 1].y, pts[j].x, pts[j].y) < 1e-4) {
        continue;
      }
      poly.push(pts[j]);
    }
  }
  return poly;
}

/**
 * Signed area in Cartesian coordinates (positive = CCW, negative = CW).
 */
export function contourSignedArea(segments) {
  const poly = contourToPolyline(segments, 0.2);
  if (poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += (a.x * b.y - b.x * a.y);
  }
  return sum * 0.5;
}

export function contourBBox(segments) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const poly = contourToPolyline(segments, 0.25);
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0, cx: 0, cy: 0 };
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5
  };
}

export function pointInPolygon(x, y, poly) {
  if (!poly || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = ((yi > y) !== (yj > y)) &&
      (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Detects whether a contour's segments form a single circle (fullCircle arc or multi-arc circle).
 * Returns { cx, cy, r, diameter } or null.
 */
export function detectCircle(segments) {
  if (!segments || segments.length === 0) return null;
  if (!segments.every(s => s.type === 'arc')) return null;

  const ref = segments[0];
  if (ref.r <= 1e-3) return null;

  let totalSweep = 0;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (dist(s.cx, s.cy, ref.cx, ref.cy) > 0.15) return null;
    if (Math.abs(s.r - ref.r) > 0.15) return null;
    if (s.ccw !== ref.ccw) return null;
    totalSweep += arcSweep(s);
  }

  if (Math.abs(Math.abs(totalSweep) - Math.PI * 2) > 0.05) return null;
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (!first.fullCircle && dist(first.x1, first.y1, last.x2, last.y2) > 0.15) return null;

  return {
    cx: round2(ref.cx),
    cy: round2(ref.cy),
    r: round2(ref.r),
    diameter: round2(ref.r * 2)
  };
}

export function reverseSegments(segments) {
  const out = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i];
    if (s.type === 'line') {
      out.push({ type: 'line', x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1 });
    } else {
      out.push({
        type: 'arc',
        x1: s.x2,
        y1: s.y2,
        x2: s.x1,
        y2: s.y1,
        cx: s.cx,
        cy: s.cy,
        r: s.r,
        ccw: !s.ccw,
        fullCircle: s.fullCircle
      });
    }
  }
  return out;
}

export function closestPointOnSegment(px, py, seg) {
  if (seg.type === 'line') {
    const dx = seg.x2 - seg.x1;
    const dy = seg.y2 - seg.y1;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 1e-12) {
      t = clamp(((px - seg.x1) * dx + (py - seg.y1) * dy) / lenSq, 0, 1);
    }
    const x = seg.x1 + dx * t;
    const y = seg.y1 + dy * t;
    return { x, y, t, dist: dist(px, py, x, y) };
  }

  // Arc: project angle onto sweep
  const r = seg.r || dist(seg.x1, seg.y1, seg.cx, seg.cy);
  const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
  const sweep = arcSweep(seg);
  const ap = Math.atan2(py - seg.cy, px - seg.cx);

  let rel = ap - a1;
  if (sweep > 0) {
    while (rel < 0) rel += Math.PI * 2;
    while (rel >= Math.PI * 2) rel -= Math.PI * 2;
  } else {
    while (rel > 0) rel -= Math.PI * 2;
    while (rel <= -Math.PI * 2) rel += Math.PI * 2;
  }

  const absSweep = Math.abs(sweep);
  const absRel = Math.abs(rel);

  if (absRel <= absSweep + 1e-6) {
    const t = clamp(absRel / (absSweep || 1), 0, 1);
    const pt = pointAtSegment(seg, t);
    return { x: pt.x, y: pt.y, t, dist: dist(px, py, pt.x, pt.y) };
  }

  const dStart = dist(px, py, seg.x1, seg.y1);
  const dEnd = dist(px, py, seg.x2, seg.y2);
  if (dStart <= dEnd) {
    return { x: seg.x1, y: seg.y1, t: 0, dist: dStart };
  }
  return { x: seg.x2, y: seg.y2, t: 1, dist: dEnd };
}

export function contourPerimeter(segments) {
  let len = 0;
  for (let i = 0; i < segments.length; i++) {
    len += segmentLength(segments[i]);
  }
  return len;
}
