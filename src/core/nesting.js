/**
 * Multi-part sheet library and high-efficiency 2D auto-nesting engine for cncCUT Pro.
 * Supports multi-part quantities, 0/90/180/270 deg rotation, MaxRects multi-heuristic packing,
 * exact polygon gravity compaction, per-edge sheet margins, and remnant calculation.
 */

import {
  contourBBox,
  contourPerimeter,
  contourSignedArea,
  getSheetMargins,
  nextId,
  round2,
  fmtNum
} from './model.js';
import {
  buildLeadInSegments,
  buildLeadOutSegments,
  cloneContour,
  createDragConstraintContext,
  getPartBBox,
  movePart,
  optimizeCutOrder,
  resolveSafePartDelta,
  rotatePart,
  translateContourObj
} from './cam-ops.js';

function stripExt(filename = '') {
  return String(filename).replace(/\.(ncp|dxf|nc|cnc|txt)$/i, '').trim() || 'Detal';
}

function normalizeContoursToOrigin(contours, templateId, partName) {
  if (!Array.isArray(contours) || contours.length === 0) return null;

  const dummyPartId = nextId('tplpart');
  const cloned = contours.map((c, idx) => {
    const copy = cloneContour(c, dummyPartId, 0, 0, idx);
    copy.templateId = templateId;
    copy.partName = partName;
    return copy;
  });

  const bb = getPartBBox({ contours: cloned }, dummyPartId);
  if (!bb) return null;
  for (const c of cloned) {
    translateContourObj(c, -bb.minX, -bb.minY);
  }

  const width = round2(bb.width);
  const height = round2(bb.height);

  let area = 0;
  let perim = 0;
  for (const c of cloned) {
    perim += contourPerimeter(c.segments);
    if (!c.isHole && c.isClosed !== false) {
      area += Math.abs(contourSignedArea(c.segments));
    }
  }
  if (area <= 1e-2) {
    area = width * height;
  }

  return {
    id: templateId,
    name: partName,
    width,
    height,
    area: round2(area),
    perimeter: round2(perim),
    contours: cloned
  };
}

export function extractPartTemplates(parsedProject, sourceName = 'Detal', quantity = 1) {
  if (!parsedProject || !Array.isArray(parsedProject.contours) || parsedProject.contours.length === 0) {
    return [];
  }

  const baseName = stripExt(sourceName || parsedProject.name || 'Detal');
  const groups = new Map();
  for (const c of parsedProject.contours) {
    if (!c.segments || c.segments.length === 0) continue;
    const pid = c.partId || 'part_0';
    if (!groups.has(pid)) groups.set(pid, []);
    groups.get(pid).push(c);
  }

  const templates = [];
  const totalGroups = groups.size;
  let idx = 1;
  for (const [, cnts] of groups.entries()) {
    const tplId = nextId('tpl');
    const name = totalGroups > 1 ? `${baseName} #${idx}` : baseName;
    const norm = normalizeContoursToOrigin(cnts, tplId, name);
    if (norm) {
      templates.push({
        ...norm,
        quantity: Math.max(0, Math.floor(quantity)),
        allowRotate: true
      });
      idx++;
    }
  }
  return templates;
}

export function syncPartLibraryFromProject(project) {
  if (!project) return [];
  if (!Array.isArray(project.partLibrary)) project.partLibrary = [];

  const libMap = new Map(project.partLibrary.map((t) => [t.id, t]));
  const partGroups = new Map();
  for (const c of project.contours || []) {
    if (!c.segments || c.segments.length === 0) continue;
    const pid = c.partId || nextId('part');
    c.partId = pid;
    if (!partGroups.has(pid)) partGroups.set(pid, []);
    partGroups.get(pid).push(c);
  }

  const seenTemplatesInContours = new Map();
  for (const [, cnts] of partGroups.entries()) {
    const existingTplId = cnts.find((c) => c.templateId && libMap.has(c.templateId))?.templateId;
    if (existingTplId) {
      for (const c of cnts) {
        c.templateId = existingTplId;
        if (!c.partName) c.partName = libMap.get(existingTplId).name;
      }
      seenTemplatesInContours.set(existingTplId, (seenTemplatesInContours.get(existingTplId) || 0) + 1);
    } else {
      const tplId = nextId('tpl');
      const outer = cnts.find((c) => !c.isHole) || cnts[0];
      const projectBaseName = stripExt(project.name || '');
      const isGenericName = !outer?.name || outer.name === 'Kontur zewnętrzny' || outer.name === 'Otwór';
      const rawName = outer?.partName
        || (projectBaseName && projectBaseName !== 'Detal' ? projectBaseName : (!isGenericName ? outer.name : 'Detal'));
      const name = partGroups.size > 1 && !outer?.partName
        ? `${rawName} #${project.partLibrary.length + 1}`
        : rawName;
      const norm = normalizeContoursToOrigin(cnts, tplId, name);
      if (norm) {
        const tpl = { ...norm, quantity: 1, allowRotate: true };
        project.partLibrary.push(tpl);
        libMap.set(tplId, tpl);
        for (const c of cnts) {
          c.templateId = tplId;
          c.partName = name;
        }
        seenTemplatesInContours.set(tplId, 1);
      }
    }
  }

  // Reconcile quantities if all templates came fresh without pre-set quantities
  for (const [tplId, count] of seenTemplatesInContours.entries()) {
    const tpl = libMap.get(tplId);
    if (tpl && (!Number.isFinite(tpl.quantity) || tpl.quantity < 0)) {
      tpl.quantity = count;
    }
  }

  return project.partLibrary;
}

