import {
  createContour,
  createProject,
  createDefaultLeadIn,
  createDefaultLeadOut,
  contourSignedArea,
  contourBBox,
  contourToPolyline,
  pointInPolygon,
  segmentLength,
  pointAtSegment,
  tangentAtSegment,
  reverseSegments,
  dist
} from './model.js';

const CHAIN_TOL = 0.25;
const CLOSE_TOL = 0.5;

function bulgeToSegment(p1, p2, bulge) {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6) return null;

  if (!bulge || Math.abs(bulge) < 1e-6) {
    return { type: 'line', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }

  const k = (1 - bulge * bulge) / (2 * bulge);
  const cx = (p1.x + p2.x) * 0.5 - (dy * k) * 0.5;
  const cy = (p1.y + p2.y) * 0.5 + (dx * k) * 0.5;
  const r = Math.hypot(p1.x - cx, p1.y - cy);
  if (r < 1e-6) {
    return { type: 'line', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }
  return {
    type: 'arc',
    x1: p1.x,
    y1: p1.y,
    x2: p2.x,
    y2: p2.y,
    cx,
    cy,
    r,
    ccw: bulge > 0,
    fullCircle: false
  };
}

function polylineVerticesToSegments(vertices, closedFlag) {
  if (!vertices || vertices.length < 2) return [];
  const segs = [];
  for (let i = 0; i < vertices.length - 1; i++) {
    const seg = bulgeToSegment(vertices[i], vertices[i + 1], vertices[i].bulge || 0);
    if (seg) segs.push(seg);
  }
  if (closedFlag) {
    const last = vertices[vertices.length - 1];
    const first = vertices[0];
    if (dist(last.x, last.y, first.x, first.y) > 1e-5) {
      const seg = bulgeToSegment(last, first, last.bulge || 0);
      if (seg) segs.push(seg);
    }
  }
  return segs;
}

function getInteriorTestPoint(segments, poly, area) {
  const bbox = contourBBox(segments);
  if (poly.length >= 3 && pointInPolygon(bbox.cx, bbox.cy, poly)) {
    return { x: bbox.cx, y: bbox.cy };
  }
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

function snapSegmentStart(seg, x, y) {
  if (seg.type === 'line') {
    return { ...seg, x1: x, y1: y };
  }
  return { ...seg, x1: x, y1: y };
}

function snapSegmentEnd(seg, x, y) {
  if (seg.type === 'line') {
    return { ...seg, x2: x, y2: y };
  }
  return { ...seg, x2: x, y2: y };
}

/**
 * Chains open segment units (single LINE/ARC or intact multi-segment SPLINE/POLYLINE)
 * strictly by their endpoints within CHAIN_TOL into closed loops or open paths.
 */
function chainSegments(openUnits) {
  const units = openUnits.map((u) => {
    const segs = Array.isArray(u.segments) ? u.segments : [u];
    return {
      segments: segs.map((s) => ({ ...s })),
      x1: segs[0].x1,
      y1: segs[0].y1,
      x2: segs[segs.length - 1].x2,
      y2: segs[segs.length - 1].y2
    };
  });
  const used = new Array(units.length).fill(false);
  const paths = [];

  for (let startIdx = 0; startIdx < units.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = true;
    const chain = units[startIdx].segments.map((s) => ({ ...s }));

    let extended = true;
    while (extended) {
      extended = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];

      // If already closed, stop extending
      if (chain.length >= 2 && dist(head.x1, head.y1, tail.x2, tail.y2) <= CHAIN_TOL) {
        break;
      }

      // Try extending tail
      let bestIdx = -1;
      let bestDist = CHAIN_TOL;
      let bestReverse = false;
      for (let i = 0; i < units.length; i++) {
        if (used[i]) continue;
        const u = units[i];
        const dStart = dist(tail.x2, tail.y2, u.x1, u.y1);
        if (dStart <= bestDist) {
          bestDist = dStart;
          bestIdx = i;
          bestReverse = false;
        }
        const dEnd = dist(tail.x2, tail.y2, u.x2, u.y2);
        if (dEnd <= bestDist) {
          bestDist = dEnd;
          bestIdx = i;
          bestReverse = true;
        }
      }

      if (bestIdx !== -1) {
        used[bestIdx] = true;
        const nextSegs = bestReverse
          ? reverseSegments(units[bestIdx].segments)
          : units[bestIdx].segments.map((s) => ({ ...s }));
        if (bestDist > 1e-6 && bestDist <= CHAIN_TOL) {
          nextSegs[0] = snapSegmentStart(nextSegs[0], tail.x2, tail.y2);
        }
        chain.push(...nextSegs);
        extended = true;
        continue;
      }

      // Try prepending before head
      bestIdx = -1;
      bestDist = CHAIN_TOL;
      bestReverse = false;
      for (let i = 0; i < units.length; i++) {
        if (used[i]) continue;
        const u = units[i];
        const dEnd = dist(head.x1, head.y1, u.x2, u.y2);
        if (dEnd <= bestDist) {
          bestDist = dEnd;
          bestIdx = i;
          bestReverse = false;
        }
        const dStart = dist(head.x1, head.y1, u.x1, u.y1);
        if (dStart <= bestDist) {
          bestDist = dStart;
          bestIdx = i;
          bestReverse = true;
        }
      }

      if (bestIdx !== -1) {
        used[bestIdx] = true;
        const prevSegs = bestReverse
          ? reverseSegments(units[bestIdx].segments)
          : units[bestIdx].segments.map((s) => ({ ...s }));
        if (bestDist > 1e-6 && bestDist <= CHAIN_TOL) {
          const lastIdx = prevSegs.length - 1;
          prevSegs[lastIdx] = snapSegmentEnd(prevSegs[lastIdx], head.x1, head.y1);
        }
        chain.unshift(...prevSegs);
        extended = true;
      }
    }

    const first = chain[0];
    const last = chain[chain.length - 1];
    const gap = dist(first.x1, first.y1, last.x2, last.y2);
    const hasArc = chain.some((s) => s.type === 'arc');
    const isClosed =
      gap <= CLOSE_TOL &&
      (chain.length >= 3 || (chain.length === 2 && hasArc) || Math.abs(contourSignedArea(chain)) > 0.05);

    if (isClosed && gap > 1e-6) {
      chain[chain.length - 1] = snapSegmentEnd(last, first.x1, first.y1);
    }

    paths.push({ segments: chain, isClosed });
  }

  return paths;
}

function evaluateBSpline(degree, knots, controlPoints, weights, closed, sampleCount) {
  const n = controlPoints.length - 1;
  if (n < 1) return [];
  const p = Math.max(1, Math.min(degree || 3, n));

  let k = knots && knots.length >= n + p + 2 ? knots : null;
  if (!k) {
    // Build clamped uniform knot vector
    const m = n + p + 1;
    k = [];
    for (let i = 0; i <= m; i++) {
      if (i <= p) k.push(0);
      else if (i >= m - p) k.push(n - p + 1);
      else k.push(i - p);
    }
  }

  const uMin = k[p];
  const uMax = k[k.length - 1 - p];
  if (!(uMax > uMin)) return controlPoints.map((pt) => ({ x: pt.x, y: pt.y }));

  const uTol = 1e-7 * Math.max(1, Math.abs(uMax - uMin));
  const hasWeights = Array.isArray(weights) && weights.length === controlPoints.length;
  const evalAt = (uRaw) => {
    const u = Math.max(uMin, Math.min(uMax, uRaw));
    const N = new Array(n + 1).fill(0);
    if (u >= uMax - uTol) {
      for (let i = n; i >= 0; i--) {
        if (k[i] < k[i + 1] && u <= k[i + 1] + uTol) {
          N[i] = 1;
          break;
        }
      }
    } else {
      for (let i = 0; i <= n; i++) {
        if (u >= k[i] && u < k[i + 1]) {
          N[i] = 1;
          break;
        }
      }
    }
    for (let d = 1; d <= p; d++) {
      for (let i = 0; i <= n; i++) {
        const denom1 = k[i + d] - k[i];
        const denom2 = k[i + d + 1] - k[i + 1];
        const t1 = denom1 > 1e-12 ? ((u - k[i]) / denom1) * N[i] : 0;
        const t2 = denom2 > 1e-12 && i + 1 <= n ? ((k[i + d + 1] - u) / denom2) * N[i + 1] : 0;
        N[i] = t1 + t2;
      }
    }
    let sx = 0, sy = 0, sw = 0;
    for (let i = 0; i <= n; i++) {
      const w = hasWeights ? (weights[i] ?? 1) : 1;
      const nw = N[i] * w;
      sx += controlPoints[i].x * nw;
      sy += controlPoints[i].y * nw;
      sw += nw;
    }
    if (sw > 1e-12) return { x: sx / sw, y: sy / sw };
    return u >= (uMin + uMax) * 0.5
      ? { x: controlPoints[n].x, y: controlPoints[n].y }
      : { x: controlPoints[0].x, y: controlPoints[0].y };
  };

  const pts = [];
  const steps = Math.max(16, sampleCount);
  for (let s = 0; s <= steps; s++) {
    const u = uMin + ((uMax - uMin) * s) / steps;
    pts.push(evalAt(u));
  }
  if (closed && pts.length > 2) {
    const gap = dist(pts[0].x, pts[0].y, pts[pts.length - 1].x, pts[pts.length - 1].y);
    if (gap > 1e-4 && gap <= 1.0) {
      pts.push({ x: pts[0].x, y: pts[0].y });
    }
  }
  return pts;
}

function pointsToLineSegments(pts) {
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    if (dist(pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) > 1e-5) {
      segs.push({ type: 'line', x1: pts[i].x, y1: pts[i].y, x2: pts[i + 1].x, y2: pts[i + 1].y });
    }
  }
  return segs;
}

