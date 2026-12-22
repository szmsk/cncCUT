import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parseNCP } from '../src/core/ncp-parser.js';
import { exportNCP } from '../src/core/ncp-exporter.js';
import { parseDXF } from '../src/core/dxf-importer.js';
import {
  contourSignedArea,
  contourPerimeter,
  createContour,
  createProject
} from '../src/core/model.js';
import { createChain } from '../src/core/cam-ops.js';

const PLAZMA_DIR = 'C:\\Users\\metalworks\\Desktop\\Programy_Plazma';

const SAMPLE_TWO_HOLES_OUTER = [
  'N10 PROGRAM',
  'N20 INIT',
  'N30 ',
  'N40 USE_PRESELECTED',
  'N50 G0 X46.14 Y23.52 G41',
  'N60 FEEDOVR=100',
  'N70 TECHNOLOGY_ON',
  'N80 G3 X49.55 Y30.3 I0.57 J3.96',
  'N90 G3 X49.55 Y30.3 I-5.3 J-5.3',
  'N100 G3 X42.76 Y26.9 I-2.83 J-2.83',
  'N110 TECHNOLOGY_OFF G40',
  'N120 G0 X55.34 Y87.71 G41',
  'N130 TECHNOLOGY_ON',
  'N140 G3 X58.74 Y94.5 I0.57 J3.96',
  'N150 G3 X58.74 Y94.5 I-14.5 J-14.5',
  'N160 G3 X51.95 Y91.09 I-2.83 J-2.83',
  'N170 TECHNOLOGY_OFF G40',
  'N180 G0 X5 Y95.76 G41',
  'N190 TECHNOLOGY_ON',
  'N200 G1 X9.24 Y100',
  'N210 G1 X24.24 Y115',
  'N220 G1 X64.24 Y115',
  'N230 G1 X79.24 Y100',
  'N240 G1 X79.24 Y15',
  'N250 G2 X69.24 Y5 I-10 J0',
  'N260 G1 X19.24 Y5',
  'N270 G2 X9.24 Y15 I0 J10',
  'N280 G1 X9.24 Y100',
  'N290 G1 X9.24 Y106',
  'N300 TECHNOLOGY_OFF G40',
  'N310 G0 X0 Y0',
  'N320 DONE',
  'N330 ENDPROGRAM'
].join('\r\n');

