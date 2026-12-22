import { describe, it, expect } from 'vitest';
import { exportNCP } from '../src/core/ncp-exporter.js';
import {
  createContour,
  createProject,
  contourSignedArea,
  contourBBox,
  contourPerimeter,
  dist
} from '../src/core/model.js';
import {
  getOrderedContourSegments,
  buildLeadInSegments,
  buildLeadOutSegments,
  buildOvercutSegments,
  applyBridgesToSegments,
  setPiercePoint,
  reverseContourDirection,
  resizeHole,
  setContourSide,
  batchResizeHoles,
  expandMatchingHolesInPart,
  moveContour,
  moveContours,
  deleteContour,
  movePart,
  rotatePart,
  mirrorPart,
  arrayNestPart,
  validateSheetBounds,
  addBridge,
  removeBridge,
  clearBridges,
  autoAddBridges,
  createChain,
  removeChain,
  unlinkContourFromChain,
  applyCommonLineCut,
  optimizeCutOrder,
  reconcileSafeSpacing,
  reorderContour,
  computeProjectStats,
  hitTestContour,
  createDragConstraintContext,
  resolveSafePartDelta,
  movePartSafe,
  arrayNestPartSafe,
  autoPackParts
} from '../src/core/cam-ops.js';
import { describe, it, expect } from 'vitest';
import { exportNCP } from '../src/core/ncp-exporter.js';

function makeCircleHole(cx, cy, diameter, partId = 'part_1') {
  const r = diameter / 2;
  return createContour({
    partId,
    isHole: true,
    kerf: 'G41',
    segments: [{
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
    }],
    rawLeadInSegments: [{ type: 'line', x1: cx, y1: cy, x2: cx + r, y2: cy }],
    rawLeadOutSegments: [{ type: 'line', x1: cx + r, y1: cy, x2: cx, y2: cy }]
  });
}

function makeRectOuterCW(x0, y0, w, h, partId = 'part_1') {
  return createContour({
    partId,
    isHole: false,
    kerf: 'G41',
    segments: [
      { type: 'line', x1: x0, y1: y0, x2: x0, y2: y0 + h },
      { type: 'line', x1: x0, y1: y0 + h, x2: x0 + w, y2: y0 + h },
      { type: 'line', x1: x0 + w, y1: y0 + h, x2: x0 + w, y2: y0 },
      { type: 'line', x1: x0 + w, y1: y0, x2: x0, y2: y0 }
    ]
  });
}