export function refreshTemplateFromPart(project, partId) {
  if (!project || !partId || !Array.isArray(project.partLibrary)) return false;
  const cnts = (project.contours || []).filter((c) => c.partId === partId && c.segments?.length > 0);
  if (cnts.length === 0) return false;
  const tplId = cnts.find((c) => c.templateId)?.templateId;
  if (!tplId) return false;
  const idx = project.partLibrary.findIndex((t) => t.id === tplId);
  if (idx === -1) return false;

  const old = project.partLibrary[idx];
  const norm = normalizeContoursToOrigin(cnts, tplId, old.name);
  if (!norm) return false;
  project.partLibrary[idx] = {
    ...old,
    width: norm.width,
    height: norm.height,
    area: norm.area,
    perimeter: norm.perimeter,
    contours: norm.contours
  };
  return true;
}

export function removeTemplateFromProject(project, templateId) {
  if (!project) return false;
  if (Array.isArray(project.partLibrary)) {
    project.partLibrary = project.partLibrary.filter((t) => t.id !== templateId);
  }
  const removedIds = new Set();
  project.contours = (project.contours || []).filter((c) => {
    if (c.templateId === templateId) {
      removedIds.add(c.id);
      return false;
    }
    return true;
  });
  project.contours.forEach((c, i) => {
    c.cutOrder = i;
  });
  if (Array.isArray(project.chains) && removedIds.size > 0) {
    project.chains = project.chains
      .map((ch) => ({
        ...ch,
        contourIds: ch.contourIds.filter((id) => !removedIds.has(id))
      }))
      .filter((ch) => ch.contourIds.length >= 2);
  }
  return true;
}

export function updateTemplateQuantity(project, templateId, quantity) {
  if (!project || !Array.isArray(project.partLibrary)) return false;
  const tpl = project.partLibrary.find((t) => t.id === templateId);
  if (!tpl) return false;
  tpl.quantity = Math.max(0, Math.min(1000, Math.floor(Number(quantity) || 0)));
  return true;
}

export function updateTemplateRotation(project, templateId, allowRotate) {
  if (!project || !Array.isArray(project.partLibrary)) return false;
  const tpl = project.partLibrary.find((t) => t.id === templateId);
  if (!tpl) return false;
  tpl.allowRotate = Boolean(allowRotate);
  return true;
}

// ---- MAXRECTS 2D BIN PACKING ----

function isContainedIn(a, b) {
  return a.x >= b.x - 1e-6 && a.y >= b.y - 1e-6 &&
    a.x + a.w <= b.x + b.w + 1e-6 && a.y + a.h <= b.y + b.h + 1e-6;
}

function rectsIntersect(a, b) {
  return a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 &&
    a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6;
}

function splitFreeRect(freeRects, usedNode) {
  const next = [];
  for (let i = 0; i < freeRects.length; i++) {
    const fr = freeRects[i];
    if (!rectsIntersect(fr, usedNode)) {
      next.push(fr);
      continue;
    }
    if (usedNode.x > fr.x + 1e-6) {
      next.push({ x: fr.x, y: fr.y, w: usedNode.x - fr.x, h: fr.h });
    }
    if (usedNode.x + usedNode.w < fr.x + fr.w - 1e-6) {
      next.push({
        x: usedNode.x + usedNode.w,
        y: fr.y,
        w: fr.x + fr.w - (usedNode.x + usedNode.w),
        h: fr.h
      });
    }
    if (usedNode.y > fr.y + 1e-6) {
      next.push({ x: fr.x, y: fr.y, w: fr.w, h: usedNode.y - fr.y });
    }
    if (usedNode.y + usedNode.h < fr.y + fr.h - 1e-6) {
      next.push({
        x: fr.x,
        y: usedNode.y + usedNode.h,
        w: fr.w,
        h: fr.y + fr.h - (usedNode.y + usedNode.h)
      });
    }
  }

  // Prune dominated free rectangles
  const pruned = [];
  for (let i = 0; i < next.length; i++) {
    if (next[i].w <= 1e-4 || next[i].h <= 1e-4) continue;
    let dominated = false;
    for (let j = 0; j < next.length; j++) {
      if (i !== j && isContainedIn(next[i], next[j])) {
        // Handle identical rects deterministically
        if (next[i].w === next[j].w && next[i].h === next[j].h &&
            next[i].x === next[j].x && next[i].y === next[j].y && j < i) {
          dominated = true;
          break;
        }
        if (!(next[i].w === next[j].w && next[i].h === next[j].h &&
            next[i].x === next[j].x && next[i].y === next[j].y)) {
          dominated = true;
          break;
        }
      }
    }
    if (!dominated) pruned.push(next[i]);
  }
  return pruned;
}