describe('Eckert DIN NCP parser & exporter round-trip', () => {
  it('parses inline 2-hole + outer contour NCP and groups under same partId', () => {
    const project = parseNCP(SAMPLE_TWO_HOLES_OUTER, 'inline-test.NCP');
    expect(project.name).toBe('inline-test.NCP');
    expect(project.contours).toHaveLength(3);

    const [h1, h2, outer] = project.contours;
    expect(h1.isHole).toBe(true);
    expect(h2.isHole).toBe(true);
    expect(outer.isHole).toBe(false);

    expect(h1.circleInfo).not.toBeNull();
    expect(h1.circleInfo.diameter).toBeCloseTo(14.99, 1);
    expect(h2.circleInfo).not.toBeNull();
    expect(h2.circleInfo.diameter).toBeCloseTo(41.01, 1);

    expect(h1.rawLeadInSegments).toHaveLength(1);
    expect(h1.rawLeadOutSegments).toHaveLength(1);
    expect(outer.rawLeadInSegments).toHaveLength(1);
    expect(outer.rawLeadOutSegments).toHaveLength(1);

    expect(h1.partId).toBe(outer.partId);
    expect(h2.partId).toBe(outer.partId);
  });

  it('classifies single small CCW circle with G41 as hole via fallback', () => {
    const ncp = [
      'N10 PROGRAM',
      'N20 INIT',
      'N30 ',
      'N40 USE_PRESELECTED',
      'N50 G00 X16 Y10 G41',
      'N60 M3',
      'N70 G01 X20 Y10',
      'N80 G03 X20 Y10 I-10 J0',
      'N90 G01 X16 Y14',
      'N100 M5 G40',
      'N110 G00 X0 Y0',
      'N120 DONE',
      'N130 ENDPROGRAM'
    ].join('\n');

    const project = parseNCP(ncp, 'single-hole.ncp');
    expect(project.contours).toHaveLength(1);
    const c = project.contours[0];
    expect(c.isHole).toBe(true);
    expect(c.circleInfo).not.toBeNull();
    expect(c.circleInfo.diameter).toBeCloseTo(20, 1);
  });

  it('round-trips exportNCP -> parseNCP with CRLF and preserved geometry', () => {
    const p1 = parseNCP(SAMPLE_TWO_HOLES_OUTER, 'roundtrip.NCP');
    const { code, lineMap } = exportNCP(p1);

    expect(code.includes('\r\n')).toBe(true);
    const lines = code.split('\r\n');
    expect(lines[0]).toBe('N10 PROGRAM');
    expect(lines[1]).toBe('N20 INIT');
    expect(lines[2]).toBe('N30 ');
    expect(lines[3]).toBe('N40 USE_PRESELECTED');
    expect(lines[lines.length - 3]).toMatch(/^N\d+ G0 X0 Y0$/);
    expect(lines[lines.length - 2]).toMatch(/^N\d+ DONE$/);
    expect(lines[lines.length - 1]).toMatch(/^N\d+ ENDPROGRAM$/);
    expect(lineMap).toHaveLength(3);

    const p2 = parseNCP(code, 're-parsed.NCP');
    expect(p2.contours).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(p2.contours[i].isHole).toBe(p1.contours[i].isHole);
      expect(contourPerimeter(p2.contours[i].segments)).toBeCloseTo(
        contourPerimeter(p1.contours[i].segments),
        1
      );
    }
  });

  it('exports chained contours with single TECHNOLOGY_ON and TECHNOLOGY_OFF G40 and round-trips', () => {
    const makeSquare = (x0, y0) =>
      createContour({
        isHole: false,
        segments: [
          { type: 'line', x1: x0, y1: y0, x2: x0, y2: y0 + 20 },
          { type: 'line', x1: x0, y1: y0 + 20, x2: x0 + 20, y2: y0 + 20 },
          { type: 'line', x1: x0 + 20, y1: y0 + 20, x2: x0 + 20, y2: y0 },
          { type: 'line', x1: x0 + 20, y1: y0, x2: x0, y2: y0 }
        ],
        leadIn: { type: 'none' },
        leadOut: { type: 'none' }
      });

    const c1 = makeSquare(10, 10);
    const c2 = makeSquare(40, 10);
    const project = createProject({ contours: [c1, c2] });
    createChain(project, [c1.id, c2.id]);

    const { code } = exportNCP(project);
    const techOnCount = (code.match(/TECHNOLOGY_ON/g) || []).length;
    const techOffCount = (code.match(/TECHNOLOGY_OFF G40/g) || []).length;
    expect(techOnCount).toBe(1);
    expect(techOffCount).toBe(1);

    const reparsed = parseNCP(code, 'chain.NCP');
    expect(reparsed.contours).toHaveLength(2);
    expect(reparsed.chains).toHaveLength(1);
    expect(reparsed.chains[0].contourIds).toHaveLength(2);
  });

  it('parses and round-trips real Programy_Plazma files when present on disk', () => {
    const files = ['1-drzwi.NCP', '1-2_hflat.NCP', '1-zabez-rolki-mac.NCP', '12_hk25.NCP'];
    for (const fname of files) {
      const fullPath = path.join(PLAZMA_DIR, fname);
      if (!fs.existsSync(fullPath)) continue;
      const raw = fs.readFileSync(fullPath, 'utf8');
      const parsed = parseNCP(raw, fname);
      expect(parsed.contours.length).toBeGreaterThan(0);

      const { code } = exportNCP(parsed);
      const reparsed = parseNCP(code, fname);
      expect(reparsed.contours.length).toBe(parsed.contours.length);
      for (let i = 0; i < parsed.contours.length; i++) {
        expect(contourPerimeter(reparsed.contours[i].segments)).toBeCloseTo(
          contourPerimeter(parsed.contours[i].segments),
          0
        );
      }
    }
  });
});

