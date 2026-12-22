import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createContour, createProject } from '../src/core/model.js';
import { parseNCP } from '../src/core/ncp-parser.js';
import { parseDXF } from '../src/core/dxf-importer.js';
import { exportNCP } from '../src/core/ncp-exporter.js';
import { validateSheetBounds } from '../src/core/cam-ops.js';
import {
  appendParsedProjectToSheet,
  autoNestProject,
  removeTemplateFromProject,
  syncPartLibraryFromProject,
  updateTemplateQuantity,
  updateTemplateRotation
} from '../src/core/nesting.js';

function makeRectPart(w, h, withHole = false, partId = 'p1') {
  const contours = [];
  if (withHole) {
    contours.push(
      createContour({
        partId,
        isHole: true,
        kerf: 'G41',
        segments: [
          {
            type: 'arc',
            x1: w * 0.5 + 10,
            y1: h * 0.5,
            x2: w * 0.5 + 10,
            y2: h * 0.5,
            cx: w * 0.5,
            cy: h * 0.5,
            r: 10,
            ccw: true,
            fullCircle: true
          }
        ]
      })
    );
  }
  contours.push(
    createContour({
      partId,
      isHole: false,
      kerf: 'G41',
      segments: [
        { type: 'line', x1: 0, y1: 0, x2: 0, y2: h },
        { type: 'line', x1: 0, y1: h, x2: w, y2: h },
        { type: 'line', x1: w, y1: h, x2: w, y2: 0 },
        { type: 'line', x1: w, y1: 0, x2: 0, y2: 0 }
      ]
    })
  );
  return createProject({ contours });
}

const SAMPLE_DXF_RECT = [
  '0', 'SECTION', '2', 'ENTITIES',
  '0', 'LWPOLYLINE', '8', '0', '90', '4', '70', '1',
  '10', '0', '20', '0',
  '10', '180', '20', '0',
  '10', '180', '20', '90',
  '10', '0', '20', '90',
  '0', 'CIRCLE', '8', '0', '10', '90', '20', '45', '40', '12',
  '0', 'ENDSEC', '0', 'EOF'
].join('\n');