function findBestPlacementInFreeRects(freeRects, item, angles, heuristic, dirPref) {
  let best = null;
  for (const angle of angles) {
    const rotated90 = angle === 90 || angle === 270;
    const rw = rotated90 ? item.h : item.w;
    const rh = rotated90 ? item.w : item.h;

    for (let i = 0; i < freeRects.length; i++) {
      const fr = freeRects[i];
      if (rw > fr.w + 1e-6 || rh > fr.h + 1e-6) continue;

      let primary = 0;
      let secondary = 0;
      if (heuristic === 'LEFT-FIRST') {
        primary = fr.x;
        secondary = fr.y;
      } else if (heuristic === 'BSSF') {
        const remX = fr.w - rw;
        const remY = fr.h - rh;
        primary = Math.min(remX, remY);
        secondary = Math.max(remX, remY);
      } else if (heuristic === 'BL-X') {
        primary = fr.x + rw;
        secondary = fr.y + rh;
      } else if (heuristic === 'BL-Y') {
        primary = fr.y + rh;
        secondary = fr.x + rw;
      } else {
        // Area fit + directional bias
        primary = fr.w * fr.h - rw * rh;
        secondary = dirPref === 'x' ? fr.x : fr.y;
      }

      const tieBias = heuristic === 'LEFT-FIRST'
        ? (angle === 0 ? 0 : 1e-5)
        : (dirPref === 'x' ? fr.x * 1e-4 + fr.y * 1e-6 : fr.y * 1e-4 + fr.x * 1e-6);
      const score1 = primary + tieBias;
      const score2 = secondary;

      if (
        !best ||
        score1 < best.score1 - 1e-6 ||
        (Math.abs(score1 - best.score1) <= 1e-6 && score2 < best.score2 - 1e-6)
      ) {
        best = {
          x: fr.x,
          y: fr.y,
          w: rw,
          h: rh,
          angle,
          score1,
          score2
        };
      }
    }
  }
  return best;
}

function runMaxRectsStrategy(items, binW, binH, spacing, rotationMode, sortKey, heuristic, dirPref) {
  const sorted = items.slice().sort((a, b) => {
    if (sortKey === 'area') return b.area - a.area || Math.max(b.w, b.h) - Math.max(a.w, a.h);
    if (sortKey === 'maxside') return Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.area - a.area;
    if (sortKey === 'perim') return b.perim - a.perim || b.area - a.area;
    return b.h - a.h || b.w - a.w;
  });

  let freeRects = [{ x: 0, y: 0, w: binW, h: binH }];
  const placements = [];
  const unplaced = [];
  let maxUsedX = 0;
  let maxUsedY = 0;
  let placedArea = 0;

  for (const item of sorted) {
    let angles = [0];
    if (item.allowRotate && rotationMode !== 'none') {
      angles = rotationMode === '180' ? [0, 90, 180, 270] : [0, 90];
      // Prefer alternating 0/180 or 90/270 when full rotation is enabled for irregular shapes
    }
    // Deduplicate identical bbox dimensions for initial MaxRects placement (0 & 180 share w/h)
    const uniqueBBoxAngles = [];
    const seenDim = new Set();
    for (const a of angles) {
      const key = (a === 90 || a === 270) ? 'rot' : 'norot';
      if (!seenDim.has(key)) {
        seenDim.add(key);
        uniqueBBoxAngles.push(a);
      }
    }

    const candItem = {
      w: item.w + spacing,
      h: item.h + spacing
    };
    const match = findBestPlacementInFreeRects(freeRects, candItem, uniqueBBoxAngles, heuristic, dirPref);
    if (!match) {
      unplaced.push(item);
      continue;
    }

    // If rotationMode === '180' and odd copy index, alternate 180/270 to aid nesting
    let finalAngle = match.angle;
    if (item.allowRotate && rotationMode === '180' && (item.copyIdx % 2 === 1)) {
      finalAngle = (finalAngle + 180) % 360;
    }

    const actualW = match.w - spacing;
    const actualH = match.h - spacing;
    placements.push({
      item,
      x: match.x,
      y: match.y,
      w: actualW,
      h: actualH,
      angle: finalAngle
    });

    maxUsedX = Math.max(maxUsedX, match.x + actualW);
    maxUsedY = Math.max(maxUsedY, match.y + actualH);
    placedArea += item.area;

    freeRects = splitFreeRect(freeRects, { x: match.x, y: match.y, w: match.w, h: match.h });
  }

  return {
    placements,
    unplaced,
    placedCount: placements.length,
    placedArea,
    maxUsedX,
    maxUsedY,
    strategy: `${sortKey}/${heuristic}/${dirPref}`
  };
}