function transformSeg(seg, tx, ty, sx, sy, rotRad) {
  const xform = (x, y) => {
    const lx = x * sx;
    const ly = y * sy;
    const cos = Math.cos(rotRad);
    const sin = Math.sin(rotRad);
    return {
      x: tx + lx * cos - ly * sin,
      y: ty + lx * sin + ly * cos
    };
  };
  const p1 = xform(seg.x1, seg.y1);
  const p2 = xform(seg.x2, seg.y2);
  if (seg.type === 'line') {
    return { type: 'line', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y };
  }
  const pc = xform(seg.cx, seg.cy);
  const flip = (sx * sy) < 0;
  return {
    ...seg,
    x1: p1.x,
    y1: p1.y,
    x2: p2.x,
    y2: p2.y,
    cx: pc.x,
    cy: pc.y,
    r: seg.r * Math.abs(sx),
    ccw: flip ? !seg.ccw : seg.ccw
  };
}

function parseDxfSectionEntities(pairs, startIdx, endIdx) {
  const entities = [];
  let current = null;
  for (let i = startIdx; i < endIdx; i++) {
    const [code, value] = pairs[i];
    if (code === 0) {
      if (current) entities.push(current);
      current = { type: value.toUpperCase(), pairs: [] };
    } else if (current) {
      current.pairs.push([code, value]);
    }
  }
  if (current) entities.push(current);
  return entities;
}