describe('ASCII DXF importer', () => {
  it('imports LINE + ARC + CIRCLE, normalizes G41 winding, groups partId, and sorts holes first', () => {
    // Outer contour: 100x50 rounded corner at top-right using LINE + ARC (given CCW in DXF!)
    // Circle hole at (30, 25) r=8
    const dxf = [
      '0', 'SECTION',
      '2', 'ENTITIES',
      // Outer CCW edges (should be reversed to CW for G41)
      '0', 'LINE', '10', '0', '20', '0', '11', '100', '21', '0',
      '0', 'LINE', '10', '100', '20', '0', '11', '100', '21', '40',
      '0', 'ARC', '10', '90', '20', '40', '40', '10', '50', '0', '51', '90',
      '0', 'LINE', '10', '90', '20', '50', '11', '0', '21', '50',
      '0', 'LINE', '10', '0', '20', '50', '11', '0', '21', '0',
      // Inner hole circle
      '0', 'CIRCLE', '10', '30', '20', '25', '40', '8',
      '0', 'ENDSEC',
      '0', 'EOF'
    ].join('\n');

    const project = parseDXF(dxf, 'bracket.dxf');
    expect(project.contours).toHaveLength(2);

    // Holes sorted first
    const [hole, outer] = project.contours;
    expect(hole.isHole).toBe(true);
    expect(outer.isHole).toBe(false);
    expect(hole.partId).toBe(outer.partId);

    // Eckert G41 winding: holes CCW (>0), outer CW (<0)
    expect(contourSignedArea(hole.segments)).toBeGreaterThan(0);
    expect(contourSignedArea(outer.segments)).toBeLessThan(0);
    expect(hole.circleInfo?.diameter).toBeCloseTo(16, 1);
    expect(hole.rawLeadInSegments).toBeNull();
    expect(outer.rawLeadInSegments).toBeNull();
  });

  it('imports LWPOLYLINE with group 42 bulge arcs and group 70 closed flag', () => {
    const bulge90 = Math.tan(Math.PI / 8); // 90 deg CCW arc
    const dxf = [
      '0', 'SECTION',
      '2', 'ENTITIES',
      '0', 'LWPOLYLINE',
      '70', '1',
      '10', '0', '20', '0', '42', '0',
      '10', '90', '20', '0', '42', String(bulge90),
      '10', '100', '20', '10', '42', '0',
      '10', '100', '20', '50', '42', '0',
      '10', '0', '20', '50', '42', '0',
      '0', 'ENDSEC',
      '0', 'EOF'
    ].join('\n');

    const project = parseDXF(dxf, 'bulge.dxf');
    expect(project.contours).toHaveLength(1);
    const outer = project.contours[0];
    expect(outer.isClosed).toBe(true);
    expect(contourSignedArea(outer.segments)).toBeLessThan(0); // normalized CW
    const arcs = outer.segments.filter((s) => s.type === 'arc');
    expect(arcs).toHaveLength(1);
    expect(arcs[0].r).toBeCloseTo(10, 2);
  });

  it('imports SPLINE, ELLIPSE, and BLOCK/INSERT entities', () => {
    const dxf = [
      '0', 'SECTION',
      '2', 'BLOCKS',
      '0', 'BLOCK', '2', 'PART_A', '10', '0', '20', '0',
      '0', 'ELLIPSE',
      '10', '50', '20', '50',
      '11', '40', '21', '0',
      '40', '0.5',
      '41', '0', '42', String(Math.PI * 2),
      '0', 'ENDBLK',
      '0', 'ENDSEC',
      '0', 'SECTION',
      '2', 'ENTITIES',
      '0', 'INSERT', '2', 'PART_A', '10', '10', '20', '20',
      '0', 'SPLINE',
      '70', '1',
      '71', '3',
      '40', '0', '40', '0', '40', '0', '40', '0',
      '40', '0.5',
      '40', '1', '40', '1', '40', '1', '40', '1',
      '10', '45', '20', '60',
      '10', '75', '20', '60',
      '10', '75', '20', '80',
      '10', '45', '20', '80',
      '10', '45', '20', '60',
      '0', 'ENDSEC',
      '0', 'EOF'
    ].join('\n');

    const project = parseDXF(dxf, 'organic.dxf');
    expect(project.contours.length).toBeGreaterThanOrEqual(2);
    const hole = project.contours.find((c) => c.isHole);
    const outer = project.contours.find((c) => !c.isHole);
    expect(hole).toBeTruthy();
    expect(outer).toBeTruthy();
  });

  it('groups open internal lines under the enclosing outer contour partId', () => {
    const dxf = [
      '0', 'SECTION',
      '2', 'ENTITIES',
      '0', 'LWPOLYLINE', '70', '1',
      '10', '0', '20', '0',
      '10', '100', '20', '0',
      '10', '100', '20', '100',
      '10', '0', '20', '100',
      '0', 'LINE', '10', '20', '20', '50', '11', '80', '21', '50',
      '0', 'ENDSEC',
      '0', 'EOF'
    ].join('\n');

    const project = parseDXF(dxf, 'with-open-line.dxf');
    expect(project.contours).toHaveLength(2);
    expect(project.contours[0].partId).toBe(project.contours[1].partId);
  });

  it('evaluates open SPLINE with large knot domain cleanly without jumping back to start', () => {
    const dxf = [
      '0', 'SECTION',
      '2', 'ENTITIES',
      '0', 'SPLINE',
      '70', '8',
      '71', '3',
      '40', '0', '40', '0', '40', '0', '40', '0',
      '40', '1500.123456', '40', '1500.123456', '40', '1500.123456', '40', '1500.123456',
      '10', '0', '20', '10',
      '10', '35', '20', '15',
      '10', '70', '20', '5',
      '10', '100', '20', '10',
      '0', 'ENDSEC',
      '0', 'EOF'
    ].join('\n');

    const project = parseDXF(dxf, 'open-spline.dxf');
    expect(project.contours).toHaveLength(1);
    const c = project.contours[0];
    expect(c.isClosed).toBe(false);
    const first = c.segments[0];
    const last = c.segments[c.segments.length - 1];
    expect(first.x1).toBeCloseTo(0, 2);
    expect(last.x2).toBeCloseTo(100, 2);
  });

  it('unifies all contours under one partId when DXF contains open outlines', () => {
    const dxf = [
      '0', 'SECTION',
      '2', 'ENTITIES',
      '0', 'LINE', '10', '0', '20', '0', '11', '100', '21', '0',
      '0', 'LINE', '10', '120', '20', '10', '11', '160', '21', '50',
      '0', 'CIRCLE', '10', '50', '20', '30', '40', '5',
      '0', 'CIRCLE', '10', '90', '20', '30', '40', '5',
      '0', 'ENDSEC',
      '0', 'EOF'
    ].join('\n');

    const project = parseDXF(dxf, 'bee-like.dxf');
    expect(project.contours.length).toBeGreaterThanOrEqual(3);
    const partIds = new Set(project.contours.map((c) => c.partId));
    expect(partIds.size).toBe(1);
  });
});