function instantiateTemplateAt(tpl, targetX, targetY, angleDeg, startCutOrder) {
  const newPartId = nextId('part');
  const tempProj = {
    contours: tpl.contours.map((c, i) => {
      const copy = cloneContour(c, newPartId, 0, 0, startCutOrder + i);
      copy.templateId = tpl.id;
      copy.partName = tpl.name;
      return copy;
    })
  };

  if (angleDeg !== 0) {
    rotatePart(tempProj, newPartId, angleDeg);
  }

  const bb = getPartBBox(tempProj, newPartId);
  if (bb) {
    movePart(tempProj, newPartId, round2(targetX - bb.minX), round2(targetY - bb.minY));
  }
  return { partId: newPartId, contours: tempProj.contours };
}

function collectExistingPartBBoxes(project) {
  const seen = new Set();
  const bbs = [];
  for (const c of project.contours || []) {
    if (c.partId && !seen.has(c.partId) && c.enabled !== false && c.segments?.length > 0) {
      seen.add(c.partId);
      const bb = getPartBBox(project, c.partId);
      if (bb) bbs.push(bb);
    }
  }
  return bbs;
}

function dedupSortedCoords(arr, tol = 2) {
  const sorted = arr.slice().sort((a, b) => a - b);
  const out = [];
  for (const v of sorted) {
    if (out.length === 0 || v - out[out.length - 1] > tol) {
      out.push(v);
    }
  }
  return out;
}

function placePiecePolygonExact(project, tpl, angles, m, spacing, dirPref = 'x') {
  const sheet = project.sheet || {};
  const sw = sheet.width ?? 3000;
  const sh = sheet.height ?? 1500;
  const existingBBs = collectExistingPartBBoxes(project);

  let existingMaxX = m.left;
  let existingMaxY = m.bottom;
  for (const eb of existingBBs) {
    if (eb.maxX > existingMaxX) existingMaxX = eb.maxX;
    if (eb.maxY > existingMaxY) existingMaxY = eb.maxY;
  }

  let bestPlacement = null;

  for (const angle of angles) {
    const inst = instantiateTemplateAt(tpl, m.left, m.bottom, angle, project.contours.length);
    const bb = getPartBBox({ contours: inst.contours }, inst.partId);
    if (!bb) continue;
    if (bb.width > sw - m.left - m.right + 0.05 || bb.height > sh - m.bottom - m.top + 0.05) {
      continue;
    }

    const maxValidX = sw - m.right - bb.width;
    const maxValidY = sh - m.top - bb.height;

    project.contours.push(...inst.contours);
    const ctx = createDragConstraintContext(project, inst.partId);
    project.contours.splice(project.contours.length - inst.contours.length, inst.contours.length);
    if (!ctx) continue;
    ctx.sheet = { ...ctx.sheet, partSpacing: spacing + 0.04 };

    // Build compact candidate list: MaxRects-style corner anchors + a small pocket sample (capped for <5ms/piece)
    const rawXs = [m.left];
    const rawYs = [m.bottom];
    for (const eb of existingBBs) {
      rawXs.push(eb.minX, eb.maxX + spacing);
      rawYs.push(eb.minY, eb.maxY + spacing);
    }
    if (existingBBs.length > 0 && existingBBs.length <= 12) {
      const spanY = Math.min(sh - m.top, existingMaxY + bb.height + spacing) - m.bottom;
      for (let k = 1; k < 4; k++) {
        rawYs.push(m.bottom + (spanY * k) / 4);
      }
    }

    const xs = dedupSortedCoords(rawXs.map((x) => Math.max(m.left, Math.min(maxValidX, x))), 4).slice(0, 14);
    const ys = dedupSortedCoords(rawYs.map((y) => Math.max(m.bottom, Math.min(maxValidY, y))), 4).slice(0, 14);

    const candidates = [];
    for (const cx of xs) {
      for (const cy of ys) {
        candidates.push({ cx, cy });
      }
    }
    candidates.sort((a, b) =>
      dirPref === 'x'
        ? (a.cx - b.cx) * 10000 + (a.cy - b.cy)
        : (a.cy - b.cy) * 10000 + (a.cx - b.cx)
    );

    let angleValidChecked = 0;
    const maxCandidatesToProbe = Math.min(candidates.length, 64);
    for (let ci = 0; ci < maxCandidatesToProbe; ci++) {
      const cand = candidates[ci];
      const dx = cand.cx - bb.minX;
      const dy = cand.cy - bb.minY;
      const probe = resolveSafePartDelta(ctx, inst.partId, dx, dy, dx, dy);
      if (
        probe.blockedByPartIds.length > 0 ||
        probe.blockedBySheet ||
        Math.abs(probe.dx - dx) > 0.05 ||
        Math.abs(probe.dy - dy) > 0.05
      ) {
        continue;
      }

      // Slide diagonally + along axes into any concave/slanted pocket!
      const sDiag = resolveSafePartDelta(ctx, inst.partId, m.left - bb.minX, m.bottom - bb.minY, dx, dy);
      const sLeft = resolveSafePartDelta(ctx, inst.partId, m.left - bb.minX, sDiag.dy, sDiag.dx, sDiag.dy);
      const sDown = resolveSafePartDelta(ctx, inst.partId, sLeft.dx, m.bottom - bb.minY, sLeft.dx, sLeft.dy);

      const fx = bb.minX + sDown.dx;
      const fy = bb.minY + sDown.dy;
      const newMaxX = Math.max(existingMaxX, fx + bb.width);
      const newMaxY = Math.max(existingMaxY, fy + bb.height);
      const envScore = newMaxX * newMaxY;
      const posScore = dirPref === 'x' ? fx * 100 + fy : fy * 100 + fx;
      const angleBias = angle === 0 ? 0 : 0.05;
      const score = envScore + posScore * 0.25 + angleBias;

      if (!bestPlacement || score < bestPlacement.score - 0.5) {
        bestPlacement = {
          angle,
          x: round2(fx),
          y: round2(fy),
          w: bb.width,
          h: bb.height,
          score
        };
      }

      angleValidChecked++;
      if (angleValidChecked >= 2) break;
    }
  }

  return bestPlacement;
}