/**
 * Parses an ASCII DXF file into a canonical Project with G41 winding normalization.
 * @param {string} content
 * @param {string} [filename='import.dxf']
 */
export function parseDXF(content, filename = 'import.dxf') {
  const rawLines = String(content || '').split(/\r?\n/);
  const pairs = [];
  for (let i = 0; i + 1 < rawLines.length; i += 2) {
    const code = parseInt(rawLines[i].trim(), 10);
    if (Number.isNaN(code)) continue;
    const value = rawLines[i + 1].trim();
    pairs.push([code, value]);
  }

  // Locate BLOCKS and ENTITIES sections
  const blocks = new Map();
  let startPair = 0;
  let endPair = pairs.length;
  let foundEntities = false;

  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i][0] === 0 && pairs[i][1].toUpperCase() === 'SECTION' && i + 1 < pairs.length && pairs[i + 1][0] === 2) {
      const secName = pairs[i + 1][1].toUpperCase();
      let secEnd = pairs.length;
      for (let j = i + 2; j < pairs.length; j++) {
        if (pairs[j][0] === 0 && pairs[j][1].toUpperCase() === 'ENDSEC') {
          secEnd = j;
          break;
        }
      }
      if (secName === 'BLOCKS') {
        const blockEnts = parseDxfSectionEntities(pairs, i + 2, secEnd);
        let curBlock = null;
        for (const be of blockEnts) {
          if (be.type === 'BLOCK') {
            let bName = '';
            let bx = 0, by = 0;
            for (const [c, v] of be.pairs) {
              if (c === 2) bName = v;
              else if (c === 10) bx = parseFloat(v) || 0;
              else if (c === 20) by = parseFloat(v) || 0;
            }
            curBlock = { name: bName, bx, by, entities: [] };
          } else if (be.type === 'ENDBLK') {
            if (curBlock && curBlock.name) blocks.set(curBlock.name, curBlock);
            curBlock = null;
          } else if (curBlock) {
            curBlock.entities.push(be);
          }
        }
      } else if (secName === 'ENTITIES' && !foundEntities) {
        startPair = i + 2;
        endPair = secEnd;
        foundEntities = true;
      }
      i = secEnd;
    }
  }

  const entities = parseDxfSectionEntities(pairs, startPair, endPair);
  const directLoops = []; // { segments, isClosed }
  const looseSegs = [];

  const processEntities = (entList, tx = 0, ty = 0, sx = 1, sy = 1, rotRad = 0, depth = 0) => {
    const pushLoop = (segs, isClosed) => {
      const xformed = (tx !== 0 || ty !== 0 || sx !== 1 || sy !== 1 || rotRad !== 0)
        ? segs.map((s) => transformSeg(s, tx, ty, sx, sy, rotRad))
        : segs;
      if (isClosed) {
        directLoops.push({ segments: xformed, isClosed: true });
      } else if (xformed.length > 0) {
        looseSegs.push({ segments: xformed });
      }
    };

    for (let ei = 0; ei < entList.length; ei++) {
      const ent = entList[ei];

      if (ent.type === 'LINE') {
        let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
        for (const [c, v] of ent.pairs) {
          if (c === 10) x1 = parseFloat(v);
          else if (c === 20) y1 = parseFloat(v);
          else if (c === 11) x2 = parseFloat(v);
          else if (c === 21) y2 = parseFloat(v);
        }
        if (dist(x1, y1, x2, y2) > 1e-5) {
          pushLoop([{ type: 'line', x1, y1, x2, y2 }], false);
        }
      } else if (ent.type === 'CIRCLE') {
        let cx = 0, cy = 0, r = 0;
        for (const [c, v] of ent.pairs) {
          if (c === 10) cx = parseFloat(v);
          else if (c === 20) cy = parseFloat(v);
          else if (c === 40) r = parseFloat(v);
        }
        if (r > 1e-4) {
          pushLoop([{
            type: 'arc',
            x1: cx + r,
            y1: cy,
            x2: cx + r,
            y2: cy,
            cx,
            cy,
            r,
            ccw: true,
            fullCircle: true
          }], true);
        }
      } else if (ent.type === 'ARC') {
        let cx = 0, cy = 0, r = 0, a1Deg = 0, a2Deg = 0;
        for (const [c, v] of ent.pairs) {
          if (c === 10) cx = parseFloat(v);
          else if (c === 20) cy = parseFloat(v);
          else if (c === 40) r = parseFloat(v);
          else if (c === 50) a1Deg = parseFloat(v);
          else if (c === 51) a2Deg = parseFloat(v);
        }
        if (r > 1e-4) {
          const a1 = (a1Deg * Math.PI) / 180;
          const a2 = (a2Deg * Math.PI) / 180;
          const x1 = cx + r * Math.cos(a1);
          const y1 = cy + r * Math.sin(a1);
          const x2 = cx + r * Math.cos(a2);
          const y2 = cy + r * Math.sin(a2);
          let sweep = ((a2Deg - a1Deg) % 360 + 360) % 360;
          if (sweep === 0) sweep = 360;
          const isFull = Math.abs(sweep - 360) < 1e-3;
          pushLoop([{
            type: 'arc',
            x1,
            y1,
            x2: isFull ? x1 : x2,
            y2: isFull ? y1 : y2,
            cx,
            cy,
            r,
            ccw: true,
            fullCircle: isFull
          }], isFull);
        }
      } else if (ent.type === 'ELLIPSE') {
        let cx = 0, cy = 0, mx = 1, my = 0, ratio = 1, t1 = 0, t2 = Math.PI * 2;
        for (const [c, v] of ent.pairs) {
          if (c === 10) cx = parseFloat(v);
          else if (c === 20) cy = parseFloat(v);
          else if (c === 11) mx = parseFloat(v);
          else if (c === 21) my = parseFloat(v);
          else if (c === 40) ratio = parseFloat(v);
          else if (c === 41) t1 = parseFloat(v);
          else if (c === 42) t2 = parseFloat(v);
        }
        const rx = Math.hypot(mx, my);
        if (rx > 1e-4 && ratio > 1e-4) {
          const minx = -my * ratio;
          const miny = mx * ratio;
          let sweep = t2 - t1;
          if (sweep <= 0) sweep += Math.PI * 2;
          const isFull = Math.abs(sweep - Math.PI * 2) < 1e-3;
          const steps = Math.max(16, Math.ceil((sweep / (Math.PI * 2)) * 48));
          const pts = [];
          for (let s = 0; s <= steps; s++) {
            const t = t1 + (sweep * s) / steps;
            pts.push({
              x: cx + mx * Math.cos(t) + minx * Math.sin(t),
              y: cy + my * Math.cos(t) + miny * Math.sin(t)
            });
          }
          const segs = pointsToLineSegments(pts);
          if (segs.length > 0) pushLoop(segs, isFull);
        }
      } else if (ent.type === 'SPLINE') {
        let flags = 0, degree = 3;
        const knots = [];
        const ctrl = [];
        const weights = [];
        const fitPts = [];
        let curCtrl = null;
        let curFit = null;
        for (const [c, v] of ent.pairs) {
          if (c === 70) flags = parseInt(v, 10) || 0;
          else if (c === 71) degree = parseInt(v, 10) || 3;
          else if (c === 40) knots.push(parseFloat(v));
          else if (c === 41) weights.push(parseFloat(v));
          else if (c === 10) {
            curCtrl = { x: parseFloat(v), y: 0 };
            ctrl.push(curCtrl);
          } else if (c === 20 && curCtrl) {
            curCtrl.y = parseFloat(v);
          } else if (c === 11) {
            curFit = { x: parseFloat(v), y: 0 };
            fitPts.push(curFit);
          } else if (c === 21 && curFit) {
            curFit.y = parseFloat(v);
          }
        }
        const isFlagClosed = (flags & 1) !== 0;
        let pts = [];
        if (ctrl.length >= 2) {
          pts = evaluateBSpline(degree, knots, ctrl, weights, isFlagClosed, Math.max(24, ctrl.length * 6));
        } else if (fitPts.length >= 2) {
          pts = fitPts;
        }
        const segs = pointsToLineSegments(pts);
        if (segs.length > 0) {
          const first = segs[0];
          const last = segs[segs.length - 1];
          const gap = dist(first.x1, first.y1, last.x2, last.y2);
          const closed = gap <= CHAIN_TOL || (isFlagClosed && gap <= 1.0);
          pushLoop(segs, closed);
        }
      } else if (ent.type === 'LWPOLYLINE') {
        let flags = 0;
        const vertices = [];
        let curV = null;
        for (const [c, v] of ent.pairs) {
          if (c === 70) {
            flags = parseInt(v, 10) || 0;
          } else if (c === 10) {
            curV = { x: parseFloat(v), y: 0, bulge: 0 };
            vertices.push(curV);
          } else if (c === 20 && curV) {
            curV.y = parseFloat(v);
          } else if (c === 42 && curV) {
            curV.bulge = parseFloat(v) || 0;
          }
        }
        const isFlagClosed = (flags & 1) !== 0;
        const segs = polylineVerticesToSegments(vertices, isFlagClosed);
        if (segs.length > 0) {
          const first = segs[0];
          const last = segs[segs.length - 1];
          const closed = isFlagClosed || dist(first.x1, first.y1, last.x2, last.y2) <= CHAIN_TOL;
          pushLoop(segs, closed);
        }
      } else if (ent.type === 'POLYLINE') {
        let flags = 0;
        for (const [c, v] of ent.pairs) {
          if (c === 70) flags = parseInt(v, 10) || 0;
        }
        const vertices = [];
        while (ei + 1 < entList.length) {
          ei++;
          const sub = entList[ei];
          if (sub.type === 'SEQEND') break;
          if (sub.type === 'VERTEX') {
            let vx = 0, vy = 0, bulge = 0;
            for (const [c, v] of sub.pairs) {
              if (c === 10) vx = parseFloat(v);
              else if (c === 20) vy = parseFloat(v);
              else if (c === 42) bulge = parseFloat(v) || 0;
            }
            vertices.push({ x: vx, y: vy, bulge });
          }
        }
        const isFlagClosed = (flags & 1) !== 0;
        const segs = polylineVerticesToSegments(vertices, isFlagClosed);
        if (segs.length > 0) {
          const first = segs[0];
          const last = segs[segs.length - 1];
          const closed = isFlagClosed || dist(first.x1, first.y1, last.x2, last.y2) <= CHAIN_TOL;
          pushLoop(segs, closed);
        }
      } else if (ent.type === 'INSERT' && depth < 6) {
        let bName = '', ix = 0, iy = 0, isx = 1, isy = 1, irot = 0;
        for (const [c, v] of ent.pairs) {
          if (c === 2) bName = v;
          else if (c === 10) ix = parseFloat(v) || 0;
          else if (c === 20) iy = parseFloat(v) || 0;
          else if (c === 41) isx = parseFloat(v) || 1;
          else if (c === 42) isy = parseFloat(v) || 1;
          else if (c === 50) irot = parseFloat(v) || 0;
        }
        const blk = blocks.get(bName);
        if (blk && blk.entities.length > 0) {
          const rad = (irot * Math.PI) / 180;
          const bx = blk.bx || 0;
          const by = blk.by || 0;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const offX = ix - (bx * isx * cos - by * isy * sin);
          const offY = iy - (bx * isx * sin + by * isy * cos);
          processEntities(blk.entities, offX, offY, isx, isy, rad, depth + 1);
        }
      }
    }
  };

  processEntities(entities);

  const chainedPaths = chainSegments(looseSegs);
  const allPaths = [...directLoops, ...chainedPaths];

  const noLeadIn = { type: 'none', length: 0, angle: 90, arcRadius: 0, overcut: 0 };
  const noLeadOut = { type: 'none', length: 0, angle: 90, arcRadius: 0 };
  const contours = allPaths.map((p, idx) =>
    createContour({
      isClosed: p.isClosed,
      isHole: false,
      kerf: p.isClosed ? 'G41' : 'G40',
      feedOverride: 100,
      cutOrder: idx,
      segments: p.segments,
      leadIn: p.isClosed ? undefined : noLeadIn,
      leadOut: p.isClosed ? undefined : noLeadOut,
      rawLeadInSegments: null,
      rawLeadOutSegments: null
    })
  );

  // Classify holes vs outers via containment depth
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
    const isHole = depth % 2 === 1;
    m.contour.isHole = isHole;
    m.containers = containers;

    // Normalize winding for Eckert G41: holes CCW (area > 0), outer contours CW (area < 0)
    if (isHole && m.area < 0) {
      m.contour.segments = reverseSegments(m.contour.segments);
    } else if (!isHole && m.area > 0) {
      m.contour.segments = reverseSegments(m.contour.segments);
    }

    m.contour.name = isHole
      ? (m.contour.circleInfo ? `Otwór Ø${m.contour.circleInfo.diameter}` : 'Otwór')
      : 'Kontur zewnętrzny';
    m.contour.leadIn = createDefaultLeadIn(isHole);
    m.contour.leadOut = createDefaultLeadOut(isHole);
    m.contour.rawLeadInSegments = null;
    m.contour.rawLeadOutSegments = null;
  }

  // Group enclosed holes AND internal open contours under enclosing outer contour's partId
  const partOrderMap = new Map();
  let nextPartRank = 0;
  const outerMetas = [];

  for (const m of closedList) {
    if (!m.contour.isHole) {
      partOrderMap.set(m.contour.partId, nextPartRank++);
      outerMetas.push(m);
    }
  }
  for (const m of closedList) {
    if (!m.contour.isHole || !m.containers || m.containers.length === 0) continue;
    let bestOuter = null;
    for (const c of m.containers) {
      if (!c.contour.isHole && (!bestOuter || c.absArea < bestOuter.absArea)) {
        bestOuter = c;
      }
    }
    if (bestOuter) {
      m.contour.partId = bestOuter.contour.partId;
    }
  }

  let hasUncontainedOpen = false;
  for (const m of closedMeta) {
    if (m.closed || !m.contour.segments?.length) continue;
    const mid = pointAtSegment(m.contour.segments[Math.floor(m.contour.segments.length / 2)], 0.5);
    let bestOuter = null;
    for (const om of outerMetas) {
      if (
        mid.x >= om.bbox.minX - 0.5 &&
        mid.x <= om.bbox.maxX + 0.5 &&
        mid.y >= om.bbox.minY - 0.5 &&
        mid.y <= om.bbox.maxY + 0.5 &&
        pointInPolygon(mid.x, mid.y, om.poly)
      ) {
        if (!bestOuter || om.absArea < bestOuter.absArea) {
          bestOuter = om;
        }
      }
    }
    if (!bestOuter && outerMetas.length === 1) {
      bestOuter = outerMetas[0];
    }
    if (bestOuter) {
      m.contour.partId = bestOuter.contour.partId;
    } else {
      hasUncontainedOpen = true;
    }
  }

  // If the DXF is a "part with open outlines" (open segments outside closed islands, or no closed outer),
  // unify all contours in the DXF under one single partId so "Przesuń detal" always moves the entire part!
  if ((hasUncontainedOpen || outerMetas.length === 0) && contours.length > 0) {
    const sharedPartId = (outerMetas[0]?.contour || contours[0]).partId;
    for (const c of contours) {
      c.partId = sharedPartId;
    }
    partOrderMap.clear();
    partOrderMap.set(sharedPartId, 0);
  }

  // Sort holes & internal open lines before outer contour (grouped by part)
  contours.sort((a, b) => {
    const rankA = partOrderMap.has(a.partId) ? partOrderMap.get(a.partId) : 1e9;
    const rankB = partOrderMap.has(b.partId) ? partOrderMap.get(b.partId) : 1e9;
    if (rankA !== rankB) return rankA - rankB;
    const innerA = a.isHole || !a.isClosed ? 0 : 1;
    const innerB = b.isHole || !b.isClosed ? 0 : 1;
    if (innerA !== innerB) return innerA - innerB;
    return a.cutOrder - b.cutOrder;
  });

  contours.forEach((c, idx) => {
    c.cutOrder = idx;
  });

  const baseName = String(filename || 'import.dxf').split(/[\\/]/).pop();
  return createProject({
    name: baseName,
    contours,
    chains: []
  });
}