describe('Multi-part sheet & 2D Auto-Nesting', () => {
  it('appends multiple NCP & DXF parts onto one sheet without overlap', () => {
    const sheetProj = createProject({
      sheet: { width: 1500, height: 1000, margin: 10, partSpacing: 8, enforceSafeSpacing: true }
    });

    const pA = makeRectPart(300, 200, true, 'pA');
    const pB = parseDXF(SAMPLE_DXF_RECT, 'blacha_dxf.dxf');

    const resA = appendParsedProjectToSheet(sheetProj, pA, 'detal_A.ncp', 2);
    const resB = appendParsedProjectToSheet(sheetProj, pB, 'blacha_dxf.dxf', 2);

    expect(resA.placedCount).toBe(2);
    expect(resB.placedCount).toBe(2);
    expect(sheetProj.partLibrary).toHaveLength(2);
    expect(sheetProj.partLibrary[0].quantity).toBe(2);
    expect(sheetProj.partLibrary[1].quantity).toBe(2);

    const bounds = validateSheetBounds(sheetProj);
    expect(bounds.outOfBoundsIds).toHaveLength(0);
    expect(bounds.overlaps).toHaveLength(0);

    // Every appended piece is placed as far left as possible (first piece at exact marginLeft=10)
    const firstOuter = sheetProj.contours.find((c) => !c.isHole);
    const minX = Math.min(...firstOuter.segments.map((s) => Math.min(s.x1, s.x2)));
    expect(minX).toBeCloseTo(10, 2);
  });

  it('auto-nests mixed quantities (6 + 4 + 8 = 18 pieces) inside per-edge margins with zero collisions', () => {
    const sheetProj = createProject({
      sheet: {
        width: 2000,
        height: 1200,
        usePerEdgeMargins: true,
        marginLeft: 20,
        marginRight: 10,
        marginBottom: 15,
        marginTop: 10,
        partSpacing: 8,
        enforceSafeSpacing: true
      }
    });

    appendParsedProjectToSheet(sheetProj, makeRectPart(320, 180, true, 'a'), 'plyta_320x180.ncp', 1);
    appendParsedProjectToSheet(sheetProj, makeRectPart(240, 140, false, 'b'), 'wspornik_240x140.ncp', 1);
    appendParsedProjectToSheet(sheetProj, makeRectPart(150, 110, false, 'c'), 'podkladka_150x110.ncp', 1);

    updateTemplateQuantity(sheetProj, sheetProj.partLibrary[0].id, 6);
    updateTemplateQuantity(sheetProj, sheetProj.partLibrary[1].id, 4);
    updateTemplateQuantity(sheetProj, sheetProj.partLibrary[2].id, 8);

    const report = autoNestProject(sheetProj, { rotationMode: '90', direction: 'auto', tightenShapes: true });
    expect(report.requestedTotal).toBe(18);
    expect(report.placedTotal).toBe(18);
    expect(report.unplacedTotal).toBe(0);
    expect(report.sheetUsagePct).toBeGreaterThan(20);
    expect(report.bestRemnantText).toContain('mm');

    const bounds = validateSheetBounds(sheetProj);
    expect(bounds.outOfBoundsIds).toHaveLength(0);
    expect(bounds.overlaps).toHaveLength(0);
  });

  it('uses 90-degree rotation to fit parts that cannot fit unrotated', () => {
    // Usable width = 300 - 20 = 280; usable height = 600 - 20 = 580
    // Part is 400 x 120: cannot fit at 0 deg (400 > 280), MUST rotate 90 deg (120 x 400)!
    const sheetProj = createProject({
      sheet: { width: 300, height: 600, margin: 10, partSpacing: 8, enforceSafeSpacing: true }
    });
    appendParsedProjectToSheet(sheetProj, makeRectPart(400, 120, false, 'long'), 'dlugi.ncp', 1);
    const tplId = sheetProj.partLibrary[0].id;
    updateTemplateQuantity(sheetProj, tplId, 2);

    updateTemplateRotation(sheetProj, tplId, false);
    const noRot = autoNestProject(sheetProj, { rotationMode: '90' });
    expect(noRot.placedTotal).toBe(0);
    expect(noRot.unplacedTotal).toBe(2);

    updateTemplateRotation(sheetProj, tplId, true);
    const withRot = autoNestProject(sheetProj, { rotationMode: '90' });
    expect(withRot.placedTotal).toBe(2);
    expect(withRot.unplacedTotal).toBe(0);
    expect(validateSheetBounds(sheetProj).outOfBoundsIds).toHaveLength(0);
    expect(validateSheetBounds(sheetProj).overlaps).toHaveLength(0);
  });

  it('handles overflow cleanly and supports template removal', () => {
    const sheetProj = createProject({
      sheet: { width: 500, height: 500, margin: 10, partSpacing: 10, enforceSafeSpacing: true }
    });
    appendParsedProjectToSheet(sheetProj, makeRectPart(200, 200, false, 'sq'), 'kwadrat.ncp', 1);
    const tplId = sheetProj.partLibrary[0].id;
    updateTemplateQuantity(sheetProj, tplId, 10); // max 4 fit on 480x480 usable with 10mm gap (200+10+200=410)

    const report = autoNestProject(sheetProj);
    expect(report.placedTotal).toBe(4);
    expect(report.unplacedTotal).toBe(6);
    expect(report.unplacedByTemplate).toHaveLength(1);
    expect(report.unplacedByTemplate[0].unplaced).toBe(6);
    expect(validateSheetBounds(sheetProj).outOfBoundsIds).toHaveLength(0);
    expect(validateSheetBounds(sheetProj).overlaps).toHaveLength(0);

    removeTemplateFromProject(sheetProj, tplId);
    expect(sheetProj.partLibrary).toHaveLength(0);
    expect(sheetProj.contours).toHaveLength(0);
  });

  it('exports valid Eckert DIN .NCP after multi-part nesting and round-trips cleanly', () => {
    const sheetProj = createProject({
      sheet: { width: 1500, height: 1000, margin: 10, partSpacing: 10, enforceSafeSpacing: true }
    });
    appendParsedProjectToSheet(sheetProj, makeRectPart(220, 150, true, 'p1'), 'czesc1.ncp', 1);
    appendParsedProjectToSheet(sheetProj, makeRectPart(160, 120, false, 'p2'), 'czesc2.ncp', 1);
    updateTemplateQuantity(sheetProj, sheetProj.partLibrary[0].id, 3); // 3 * (1 hole + 1 outer) = 6 contours
    updateTemplateQuantity(sheetProj, sheetProj.partLibrary[1].id, 2); // 2 * 1 outer = 2 contours

    const report = autoNestProject(sheetProj);
    expect(report.placedTotal).toBe(5);
    expect(sheetProj.contours).toHaveLength(8);

    const { code } = exportNCP(sheetProj);
    const techOnCount = (code.match(/TECHNOLOGY_ON/g) || []).length;
    expect(techOnCount).toBe(8);
    expect(code).toContain('N10 PROGRAM');
    expect(code).toContain('ENDPROGRAM');

    const reparsed = parseNCP(code, 'nested.ncp');
    expect(reparsed.contours).toHaveLength(8);
    syncPartLibraryFromProject(reparsed);
    expect(reparsed.partLibrary.length).toBe(5);
  });

  it('combines and auto-nests real production Eckert .NCP files from Programy_Plazma', () => {
    const dir = 'C:\\Users\\metalworks\\Desktop\\Programy_Plazma';
    const f1 = path.join(dir, '1-drzwi.NCP');
    const f2 = path.join(dir, '1-zabez-rolki-mac.NCP');
    if (!fs.existsSync(f1) || !fs.existsSync(f2)) return;

    const proj1 = parseNCP(fs.readFileSync(f1, 'utf8'), '1-drzwi.NCP');
    const proj2 = parseNCP(fs.readFileSync(f2, 'utf8'), '1-zabez-rolki-mac.NCP');

    const master = createProject({
      sheet: { width: 3000, height: 1500, margin: 10, partSpacing: 8, enforceSafeSpacing: true }
    });
    appendParsedProjectToSheet(master, proj1, '1-drzwi.NCP', 4);
    appendParsedProjectToSheet(master, proj2, '1-zabez-rolki-mac.NCP', 4);

    const report = autoNestProject(master, { rotationMode: '90', direction: 'auto', tightenShapes: true });
    expect(report.placedTotal).toBe(8);
    expect(report.unplacedTotal).toBe(0);
    expect(validateSheetBounds(master).outOfBoundsIds).toHaveLength(0);
    expect(validateSheetBounds(master).overlaps).toHaveLength(0);

    const { code } = exportNCP(master);
    expect((code.match(/TECHNOLOGY_ON/g) || []).length).toBe(master.contours.length);
  });

  it('interlocks angled/hook-shaped brackets beside each other instead of stacking bounding boxes', () => {
    // Hook/angled bracket ~68 x 142 mm (matches slanted bracket profile)
    const hookSegs = [
      { type: 'line', x1: 0, y1: 60, x2: 0, y2: 142 },
      { type: 'line', x1: 0, y1: 142, x2: 20, y2: 122 },
      { type: 'line', x1: 20, y1: 122, x2: 20, y2: 70 },
      { type: 'line', x1: 20, y1: 70, x2: 68, y2: 22 },
      { type: 'line', x1: 68, y1: 22, x2: 68, y2: 0 },
      { type: 'line', x1: 68, y1: 0, x2: 45, y2: 0 },
      { type: 'line', x1: 45, y1: 0, x2: 0, y2: 60 }
    ];
    const hookProj = createProject({
      contours: [createContour({ partId: 'hk', isHole: false, kerf: 'G41', segments: hookSegs })]
    });

    const master = createProject({
      sheet: { width: 1000, height: 1000, margin: 10, partSpacing: 8, enforceSafeSpacing: true }
    });
    appendParsedProjectToSheet(master, hookProj, 'wspornik_skosny.ncp', 2);

    const bounds = validateSheetBounds(master);
    expect(bounds.outOfBoundsIds).toHaveLength(0);
    expect(bounds.overlaps).toHaveLength(0);

    // Interlocked beside each other: total height stays well below 2*142 + 8 (292mm) and width < 140mm!
    const allX = master.contours.flatMap((c) => c.segments.flatMap((s) => [s.x1, s.x2]));
    const allY = master.contours.flatMap((c) => c.segments.flatMap((s) => [s.y1, s.y2]));
    const totalW = Math.max(...allX) - Math.min(...allX);
    const totalH = Math.max(...allY) - Math.min(...allY);
    expect(totalH).toBeLessThan(200);
    expect(totalW).toBeLessThan(140);
  });
});