export function appendParsedProjectToSheet(targetProject, parsedProject, sourceName, quantity = 1) {
  if (!targetProject || !parsedProject) {
    return { addedTemplates: [], placedCount: 0, unplacedCount: 0 };
  }

  syncPartLibraryFromProject(targetProject);
  const newTemplates = extractPartTemplates(parsedProject, sourceName, quantity);
  if (newTemplates.length === 0) {
    return { addedTemplates: [], placedCount: 0, unplacedCount: 0 };
  }

  const sheet = targetProject.sheet || {};
  const sw = sheet.width ?? 3000;
  const sh = sheet.height ?? 1500;
  const m = getSheetMargins(sheet);
  const enforce = sheet.enforceSafeSpacing !== false;
  const spacing = enforce ? Math.max(0, sheet.partSpacing ?? 0) : 0;

  const usableW = Math.max(0, sw - m.left - m.right);
  const usableH = Math.max(0, sh - m.bottom - m.top);

  // Seed free rectangles by subtracting already-placed parts on the sheet
  let freeRects = [{ x: 0, y: 0, w: usableW + spacing, h: usableH + spacing }];
  const existingPartIds = new Set();
  for (const c of targetProject.contours || []) {
    if (c.partId && c.enabled !== false && c.segments?.length > 0) {
      existingPartIds.add(c.partId);
    }
  }
  for (const pid of existingPartIds) {
    const bb = getPartBBox(targetProject, pid);
    if (!bb) continue;
    freeRects = splitFreeRect(freeRects, {
      x: Math.max(0, bb.minX - m.left),
      y: Math.max(0, bb.minY - m.bottom),
      w: bb.width + spacing,
      h: bb.height + spacing
    });
  }

  let placedCount = 0;
  let unplacedCount = 0;

  for (const tpl of newTemplates) {
    targetProject.partLibrary.push(tpl);
    const qty = Math.max(0, tpl.quantity || 1);

    for (let q = 0; q < qty; q++) {
      const existingCount = collectExistingPartBBoxes(targetProject).length;
      const isIrregular = tpl.area < 0.88 * tpl.width * tpl.height;
      let placedExact = null;

      if (enforce && existingCount > 0 && existingCount <= 35 && isIrregular) {
        const exactAngles = tpl.allowRotate ? [0, 180, 90, 270] : [0];
        placedExact = placePiecePolygonExact(targetProject, tpl, exactAngles, m, spacing, 'x');
      }

      if (placedExact) {
        const inst = instantiateTemplateAt(
          tpl,
          placedExact.x,
          placedExact.y,
          placedExact.angle,
          targetProject.contours.length
        );
        targetProject.contours.push(...inst.contours);
        freeRects = splitFreeRect(freeRects, {
          x: Math.max(0, placedExact.x - m.left),
          y: Math.max(0, placedExact.y - m.bottom),
          w: placedExact.w + spacing,
          h: placedExact.h + spacing
        });
        placedCount++;
        continue;
      }

      const cand = { w: tpl.width + spacing, h: tpl.height + spacing };
      const angles = tpl.allowRotate ? [0, 90] : [0];
      const match = findBestPlacementInFreeRects(freeRects, cand, angles, 'LEFT-FIRST', 'x');
      if (match) {
        const inst = instantiateTemplateAt(
          tpl,
          m.left + match.x,
          m.bottom + match.y,
          match.angle,
          targetProject.contours.length
        );
        targetProject.contours.push(...inst.contours);
        if (enforce) {
          const ctx = createDragConstraintContext(targetProject, inst.partId);
          const bbInst = getPartBBox(targetProject, inst.partId);
          if (ctx && bbInst && bbInst.minX > m.left + 0.05) {
            const leftSlide = resolveSafePartDelta(ctx, inst.partId, -(bbInst.minX - m.left), 0, 0, 0);
            if (leftSlide.dx < -0.05) {
              movePart(targetProject, inst.partId, round2(leftSlide.dx), 0);
            }
          }
        }
        const finalBb = getPartBBox(targetProject, inst.partId);
        freeRects = splitFreeRect(freeRects, {
          x: finalBb ? Math.max(0, finalBb.minX - m.left) : match.x,
          y: finalBb ? Math.max(0, finalBb.minY - m.bottom) : match.y,
          w: (finalBb ? finalBb.width : match.w - spacing) + spacing,
          h: (finalBb ? finalBb.height : match.h - spacing) + spacing
        });
        placedCount++;
      } else if (q === 0 && qty === 1 && targetProject.contours.length === 0) {
        // Empty sheet with oversized single part: place at bottom-left margin so user sees it
        const inst = instantiateTemplateAt(tpl, m.left, m.bottom, 0, targetProject.contours.length);
        targetProject.contours.push(...inst.contours);
        placedCount++;
      } else {
        unplacedCount++;
      }
    }
  }

  return { addedTemplates: newTemplates, placedCount, unplacedCount };
}

