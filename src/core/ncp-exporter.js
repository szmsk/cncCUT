import { fmtNum, dist } from './model.js';
import {
  getOrderedContourSegments,
  buildLeadInSegments,
  buildLeadOutSegments,
  buildOvercutSegments,
  applyBridgesToSegments
} from './cam-ops.js';

function formatMotionSegment(seg) {
  if (seg.type === 'line') {
    return `G1 X${fmtNum(seg.x2)} Y${fmtNum(seg.y2)}`;
  }
  const g = seg.ccw ? 'G3' : 'G2';
  const iVal = fmtNum(seg.cx - seg.x1);
  const jVal = fmtNum(seg.cy - seg.y1);
  return `${g} X${fmtNum(seg.x2)} Y${fmtNum(seg.y2)} I${iVal} J${jVal}`;
}

function prepareContourPlan(contour) {
  const leadIn = buildLeadInSegments(contour);
  const ordered = getOrderedContourSegments(contour);
  const spans = applyBridgesToSegments(ordered, contour.bridges);
  const overcut = buildOvercutSegments(contour);
  const leadOut = buildLeadOutSegments(contour);

  const firstSpan = spans[0] || [];
  let entryPt = { x: 0, y: 0 };
  if (leadIn.length > 0) {
    entryPt = { x: leadIn[0].x1, y: leadIn[0].y1 };
  } else if (firstSpan.length > 0) {
    entryPt = { x: firstSpan[0].x1, y: firstSpan[0].y1 };
  }

  let exitPt = entryPt;
  if (leadOut.length > 0) {
    exitPt = { x: leadOut[leadOut.length - 1].x2, y: leadOut[leadOut.length - 1].y2 };
  } else if (overcut.length > 0) {
    exitPt = { x: overcut[overcut.length - 1].x2, y: overcut[overcut.length - 1].y2 };
  } else if (spans.length > 0) {
    const lastSpan = spans[spans.length - 1];
    if (lastSpan.length > 0) {
      exitPt = { x: lastSpan[lastSpan.length - 1].x2, y: lastSpan[lastSpan.length - 1].y2 };
    }
  }

  return { contour, leadIn, spans, overcut, leadOut, entryPt, exitPt };
}

/**
 * Exports a Project to Eckert DIN .NCP format with CRLF line endings.
 * @param {object} project
 * @returns {{ code: string, lineMap: Array<{ contourId: string, startLine: number, endLine: number }> }}
 */