describe('CAM operations', () => {
  it('resizes single hole and batch resizes matching holes while clearing raw leads', () => {
    const h1 = makeCircleHole(50, 50, 15, 'p1');
    const h2 = makeCircleHole(150, 50, 15.05, 'p1');
    const h3 = makeCircleHole(250, 50, 29, 'p1');
    const outer = makeRectOuterCW(10, 10, 300, 100, 'p1');
    const project = createProject({ contours: [h1, h2, h3, outer] });

    resizeHole(project, h3.id, 32);
    expect(h3.circleInfo.diameter).toBeCloseTo(32, 2);
    expect(h3.rawLeadInSegments).toBeNull();
    expect(h3.rawLeadOutSegments).toBeNull();

    const resizedCount = batchResizeHoles(project, 15, 20, 0.15);
    expect(resizedCount).toBe(2);
    expect(h1.circleInfo.diameter).toBeCloseTo(20, 2);
    expect(h2.circleInfo.diameter).toBeCloseTo(20, 2);
    expect(h3.circleInfo.diameter).toBeCloseTo(32, 2);
  });

  it('builds all lead-in/out types on waste side and clamps inside circular holes', () => {
    const hole = makeCircleHole(100, 100, 10, 'p1'); // radius = 5
    hole.rawLeadInSegments = null;
    hole.rawLeadOutSegments = null;

    for (const type of ['none', 'linear', 'arc', 'linear-arc', 'edge']) {
      hole.leadIn = { type, length: 12, angle: 90, arcRadius: 8, overcut: 0 };
      const segs = buildLeadInSegments(hole);
      if (type === 'none') {
        expect(segs).toHaveLength(0);
      } else {
        expect(segs.length).toBeGreaterThan(0);
        const pierce = segs[0];
        // Pierce must stay inside the hole (radius 5) and never cross past center
        expect(dist(pierce.x1, pierce.y1, 100, 100)).toBeLessThan(5);
        expect(pierce.x1).toBeGreaterThanOrEqual(100 - 0.5);
      }
    }

    const outer = makeRectOuterCW(100, 100, 100, 80, 'p1');
    for (const type of ['linear', 'arc', 'linear-arc']) {
      outer.leadIn = { type, length: 8, angle: 90, arcRadius: 4, overcut: 3 };
      const li = buildLeadInSegments(outer);
      expect(li.length).toBeGreaterThan(0);
      // Outer CW contour starts at (100, 100) going up -> waste side is outside (-X or -Y tangential corner extension)
      expect(li[0].x1 < 100 || li[0].y1 < 100).toBe(true);
      expect(li[0].x1 <= 100.001 && li[0].y1 <= 100.001).toBe(true);

      const oc = buildOvercutSegments(outer);
      expect(contourPerimeter(oc)).toBeCloseTo(3, 2);

      outer.leadOut = { type: 'linear', length: 4, angle: 90, arcRadius: 3 };
      const lo = buildLeadOutSegments(outer);
      expect(lo).toHaveLength(1);
    }
  });

  it('moves pierce point and reverses contour direction', () => {
    const outer = makeRectOuterCW(0, 0, 100, 50);
    outer.rawLeadInSegments = [{ type: 'line', x1: -5, y1: 0, x2: 0, y2: 0 }];

    setPiercePoint(outer, 1, 0.5);
    expect(outer.rawLeadInSegments).toBeNull();
    const ordered = getOrderedContourSegments(outer);
    expect(ordered[0].x1).toBeCloseTo(50, 2);
    expect(ordered[0].y1).toBeCloseTo(50, 2);
    expect(ordered[ordered.length - 1].x2).toBeCloseTo(50, 2);
    expect(ordered[ordered.length - 1].y2).toBeCloseTo(50, 2);

    const areaBefore = contourSignedArea(outer.segments);
    reverseContourDirection(outer);
    const areaAfter = contourSignedArea(outer.segments);
    expect(areaAfter).toBeCloseTo(-areaBefore, 2);
  });

  it('supports micro-joint bridges and exports TECHNOLOGY_OFF + G0 + TECHNOLOGY_ON across gaps', () => {
    const outer = makeRectOuterCW(20, 20, 100, 60);
    outer.leadIn = { type: 'none', length: 0, angle: 90, arcRadius: 0, overcut: 0 };
    outer.leadOut = { type: 'none', length: 0, angle: 90, arcRadius: 0 };

    const b1 = addBridge(outer, 0, 0.5, 4);
    expect(outer.bridges).toHaveLength(1);

    const spans = applyBridgesToSegments(getOrderedContourSegments(outer), outer.bridges);
    expect(spans).toHaveLength(2);
    const totalCut = spans.flat().reduce((acc, s) => acc + Math.hypot(s.x2 - s.x1, s.y2 - s.y1), 0);
    expect(totalCut).toBeCloseTo(contourPerimeter(outer.segments) - 4, 1);

    const project = createProject({ contours: [outer] });
    const { code } = exportNCP(project);
    expect(code).toMatch(/TECHNOLOGY_OFF\r\nN\d+ G0 /);

    removeBridge(outer, b1.id);
    expect(outer.bridges).toHaveLength(0);

    autoAddBridges(outer, { mode: 'count', count: 3, width: 3 });
    expect(outer.bridges).toHaveLength(3);
    clearBridges(outer);
    expect(outer.bridges).toHaveLength(0);
  });

  it('moves, rotates, mirrors (preserving CW/CCW winding!), array-nests, and validates bounds', () => {
    const hole = makeCircleHole(50, 50, 10, 'p1');
    const outer = makeRectOuterCW(20, 20, 80, 60, 'p1');
    const project = createProject({ contours: [hole, outer] });

    const origHoleArea = contourSignedArea(hole.segments);
    const origOuterArea = contourSignedArea(outer.segments);

    rotatePart(project, 'p1', 90);
    const bbRot = contourBBox(outer.segments);
    expect(bbRot.width).toBeCloseTo(60, 1);
    expect(bbRot.height).toBeCloseTo(80, 1);

    mirrorPart(project, 'p1', 'x');
    expect(Math.sign(contourSignedArea(hole.segments))).toBe(Math.sign(origHoleArea));
    expect(Math.sign(contourSignedArea(outer.segments))).toBe(Math.sign(origOuterArea));

    const clones = arrayNestPart(project, 'p1', 2, 2, 10, 10);
    expect(clones).toHaveLength(3);
    expect(project.contours).toHaveLength(8);

    moveContour(project, outer.id, -500, 0);
    const bounds = validateSheetBounds(project);
    expect(bounds.outOfBoundsIds).toContain(outer.id);

    movePart(project, 'p1', 500, 0);
    expect(validateSheetBounds(project).outOfBoundsIds).not.toContain(outer.id);

    expect(deleteContour(project, hole.id)).toBe(true);
    expect(project.contours).toHaveLength(7);
  });

  it('applies common-line cutting to reduce total cut length', () => {
    const p1 = makeRectOuterCW(10, 10, 100, 50, 'partA');
    const p2 = makeRectOuterCW(110.3, 10, 100, 50, 'partB');
    p1.leadIn = { type: 'none', length: 0, angle: 90, arcRadius: 0, overcut: 0 };
    p1.leadOut = { type: 'none', length: 0, angle: 90, arcRadius: 0 };
    p2.leadIn = { type: 'none', length: 0, angle: 90, arcRadius: 0, overcut: 0 };
    p2.leadOut = { type: 'none', length: 0, angle: 90, arcRadius: 0 };

    const project = createProject({ contours: [p1, p2] });
    const before = computeProjectStats(project).cutLengthMm;
    const res = applyCommonLineCut(project, 0.5);
    const after = computeProjectStats(project).cutLengthMm;

    expect(res.mergedCount).toBe(1);
    expect(after).toBeCloseTo(before - 50, 1);
  });

  it('optimizes cut order (holes before outer), reorders contours, manages chains, and hit-tests', () => {
    const outer = makeRectOuterCW(10, 10, 100, 100, 'p1');
    const hole = makeCircleHole(60, 60, 20, 'p1');
    const outer2 = makeRectOuterCW(200, 10, 80, 80, 'p2');
    const project = createProject({ contours: [outer, outer2, hole] });

    optimizeCutOrder(project);
    const holeIdx = project.contours.findIndex((c) => c.id === hole.id);
    const outerIdx = project.contours.findIndex((c) => c.id === outer.id);
    expect(holeIdx).toBeLessThan(outerIdx);

    reorderContour(project, outer2.id, 'top');
    expect(project.contours[0].id).toBe(outer2.id);

    const ch = createChain(project, [outer2.id, outer.id]);
    expect(project.chains).toHaveLength(1);
    unlinkContourFromChain(project, outer.id);
    expect(project.chains).toHaveLength(0);

    const ch2 = createChain(project, [outer2.id, outer.id]);
    expect(removeChain(project, ch2.id)).toBe(true);
    expect(ch).toBeTruthy();

    const hit = hitTestContour(project, 200, 50, 5);
    expect(hit).not.toBeNull();
    expect(hit.contour.id).toBe(outer2.id);
    expect(hit.dist).toBeLessThan(1);

    const stats = computeProjectStats(project);
    expect(stats.holeCount).toBe(1);
    expect(stats.outerCount).toBe(2);
    expect(stats.pierceCount).toBe(3);
    expect(stats.estimatedTimeSec).toBeGreaterThan(0);
  });

  it('clamps part movement inside sheet margins and enforces part-to-part safe spacing with wall-sliding', () => {
    const p1 = makeRectOuterCW(50, 50, 100, 80, 'p1');
    const p2 = makeRectOuterCW(200, 50, 100, 80, 'p2');
    const project = createProject({
      contours: [p1, p2],
      sheet: { width: 500, height: 300, margin: 10, partSpacing: 8, enforceSafeSpacing: true }
    });

    // 1. Sheet boundary clamp (left, bottom, right, top)
    const leftRes = resolveSafePartDelta(project, 'p1', -100, -100, 0, 0);
    expect(leftRes.dx).toBeCloseTo(-40, 2); // 50 - 40 = 10 (margin)
    expect(leftRes.dy).toBeCloseTo(-40, 2); // 50 - 40 = 10 (margin)
    expect(leftRes.blockedBySheet).toBe(true);

    const rightTopRes = resolveSafePartDelta(project, 'p2', 300, 300, 0, 0);
    // p2 maxX=300 -> max allowed 490 => dx=190; maxY=130 -> max allowed 290 => dy=160
    expect(rightTopRes.dx).toBeCloseTo(190, 2);
    expect(rightTopRes.dy).toBeCloseTo(160, 2);
    expect(rightTopRes.blockedBySheet).toBe(true);

    // 2. Part-to-part safe spacing (p1 maxX=150, p2 minX=200, gap=50 -> max dx=42 so gap=8mm)
    const hitRes = resolveSafePartDelta(project, 'p1', 80, 0, 0, 0);
    expect(hitRes.dx).toBeCloseTo(42, 1);
    expect(hitRes.dy).toBeCloseTo(0, 2);
    expect(hitRes.blockedByPartIds).toContain('p2');

    // 3. Diagonal push against p2 slides smoothly along Y while keeping 8mm X clearance
    const slideRes = resolveSafePartDelta(project, 'p1', 80, 60, 0, 0);
    expect(slideRes.dx).toBeCloseTo(42, 1);
    expect(slideRes.dy).toBeGreaterThan(20);
    expect(slideRes.blockedByPartIds).toContain('p2');

    // 4. Toggle OFF allows free overlap and crossing margin
    project.sheet.enforceSafeSpacing = false;
    const freeRes = resolveSafePartDelta(project, 'p1', 80, 0, 0, 0);
    expect(freeRes.dx).toBe(80);
    expect(freeRes.blockedByPartIds).toHaveLength(0);
    expect(freeRes.blockedBySheet).toBe(false);
  });

  it('checks exact concave L-shape polygon clearance rather than just AABB', () => {
    // L-shape pL in [20..120, 20..120] with big top-right cutout [60..120, 60..120]
    const lSegs = [
      { type: 'line', x1: 20, y1: 20, x2: 20, y2: 120 },
      { type: 'line', x1: 20, y1: 120, x2: 60, y2: 120 },
      { type: 'line', x1: 60, y1: 120, x2: 60, y2: 60 },
      { type: 'line', x1: 60, y1: 60, x2: 120, y2: 60 },
      { type: 'line', x1: 120, y1: 60, x2: 120, y2: 20 },
      { type: 'line', x1: 120, y1: 20, x2: 20, y2: 20 }
    ];
    const noLead = { type: 'none', length: 0, radius: 0, angle: 90, overcut: 0 };
    const pL = createContour({ partId: 'pL', isHole: false, segments: lSegs, leadIn: noLead, leadOut: noLead });
    // Small square [130..160, 80..110] to the right; can slide left into the L notch up to x=68 (60 + 8mm)!
    const pSmall = makeRectOuterCW(130, 80, 30, 30, 'pSmall');
    pSmall.leadIn = { ...noLead };
    pSmall.leadOut = { ...noLead };
    const project = createProject({
      contours: [pL, pSmall],
      sheet: { width: 500, height: 300, margin: 10, partSpacing: 8, enforceSafeSpacing: true }
    });

    const ctx = createDragConstraintContext(project, 'pSmall');
    // Moving left by -50 puts pSmall at x=[80..110, 80..110], well inside L's AABB [20..120] yet 20mm away from x=60 and y=60!
    const insideNotch = resolveSafePartDelta(ctx, 'pSmall', -50, 0, 0, 0);
    expect(insideNotch.dx).toBeCloseTo(-50, 2);
    expect(insideNotch.blockedByPartIds).toHaveLength(0);

    // Moving further left (-80 -> x=50) hits x=60 wall + 8mm spacing => stops at x=68 (dx=-62)
    const hitWall = resolveSafePartDelta(ctx, 'pSmall', -80, 0, 0, 0);
    expect(hitWall.dx).toBeCloseTo(-62, 1);
    expect(hitWall.blockedByPartIds).toContain('pL');
  });

  it('safe array nesting & auto-pack keep parts inside sheet margins with partSpacing', () => {
    const p1 = makeRectOuterCW(15, 15, 100, 100, 'p1');
    const p2 = makeRectOuterCW(40, 40, 80, 60, 'p2');
    const project = createProject({
      contours: [p1, p2],
      sheet: { width: 250, height: 250, margin: 10, partSpacing: 10, enforceSafeSpacing: true }
    });

    const packRes = autoPackParts(project);
    expect(packRes.packedCount).toBe(2);
    expect(packRes.overflowPartIds).toHaveLength(0);
    const bounds = validateSheetBounds(project);
    expect(bounds.outOfBoundsIds).toHaveLength(0);
    expect(bounds.overlaps).toHaveLength(0);

    // Nest 3x3 on 250x250 sheet: only copies that fit inside [10..240] and don't collide are added
    const nestRes = arrayNestPartSafe(project, 'p1', 3, 3, 5, 5);
    expect(nestRes.effectiveGapX).toBe(10);
    expect(nestRes.skippedCount).toBeGreaterThan(0);
    const afterNestBounds = validateSheetBounds(project);
    expect(afterNestBounds.outOfBoundsIds).toHaveLength(0);
    expect(afterNestBounds.overlaps).toHaveLength(0);

    // movePartSafe respects bounds
    const moveRes = movePartSafe(project, 'p1', -500, 0);
    expect(moveRes.blockedBySheet).toBe(true);
    expect(validateSheetBounds(project).outOfBoundsIds).toHaveLength(0);
  });

  it('enforces independent per-edge margins (L/R/B/T) and supports 0 mm flush spacing without interior overlap', () => {
    const p1 = makeRectOuterCW(100, 100, 50, 50, 'p1');
    const project = createProject({
      contours: [p1],
      sheet: {
        width: 500,
        height: 300,
        usePerEdgeMargins: true,
        marginLeft: 30,
        marginRight: 5,
        marginBottom: 20,
        marginTop: 0,
        partSpacing: 5,
        enforceSafeSpacing: true
      }
    });

    const lb = resolveSafePartDelta(project, 'p1', -200, -200, 0, 0);
    expect(lb.dx).toBeCloseTo(-70, 2); // 100 - 70 = 30 (marginLeft)
    expect(lb.dy).toBeCloseTo(-80, 2); // 100 - 80 = 20 (marginBottom)

    const rt = resolveSafePartDelta(project, 'p1', 500, 500, 0, 0);
    expect(rt.dx).toBeCloseTo(345, 2); // 150 + 345 = 495 (500 - marginRight 5)
    expect(rt.dy).toBeCloseTo(150, 2); // 150 + 150 = 300 (300 - marginTop 0)

    // autoPackParts respects per-edge bottom & left margins
    const p2 = makeRectOuterCW(200, 100, 40, 40, 'p2');
    project.contours.push(p2);
    autoPackParts(project);
    const bb1 = contourBBox(p1.segments);
    expect(bb1.minX).toBeCloseTo(30, 2);
    expect(bb1.minY).toBeCloseTo(20, 2);
    expect(validateSheetBounds(project).outOfBoundsIds).toHaveLength(0);

    // 0 mm edge margin & 0 mm part spacing allow flush touching while blocking interior overlap
    const q1 = makeRectOuterCW(20, 0, 50, 50, 'q1');
    const q2 = makeRectOuterCW(90, 0, 50, 50, 'q2');
    const zeroProj = createProject({
      contours: [q1, q2],
      sheet: { width: 300, height: 200, margin: 0, partSpacing: 0, enforceSafeSpacing: true }
    });

    const flushEdge = resolveSafePartDelta(zeroProj, 'q1', -100, 0, 0, 0);
    expect(flushEdge.dx).toBeCloseTo(-20, 2); // flush to x=0

    const flushPart = resolveSafePartDelta(zeroProj, 'q1', 50, 0, 0, 0);
    expect(flushPart.dx).toBeCloseTo(20, 1); // 70 -> 90 (flush to q2 minX=90), not overlapping interior!
  });

  it('moves multiple selected contours together with moveContours without moving unselected outer', () => {
    const outer = makeRectOuterCW(0, 0, 200, 150, 'p1');
    const h1 = makeCircleHole(50, 50, 16, 'p1');
    const h2 = makeCircleHole(120, 80, 16, 'p1');
    const project = createProject({ contours: [h1, h2, outer] });

    const beforeOuter = contourBBox(outer.segments);
    const beforeH1 = contourBBox(h1.segments);
    const beforeH2 = contourBBox(h2.segments);

    expect(moveContours(project, [h1.id, h2.id], 15, -10)).toBe(true);

    const afterOuter = contourBBox(outer.segments);
    const afterH1 = contourBBox(h1.segments);
    const afterH2 = contourBBox(h2.segments);

    expect(afterOuter.minX).toBeCloseTo(beforeOuter.minX, 3);
    expect(afterOuter.minY).toBeCloseTo(beforeOuter.minY, 3);
    expect(afterH1.cx).toBeCloseTo(beforeH1.cx + 15, 3);
    expect(afterH1.cy).toBeCloseTo(beforeH1.cy - 10, 3);
    expect(afterH2.cx).toBeCloseTo(beforeH2.cx + 15, 3);
    expect(afterH2.cy).toBeCloseTo(beforeH2.cy - 10, 3);
  });

  it('chains contours continuously with single TECHNOLOGY_ON and G1 bridge between end of A and start of B', () => {
    const c1 = makeRectOuterCW(10, 10, 40, 40, 'p1');
    c1.cutOrder = 0;
    c1.leadIn = { type: 'none', length: 0, radius: 0, angle: 90, overcut: 0 };
    c1.leadOut = { type: 'none', length: 0, radius: 0, angle: 90 };

    const c2 = makeRectOuterCW(100, 10, 40, 40, 'p2');
    c2.cutOrder = 1;
    c2.leadIn = { type: 'none', length: 0, radius: 0, angle: 90, overcut: 0 };
    c2.leadOut = { type: 'none', length: 0, radius: 0, angle: 90 };

    const project = createProject({ contours: [c1, c2] });
    createChain(project, [c1.id, c2.id]);

    const { code } = exportNCP(project);
    const techOnCount = (code.match(/TECHNOLOGY_ON/g) || []).length;
    const techOffCount = (code.match(/TECHNOLOGY_OFF/g) || []).length;
    expect(techOnCount).toBe(1);
    expect(techOffCount).toBe(1);
    // Bridge G1 to c2 start (X100 Y10) with torch still ON
    expect(code).toMatch(/G1 X100 Y10/);
  });

  it('exports chain intermediate waypoints as continuous G1 moves while torch stays ON', () => {
    const c1 = makeRectOuterCW(10, 10, 40, 40, 'p1');
    c1.cutOrder = 0;
    c1.leadIn = { type: 'none', length: 0, radius: 0, angle: 90, overcut: 0 };
    c1.leadOut = { type: 'none', length: 0, radius: 0, angle: 90 };

    const c2 = makeRectOuterCW(100, 10, 40, 40, 'p2');
    c2.cutOrder = 1;
    c2.leadIn = { type: 'none', length: 0, radius: 0, angle: 90, overcut: 0 };
    c2.leadOut = { type: 'none', length: 0, radius: 0, angle: 90 };

    const project = createProject({ contours: [c1, c2] });
    createChain(project, [c1.id, c2.id], [[{ x: 65, y: 75 }, { x: 85, y: 75 }]]);

    const { code } = exportNCP(project);
    expect((code.match(/TECHNOLOGY_ON/g) || []).length).toBe(1);
    expect(code).toMatch(/G1 X65 Y75/);
    expect(code).toMatch(/G1 X85 Y75/);
    expect(code).toMatch(/G1 X100 Y10/);
  });

  it('always cuts inner holes before chained outer contours in NCP export', () => {
    const o1 = makeRectOuterCW(0, 0, 100, 100, 'p1');
    o1.cutOrder = 0;
    const h1 = makeCircleHole(50, 50, 20, 'p1');
    h1.cutOrder = 1;

    const o2 = makeRectOuterCW(150, 0, 100, 100, 'p2');
    o2.cutOrder = 2;
    const h2 = makeCircleHole(200, 50, 20, 'p2');
    h2.cutOrder = 3;

    const project = createProject({ contours: [o1, h1, o2, h2] });
    createChain(project, [o1.id, o2.id]);

    const { lineMap } = exportNCP(project);
    const h1Start = lineMap.find((m) => m.contourId === h1.id)?.startLine ?? 9999;
    const h2Start = lineMap.find((m) => m.contourId === h2.id)?.startLine ?? 9999;
    const o1Start = lineMap.find((m) => m.contourId === o1.id)?.startLine ?? -1;
    const o2Start = lineMap.find((m) => m.contourId === o2.id)?.startLine ?? -1;

    expect(h1Start).toBeLessThan(o1Start);
    expect(h2Start).toBeLessThan(o1Start);
    expect(h2Start).toBeLessThan(o2Start);
  });

  it('expands matching holes within the same part via expandMatchingHolesInPart', () => {
    const outer = makeRectOuterCW(0, 0, 200, 150, 'p1');
    const h10a = makeCircleHole(40, 40, 10, 'p1');
    const h10b = makeCircleHole(120, 40, 10, 'p1');
    const h20 = makeCircleHole(80, 100, 20, 'p1');
    const otherPartH10 = makeCircleHole(300, 40, 10, 'p2');
    const project = createProject({ contours: [h10a, h10b, h20, outer, otherPartH10] });

    const matched = expandMatchingHolesInPart(project, [h10a.id]);
    expect(matched.has(h10a.id)).toBe(true);
    expect(matched.has(h10b.id)).toBe(true);
    expect(matched.has(h20.id)).toBe(false);
    expect(matched.has(outer.id)).toBe(false);
    expect(matched.has(otherPartH10.id)).toBe(false);
  });

  it('updates placed parts immediately via reconcileSafeSpacing when edge margin or part spacing increases', () => {
    const p1 = makeRectOuterCW(10, 10, 50, 40, 'p1');
    const p2 = makeRectOuterCW(68, 10, 50, 40, 'p2');
    const project = createProject({
      contours: [p1, p2],
      sheet: { width: 500, height: 300, margin: 20, partSpacing: 15, enforceSafeSpacing: true }
    });

    const res = reconcileSafeSpacing(project);
    expect(res.movedCount).toBeGreaterThan(0);

    const b1 = contourBBox(p1.segments);
    const b2 = contourBBox(p2.segments);
    expect(b1.minX).toBeGreaterThanOrEqual(20 - 0.05);
    expect(b1.minY).toBeGreaterThanOrEqual(20 - 0.05);
    expect(b2.minX - b1.maxX).toBeGreaterThanOrEqual(15 - 0.1);
  });

  it('switches start endpoint of an open line when setPiercePoint clicks closer to the end', () => {
    const line = createContour({
      isClosed: false,
      isHole: false,
      segments: [{ type: 'line', x1: 0, y1: 0, x2: 100, y2: 0 }]
    });
    setPiercePoint(line, 0, 0.85);
    expect(line.pierceSegIndex).toBe(0);
    expect(line.pierceT).toBe(0);
    expect(line.segments[0].x1).toBeCloseTo(100, 2);
    expect(line.segments[0].x2).toBeCloseTo(0, 2);
  });

  it('keeps arc lead-in and lead-out strictly inside a hole at a corner when setContourSide switches to inner', () => {
    const rect = makeRectOuterCW(0, 0, 100, 80, 'p1');
    rect.leadIn = { type: 'arc', length: 10, angle: 90, arcRadius: 5, overcut: 0 };
    rect.leadOut = { type: 'arc', length: 8, angle: 90, arcRadius: 4 };

    setContourSide(rect, true);
    const li = buildLeadInSegments(rect);
    const lo = buildLeadOutSegments(rect);
    expect(li.length).toBeGreaterThan(0);
    expect(lo.length).toBeGreaterThan(0);
    // Pierce & exit points must be strictly inside [0..100, 0..80]
    expect(li[0].x1).toBeGreaterThan(0);
    expect(li[0].y1).toBeGreaterThan(0);
    const lastOut = lo[lo.length - 1];
    expect(lastOut.x2).toBeGreaterThan(0);
    expect(lastOut.y2).toBeGreaterThan(0);
  });
});