function getTemplateLeadOverhang(tpl, angleDeg = 0) {
  let minX = 0;
  let minY = 0;
  let maxX = tpl.width || 0;
  let maxY = tpl.height || 0;
  const inst = instantiateTemplateAt(tpl, 0, 0, angleDeg, 0);
  const bb = getPartBBox({ contours: inst.contours }, inst.partId);
  if (bb) {
    minX = bb.minX;
    minY = bb.minY;
    maxX = bb.maxX;
    maxY = bb.maxY;
    for (const c of inst.contours) {
      if (c.enabled === false || c.isHole) continue;
      for (const leadSegs of [buildLeadInSegments(c), buildLeadOutSegments(c)]) {
        if (leadSegs.length === 0) continue;
        const lbb = contourBBox(leadSegs);
        if (lbb.minX < minX) minX = lbb.minX;
        if (lbb.minY < minY) minY = lbb.minY;
        if (lbb.maxX > maxX) maxX = lbb.maxX;
        if (lbb.maxY > maxY) maxY = lbb.maxY;
      }
    }
    return {
      left: Math.max(0, bb.minX - minX),
      right: Math.max(0, maxX - bb.maxX),
      bottom: Math.max(0, bb.minY - minY),
      top: Math.max(0, maxY - bb.maxY)
    };
  }
  return { left: 0, right: 0, bottom: 0, top: 0 };
}