export function exportNCP(project) {
  const lines = [];
  const lineMap = [];
  let nNum = 10;

  const emit = (body) => {
    lines.push(`N${nNum} ${body}`);
    nNum += 10;
    return lines.length; // 1-based line index
  };

  // Standard Eckert DIN header
  emit('PROGRAM');
  emit('INIT');
  emit('');
  emit('USE_PRESELECTED');

  const contours = Array.isArray(project?.contours)
    ? project.contours
        .filter((c) => c.enabled !== false && c.segments && c.segments.length > 0)
        .sort((a, b) => (a.cutOrder ?? 0) - (b.cutOrder ?? 0))
    : [];
  const byId = new Map(contours.map((c) => [c.id, c]));

  // Index chains
  const chainOfContour = new Map();
  if (Array.isArray(project?.chains)) {
    for (const ch of project.chains) {
      const activeIds = (ch.contourIds || []).filter((id) => byId.has(id));
      if (activeIds.length >= 2) {
        const normalized = {
          id: ch.id,
          contourIds: activeIds,
          links: Array.isArray(ch.links) ? ch.links : []
        };
        for (const id of activeIds) chainOfContour.set(id, normalized);
      }
    }
  }

  const visited = new Set();
  let lastFeedOverride = null;

  const emitContourBody = (plan, isFirstInBlock) => {
    const { contour, leadIn, spans, overcut, leadOut } = plan;

    if (!isFirstInBlock) {
      // Nothing extra; caller already moved torch via G1 bridge
    }

    for (const seg of leadIn) {
      emit(formatMotionSegment(seg));
    }

    for (let si = 0; si < spans.length; si++) {
      const span = spans[si];
      if (si > 0 && span.length > 0) {
        emit('TECHNOLOGY_OFF');
        emit(`G0 X${fmtNum(span[0].x1)} Y${fmtNum(span[0].y1)}`);
        emit('TECHNOLOGY_ON');
      }
      for (const seg of span) {
        emit(formatMotionSegment(seg));
      }
    }

    for (const seg of overcut) {
      emit(formatMotionSegment(seg));
    }

    for (const seg of leadOut) {
      emit(formatMotionSegment(seg));
    }
  };

  // Build ordered execution list: if a chain contains outer contours, cut all standalone holes first
  const hasOuterChain = [...chainOfContour.values()].some((ch) =>
    ch.contourIds.some((id) => {
      const m = byId.get(id);
      return m && !m.isHole;
    })
  );
  const orderedContours = hasOuterChain
    ? [
        ...contours.filter((c) => c.isHole && !chainOfContour.has(c.id)),
        ...contours.filter((c) => !(c.isHole && !chainOfContour.has(c.id)))
      ]
    : contours;

  for (const contour of orderedContours) {
    if (visited.has(contour.id)) continue;

    const chain = chainOfContour.get(contour.id);
    if (chain) {
      const members = [];
      for (const id of chain.contourIds) {
        const m = byId.get(id);
        if (m && !visited.has(m.id)) {
          visited.add(m.id);
          members.push(prepareContourPlan(m));
        }
      }
      if (members.length === 0) continue;

      const firstPlan = members[0];
      const kerfWord = firstPlan.contour.kerf === 'G41' || firstPlan.contour.kerf === 'G42'
        ? ` ${firstPlan.contour.kerf}`
        : '';

      const blockStart = emit(`G0 X${fmtNum(firstPlan.entryPt.x)} Y${fmtNum(firstPlan.entryPt.y)}${kerfWord}`);
      const feed = firstPlan.contour.feedOverride ?? 100;
      if (lastFeedOverride === null || feed !== lastFeedOverride) {
        emit(`FEEDOVR=${fmtNum(feed)}`);
        lastFeedOverride = feed;
      }
      emit('TECHNOLOGY_ON');

      let prevExit = null;
      for (let i = 0; i < members.length; i++) {
        const plan = members[i];
        let cStart = i === 0 ? blockStart : lines.length + 1;
        if (i > 0 && prevExit) {
          const waypoints = Array.isArray(chain.links?.[i - 1]) ? chain.links[i - 1] : [];
          let cur = prevExit;
          let firstMove = true;
          for (const wp of waypoints) {
            if (dist(cur.x, cur.y, wp.x, wp.y) > 1e-3) {
              const ln = emit(`G1 X${fmtNum(wp.x)} Y${fmtNum(wp.y)}`);
              if (firstMove) {
                cStart = ln;
                firstMove = false;
              }
              cur = wp;
            }
          }
          if (dist(cur.x, cur.y, plan.entryPt.x, plan.entryPt.y) > 1e-3) {
            const ln = emit(`G1 X${fmtNum(plan.entryPt.x)} Y${fmtNum(plan.entryPt.y)}`);
            if (firstMove) cStart = ln;
          }
        }
        emitContourBody(plan, i === 0);
        const cEnd = i === members.length - 1 ? lines.length + 1 : lines.length;
        lineMap.push({ contourId: plan.contour.id, startLine: cStart, endLine: cEnd });
        prevExit = plan.exitPt;
      }

      emit('TECHNOLOGY_OFF G40');
    } else {
      visited.add(contour.id);
      const plan = prepareContourPlan(contour);
      const kerfWord = contour.kerf === 'G41' || contour.kerf === 'G42' ? ` ${contour.kerf}` : '';
      const startLine = emit(`G0 X${fmtNum(plan.entryPt.x)} Y${fmtNum(plan.entryPt.y)}${kerfWord}`);

      const feed = contour.feedOverride ?? 100;
      if (lastFeedOverride === null || feed !== lastFeedOverride) {
        emit(`FEEDOVR=${fmtNum(feed)}`);
        lastFeedOverride = feed;
      }

      emit('TECHNOLOGY_ON');
      emitContourBody(plan, true);
      const endLine = emit('TECHNOLOGY_OFF G40');
      lineMap.push({ contourId: contour.id, startLine, endLine });
    }
  }

  emit('G0 X0 Y0');
  emit('DONE');
  emit('ENDPROGRAM');

  return {
    code: lines.join('\r\n'),
    lineMap
  };
}