export function autoNestProject(project, options = {}) {
  if (!project || !project.sheet) {
    return {
      placedTotal: 0,
      requestedTotal: 0,
      unplacedTotal: 0,
      unplacedByTemplate: [],
      sheetUsagePct: 0,
      usedWidth: 0,
      usedHeight: 0,
      remnantRight: { width: 0, height: 0 },
      remnantTop: { width: 0, height: 0 },
      bestRemnantText: '—',
      strategyUsed: 'none'
    };
  }

  syncPartLibraryFromProject(project);

  const rotationMode = options.rotationMode || '180';
  const direction = options.direction || 'auto';
  const tightenShapes = options.tightenShapes !== false;

  const sheet = project.sheet;
  const sw = sheet.width ?? 3000;
  const sh = sheet.height ?? 1500;
  const m = getSheetMargins(sheet);
  const enforce = sheet.enforceSafeSpacing !== false;
  const spacing = enforce ? Math.max(0, sheet.partSpacing ?? 0) : 0;

  const usableW = Math.max(0, sw - m.left - m.right);
  const usableH = Math.max(0, sh - m.bottom - m.top);
  const binW = usableW + spacing;
  const binH = usableH + spacing;

  const items = [];
  const requestedByTpl = new Map();
  for (const tpl of project.partLibrary) {
    const qty = Math.max(0, Math.floor(tpl.quantity ?? 0));
    requestedByTpl.set(tpl.id, { templateId: tpl.id, name: tpl.name, requested: qty, placed: 0 });
    const oh0 = getTemplateLeadOverhang(tpl, 0);
    const oh90 = tpl.allowRotate !== false ? getTemplateLeadOverhang(tpl, 90) : oh0;
    const padX = Math.max(oh0.left + oh0.right, oh90.left + oh90.right);
    const padY = Math.max(oh0.bottom + oh0.top, oh90.bottom + oh90.top);
    for (let i = 0; i < qty; i++) {
      items.push({
        tpl,
        copyIdx: i,
        w: tpl.width + padX,
        h: tpl.height + padY,
        oh0,
        oh90,
        area: tpl.area || tpl.width * tpl.height,
        perim: tpl.perimeter || 2 * (tpl.width + tpl.height),
        allowRotate: tpl.allowRotate !== false
      });
    }
  }

  if (items.length === 0) {
    project.contours = [];
    project.chains = [];
    return {
      placedTotal: 0,
      requestedTotal: 0,
      unplacedTotal: 0,
      unplacedByTemplate: [],
      sheetUsagePct: 0,
      usedWidth: 0,
      usedHeight: 0,
      remnantRight: { width: round2(usableW), height: round2(usableH) },
      remnantTop: { width: round2(usableW), height: round2(usableH) },
      bestRemnantText: `${fmtNum(usableW)} × ${fmtNum(usableH)} mm`,
      strategyUsed: 'empty'
    };
  }

  const sortKeys = ['area', 'maxside', 'perim', 'height'];
  const heuristics = ['BSSF', 'BL-X', 'BL-Y', 'BAF'];
  const dirs = direction === 'auto' ? ['x', 'y'] : [direction];

  let best = null;
  for (const dirPref of dirs) {
    for (const sortKey of sortKeys) {
      for (const heuristic of heuristics) {
        const res = runMaxRectsStrategy(items, binW, binH, spacing, rotationMode, sortKey, heuristic, dirPref);
        const remRightArea = Math.max(0, usableW - res.maxUsedX) * usableH;
        const remTopArea = usableW * Math.max(0, usableH - res.maxUsedY);
        const remnantScore =
          direction === 'x'
            ? remRightArea
            : direction === 'y'
              ? remTopArea
              : Math.max(remRightArea, remTopArea);

        const totalScore =
          res.placedCount * 1e12 +
          res.placedArea * 1e4 +
          remnantScore * 1e-2 -
          res.maxUsedX * res.maxUsedY * 1e-4;

        if (!best || totalScore > best.totalScore) {
          best = { ...res, totalScore };
        }
      }
    }
  }

  // Materialize winning layout onto project.contours
  const newContours = [];
  const placedPartIds = [];
  for (const p of best.placements) {
    const oh = p.angle === 90 || p.angle === 270 ? (p.item.oh90 || { left: 0, bottom: 0 }) : (p.item.oh0 || { left: 0, bottom: 0 });
    const inst = instantiateTemplateAt(
      p.item.tpl,
      m.left + p.x + oh.left,
      m.bottom + p.y + oh.bottom,
      p.angle,
      newContours.length
    );
    newContours.push(...inst.contours);
    placedPartIds.push(inst.partId);
    const stat = requestedByTpl.get(p.item.tpl.id);
    if (stat) stat.placed++;
  }

  project.contours = newContours;
  project.chains = [];

  // Exact polygon gravity compaction (tucks L-shapes / slanted brackets closer when safe, time-bounded)
  const nestStartMs = Date.now();
  if (tightenShapes && enforce && placedPartIds.length > 1 && placedPartIds.length <= 45) {
    const ranked = placedPartIds
      .map((id) => getPartBBox(project, id))
      .filter(Boolean)
      .sort((a, b) => (a.minX + a.minY) - (b.minX + b.minY));

    for (let i = 1; i < ranked.length; i++) {
      if (Date.now() - nestStartMs > 250) break;
      const info = ranked[i];
      const ctx = createDragConstraintContext(project, info.partId);
      if (!ctx) continue;
      ctx.sheet = { ...ctx.sheet, partSpacing: spacing + 0.04 };
      // Diagonal slide first (allows sliding along angled edges into pockets!), then -X and -Y
      const diagSlide = resolveSafePartDelta(ctx, info.partId, -(info.minX - m.left), -(info.minY - m.bottom), 0, 0);
      if (Math.abs(diagSlide.dx) > 0.2 || Math.abs(diagSlide.dy) > 0.2) {
        movePart(project, info.partId, round2(diagSlide.dx), round2(diagSlide.dy));
      }
      const ctx2 = createDragConstraintContext(project, info.partId);
      if (ctx2) {
        ctx2.sheet = { ...ctx2.sheet, partSpacing: spacing + 0.04 };
        const curBb = getPartBBox(project, info.partId);
        const leftSlide = resolveSafePartDelta(ctx2, info.partId, -(curBb.minX - m.left), 0, 0, 0);
        if (Math.abs(leftSlide.dx) > 0.2) {
          movePart(project, info.partId, round2(leftSlide.dx), 0);
        }
      }
      const ctx3 = createDragConstraintContext(project, info.partId);
      if (ctx3) {
        ctx3.sheet = { ...ctx3.sheet, partSpacing: spacing + 0.04 };
        const curBb = getPartBBox(project, info.partId);
        const downSlide = resolveSafePartDelta(ctx3, info.partId, 0, -(curBb.minY - m.bottom), 0, 0);
        if (Math.abs(downSlide.dy) > 0.2) {
          movePart(project, info.partId, 0, round2(downSlide.dy));
        }
      }
    }
  }

  // For irregular / non-rectangular shapes, also try exact polygon sequential nesting (strict 300ms budget)
  const hasIrregular = items.some((it) => it.area < 0.88 * it.w * it.h);
  if (tightenShapes && enforce && hasIrregular && items.length > 1 && items.length <= 25 && Date.now() - nestStartMs < 250) {
    const polyDir = direction === 'auto' ? 'x' : direction;
    const polyProj = { sheet: project.sheet, contours: [] };
    const sortedItems = items.slice().sort((a, b) => b.area - a.area || Math.max(b.w, b.h) - Math.max(a.w, a.h));
    const polyPlacedIds = [];
    const polyPlacedByTpl = new Map();
    let timedOut = false;

    for (const it of sortedItems) {
      if (Date.now() - nestStartMs > 450) {
        timedOut = true;
        break;
      }
      let allowedAngles = [0];
      if (it.allowRotate && rotationMode !== 'none') {
        allowedAngles = rotationMode === '180' ? [0, 180, 90, 270] : [0, 90];
      }
      const spot = placePiecePolygonExact(polyProj, it.tpl, allowedAngles, m, spacing, polyDir);
      if (spot) {
        const inst = instantiateTemplateAt(it.tpl, spot.x, spot.y, spot.angle, polyProj.contours.length);
        polyProj.contours.push(...inst.contours);
        polyPlacedIds.push(inst.partId);
        polyPlacedByTpl.set(it.tpl.id, (polyPlacedByTpl.get(it.tpl.id) || 0) + 1);
      }
    }

    if (!timedOut) {
      let mrMaxX = m.left, mrMaxY = m.bottom;
      for (const pid of placedPartIds) {
        const bb = getPartBBox(project, pid);
        if (bb) { mrMaxX = Math.max(mrMaxX, bb.maxX); mrMaxY = Math.max(mrMaxY, bb.maxY); }
      }
      let pxMaxX = m.left, pxMaxY = m.bottom;
      for (const pid of polyPlacedIds) {
        const bb = getPartBBox(polyProj, pid);
        if (bb) { pxMaxX = Math.max(pxMaxX, bb.maxX); pxMaxY = Math.max(pxMaxY, bb.maxY); }
      }

      const mrRem = Math.max((sw - m.right - mrMaxX) * usableH, usableW * (sh - m.top - mrMaxY));
      const pxRem = Math.max((sw - m.right - pxMaxX) * usableH, usableW * (sh - m.top - pxMaxY));
      const polyWins =
        polyPlacedIds.length > placedPartIds.length ||
        (polyPlacedIds.length === placedPartIds.length && pxRem > mrRem + 1);

      if (polyWins) {
        project.contours = polyProj.contours;
        placedPartIds.length = 0;
        placedPartIds.push(...polyPlacedIds);
        for (const st of requestedByTpl.values()) {
          st.placed = polyPlacedByTpl.get(st.templateId) || 0;
        }
        best.placedCount = polyPlacedIds.length;
        best.unplaced = new Array(Math.max(0, items.length - polyPlacedIds.length));
        best.strategy = 'polygon-exact';
      }
    }
  }

  optimizeCutOrder(project);

  // Measure actual post-compaction envelope & remnants
  let maxX = m.left;
  let maxY = m.bottom;
  let trueArea = 0;
  for (const pid of placedPartIds) {
    const bb = getPartBBox(project, pid);
    if (bb) {
      if (bb.maxX > maxX) maxX = bb.maxX;
      if (bb.maxY > maxY) maxY = bb.maxY;
    }
  }
  for (const tpl of project.partLibrary) {
    const st = requestedByTpl.get(tpl.id);
    if (st) trueArea += st.placed * (tpl.area || tpl.width * tpl.height);
  }

  const usedWidth = round2(Math.max(0, maxX - m.left));
  const usedHeight = round2(Math.max(0, maxY - m.bottom));
  const remRightW = round2(Math.max(0, sw - m.right - maxX));
  const remRightH = round2(usableH);
  const remTopW = round2(usableW);
  const remTopH = round2(Math.max(0, sh - m.top - maxY));

  const rightArea = remRightW * remRightH;
  const topArea = remTopW * remTopH;
  const bestRemnantText =
    rightArea >= topArea
      ? `${fmtNum(remRightW)} × ${fmtNum(remRightH)} mm (prawa)`
      : `${fmtNum(remTopW)} × ${fmtNum(remTopH)} mm (góra)`;

  const unplacedByTemplate = [];
  for (const st of requestedByTpl.values()) {
    const unplaced = Math.max(0, st.requested - st.placed);
    if (unplaced > 0) {
      unplacedByTemplate.push({ ...st, unplaced });
    }
  }

  const sheetArea = Math.max(1, sw * sh);
  return {
    placedTotal: best.placedCount,
    requestedTotal: items.length,
    unplacedTotal: best.unplaced.length,
    unplacedByTemplate,
    sheetUsagePct: round2((trueArea / sheetArea) * 100),
    usedWidth,
    usedHeight,
    remnantRight: { width: remRightW, height: remRightH },
    remnantTop: { width: remTopW, height: remTopH },
    bestRemnantText,
    strategyUsed: best.strategy
  };
}
