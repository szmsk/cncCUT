import {
  contourBBox,
  contourPerimeter,
  contourSignedArea,
  createContour,
  createDefaultLeadIn,
  createDefaultLeadOut,
  createDefaultSheet,
  createProject,
  dist,
  fmtNum,
  nextId,
  pointAtSegment,
  round2
} from '../core/model.js';
import { parseNCP } from '../core/ncp-parser.js';
import { parseDXF } from '../core/dxf-importer.js';
import { exportNCP } from '../core/ncp-exporter.js';
import {
  addBridge,
  applyCommonLineCut,
  arrayNestPart,
  arrayNestPartSafe,
  autoAddBridges,
  autoPackParts,
  batchResizeHoles,
  clampPartInsideSheet,
  clearBridges,
  computeProjectStats,
  createChain,
  deleteContour,
  expandMatchingHolesInPart,
  getPartBBox,
  mirrorPart,
  moveContour,
  moveContours,
  movePart,
  movePartSafe,
  optimizeCutOrder,
  reconcileSafeSpacing,
  removeBridge,
  removeChain,
  reorderContour,
  resizeHole,
  reverseContourDirection,
  rotatePart,
  setContourSide,
  setPiercePoint,
  unlinkContourFromChain,
  validateSheetBounds
} from '../core/cam-ops.js';
import {
  appendParsedProjectToSheet,
  autoNestProject,
  refreshTemplateFromPart,
  removeTemplateFromProject,
  syncPartLibraryFromProject,
  updateTemplateQuantity,
  updateTemplateRotation
} from '../core/nesting.js';
import { CanvasEngine } from './canvas-engine.js';

const MAX_HISTORY = 40;

const BUILTIN_PRESETS = {
  '3000x1500_ST37_2': { width: 3000, height: 1500, material: 'ST37', thickness: 2.0 },
  '2500x1250_ST37_2': { width: 2500, height: 1250, material: 'ST37', thickness: 2.0 },
  '2000x1000_ST37_3': { width: 2000, height: 1000, material: 'ST37', thickness: 3.0 },
  '4000x2000_ST37_4': { width: 4000, height: 2000, material: 'ST37', thickness: 4.0 }
};

const TOOL_HINTS = {
  select: 'Narzędzie: <strong>Wybierz</strong> — kliknij kontur (<strong>Shift+klik</strong>: zaznacz wiele), kółko myszy przybliża, środkowy/prawy/Spacja przesuwa widok',
  move: 'Narzędzie: <strong>Przesuń detal</strong> — przeciągnij dowolny kontur, aby przesunąć cały detal na arkuszu',
  pierce: 'Narzędzie: <strong>Punkt wpalenia</strong> — kliknij w dowolne miejsce na konturze, aby przenieść wpalenie',
  bridge: 'Narzędzie: <strong>Mostek</strong> — kliknij kontur, aby dodać mikro-złącze (kliknij przy mostku, aby usunąć)',
  chain: 'Narzędzie: <strong>Połącz wpalenia</strong> — klikaj kontury (klik w puste pole dodaje punkt pośredni trasy), a następnie zatwierdź',
  ruler: 'Narzędzie: <strong>Linijka</strong> — najedź na otwór (środek), narożnik lub krawędź; <strong>Shift</strong> blokuje linię prostą poziom/pion'
};

// ---- STATE ----
const state = {
  project: null,
  selectedContourId: null,
  selectedContourIds: new Set(),
  tool: 'select',
  leftTab: 'sheet',
  contourFilter: 'all',
  chainPendingIds: [],
  chainPendingLinks: [],
  chainCurrentWaypoints: [],
  undoStack: [],
  redoStack: [],
  lastLineMap: null,
  settings: null,
  lastNestReport: null
};

let engine = null;

// ---- DOM HELPERS ----
const $ = (id) => document.getElementById(id);

function cloneProject(proj) {
  if (typeof structuredClone === 'function') {
    return structuredClone(proj);
  }
  return JSON.parse(JSON.stringify(proj));
}

function showToast(msg, kind = 'info', durationMs = 3000) {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}

// ---- DEFAULT SAMPLE PROJECT ----
function createEmptyProject(defaultSheetOverrides = null) {
  const sheet = { ...createDefaultSheet(), ...(defaultSheetOverrides || {}) };
  return createProject({
    name: 'Nowy arkusz.ncp',
    sheet,
    contours: []
  });
}

function createSampleProject(defaultSheetOverrides = null) {
  const sheet = { ...createDefaultSheet(), ...(defaultSheetOverrides || {}) };
  const partId = nextId('part');

  const mkCircle = (cx, cy, r, order, name) =>
    createContour({
      partId,
      name,
      isClosed: true,
      isHole: true,
      kerf: 'G41',
      cutOrder: order,
      segments: [
        {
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
        }
      ]
    });

  const hole1 = mkCircle(120, 150, 14, 0, 'Otwór Ø28 (1)');
  const hole2 = mkCircle(320, 150, 14, 1, 'Otwór Ø28 (2)');

  // Outer rectangle 360 x 200 mm in CW order for G41 outward offset
  const outer = createContour({
    partId,
    name: 'Płyta mocująca 360×200',
    isClosed: true,
    isHole: false,
    kerf: 'G41',
    cutOrder: 2,
    segments: [
      { type: 'line', x1: 40, y1: 50, x2: 40, y2: 250 },
      { type: 'line', x1: 40, y1: 250, x2: 400, y2: 250 },
      { type: 'line', x1: 400, y1: 250, x2: 400, y2: 50 },
      { type: 'line', x1: 400, y1: 50, x2: 40, y2: 50 }
    ]
  });

  return createProject({
    name: 'Przykładowa_płyta.ncp',
    filePath: null,
    sheet,
    contours: [hole1, hole2, outer],
    chains: []
  });
}

// ---- HISTORY / UNDO / REDO ----
function pushUndoSnapshot() {
  if (!state.project) return;
  state.undoStack.push({
    project: cloneProject(state.project),
    selectedContourId: state.selectedContourId
  });
  if (state.undoStack.length > MAX_HISTORY) {
    state.undoStack.shift();
  }
  state.redoStack.length = 0;
  updateHistoryButtons();
}

function undo() {
  if (state.undoStack.length === 0) return;
  state.redoStack.push({
    project: cloneProject(state.project),
    selectedContourId: state.selectedContourId
  });
  const snap = state.undoStack.pop();
  state.project = snap.project;
  state.selectedContourId = snap.selectedContourId;
  syncAfterProjectMutation({ fit: false });
  showToast('Cofnięto ostatnią zmianę', 'info', 1600);
}

function redo() {
  if (state.redoStack.length === 0) return;
  state.undoStack.push({
    project: cloneProject(state.project),
    selectedContourId: state.selectedContourId
  });
  const snap = state.redoStack.pop();
  state.project = snap.project;
  state.selectedContourId = snap.selectedContourId;
  syncAfterProjectMutation({ fit: false });
  showToast('Ponowiono zmianę', 'info', 1600);
}

function updateHistoryButtons() {
  $('btn-undo').disabled = state.undoStack.length === 0;
  $('btn-redo').disabled = state.redoStack.length === 0;
}

function applyMutation(fn, { fit = false } = {}) {
  pushUndoSnapshot();
  const maybeProj = fn(state.project);
  if (maybeProj && Array.isArray(maybeProj.contours)) {
    state.project = maybeProj;
  }
  syncAfterProjectMutation({ fit });
}

function syncAfterProjectMutation({ fit = false } = {}) {
  const existingIds = new Set((state.project?.contours || []).map((c) => c.id));
  state.selectedContourIds = new Set([...state.selectedContourIds].filter((id) => existingIds.has(id)));
  if (state.selectedContourId && !existingIds.has(state.selectedContourId)) {
    state.selectedContourId = state.selectedContourIds.size > 0 ? [...state.selectedContourIds].pop() : null;
  }
  if (state.selectedContourId && !state.selectedContourIds.has(state.selectedContourId)) {
    state.selectedContourIds.add(state.selectedContourId);
  }
  engine.selectedContourId = state.selectedContourId;
  engine.selectedContourIds = new Set(state.selectedContourIds);
  if (fit) {
    engine.setProject(state.project, { fit: true });
  } else {
    engine.project = state.project;
    engine.refreshGeometry({ resetSim: true });
  }
  updateAllUI();
}

function getSelectedContour() {
  if (!state.project || !state.selectedContourId) return null;
  return state.project.contours.find((c) => c.id === state.selectedContourId) || null;
}

function getActivePartId() {
  const sel = getSelectedContour();
  if (sel?.partId) return sel.partId;
  const first = state.project?.contours?.[0];
  return first?.partId || null;
}

// ---- UI UPDATES ----
function switchLeftTab(tab) {
  state.leftTab = tab;
  document.querySelectorAll('[data-left-tab]').forEach((b) => {
    const active = b.dataset.leftTab === tab;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  $('left-tab-sheet').classList.toggle('active', tab === 'sheet');
  $('left-tab-nesting')?.classList.toggle('active', tab === 'nesting');
  $('left-tab-contours').classList.toggle('active', tab === 'contours');
}

function updateAllUI() {
  if (state.project) {
    syncPartLibraryFromProject(state.project);
  }
  $('project-filename').textContent = state.project?.name || 'Nowy projekt';
  updateHistoryButtons();
  updateSheetForm();
  updatePartLibraryUI();
  updateContourList();
  updateInspector();
  updateStatsAndStatus();
  updateNcpCodeView();
}

function updatePartLibraryUI() {
  const listEl = $('part-lib-list');
  const countEl = $('part-lib-count');
  const reportEl = $('nesting-report-card');
  if (!listEl || !countEl) return;

  const lib = state.project?.partLibrary || [];
  const totalQty = lib.reduce((acc, t) => acc + Math.max(0, Math.floor(t.quantity || 0)), 0);
  countEl.textContent = `${totalQty} szt.`;

  listEl.innerHTML = '';
  if (lib.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'part-lib-empty';
    empty.textContent = 'Brak detali. Kliknij „+ Dodaj detale” lub upuść pliki .NCP / .DXF, aby ułożyć je na jednym arkuszu.';
    listEl.appendChild(empty);
  } else {
    const frag = document.createDocumentFragment();
    for (const tpl of lib) {
      const card = document.createElement('div');
      card.className = 'part-lib-card';

      const top = document.createElement('div');
      top.className = 'part-lib-top';

      const nameEl = document.createElement('span');
      nameEl.className = 'part-lib-name';
      nameEl.textContent = tpl.name || 'Detal';
      nameEl.title = `${tpl.name} (${fmtNum(tpl.width)} × ${fmtNum(tpl.height)} mm)`;

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'tiny-btn danger';
      delBtn.textContent = '×';
      delBtn.title = 'Usuń detal i wszystkie jego kopie z arkusza';
      delBtn.addEventListener('click', () => {
        applyMutation((proj) => removeTemplateFromProject(proj, tpl.id));
        state.lastNestReport = null;
        showToast(`Usunięto detal: ${tpl.name}`, 'info', 1600);
      });

      top.append(nameEl, delBtn);

      const dimsEl = document.createElement('div');
      dimsEl.className = 'part-lib-dims num';
      dimsEl.textContent = `${fmtNum(tpl.width)} × ${fmtNum(tpl.height)} mm`;

      const ctrls = document.createElement('div');
      ctrls.className = 'part-lib-controls';

      const qtyWrap = document.createElement('label');
      qtyWrap.className = 'part-qty-wrap';
      qtyWrap.innerHTML = '<span>Ilość:</span>';
      const qtyInp = document.createElement('input');
      qtyInp.type = 'number';
      qtyInp.className = 'part-qty-input num';
      qtyInp.min = '0';
      qtyInp.max = '500';
      qtyInp.step = '1';
      qtyInp.value = String(tpl.quantity ?? 1);
      qtyInp.addEventListener('change', (e) => {
        const q = Math.max(0, Math.min(500, Math.floor(Number(e.target.value) || 0)));
        e.target.value = String(q);
        applyMutation((proj) => updateTemplateQuantity(proj, tpl.id, q));
      });
      const pcsSpan = document.createElement('span');
      pcsSpan.textContent = 'szt.';
      qtyWrap.append(qtyInp, pcsSpan);

      const rotBtn = document.createElement('button');
      rotBtn.type = 'button';
      rotBtn.className = 'part-rot-btn active';
      rotBtn.textContent = '↻ Obrót 90°';
      rotBtn.title = 'Obróć detal na arkuszu o 90°';
      rotBtn.addEventListener('click', () => {
        applyMutation((proj) => {
          const partIds = new Set();
          for (const c of proj.contours || []) {
            if (c.partId && (c.templateId === tpl.id || (!c.templateId && proj.partLibrary?.length === 1))) {
              partIds.add(c.partId);
            }
          }
          let firstPid = null;
          for (const pid of partIds) {
            if (!firstPid) firstPid = pid;
            rotatePart(proj, pid, 90);
            clampPartInsideSheet(proj, pid);
          }
          if (firstPid) {
            refreshTemplateFromPart(proj, firstPid);
          } else if (Array.isArray(tpl.contours) && tpl.contours.length > 0) {
            const tmpProj = { sheet: proj.sheet, contours: tpl.contours };
            const pid = tpl.contours[0].partId;
            rotatePart(tmpProj, pid, 90);
            const bb = getPartBBox(tmpProj, pid);
            if (bb) {
              tpl.width = round2(bb.width);
              tpl.height = round2(bb.height);
            }
          }
          reconcileSafeSpacing(proj);
        });
      });

      ctrls.append(qtyWrap, rotBtn);
      card.append(top, dimsEl, ctrls);
      frag.appendChild(card);
    }
    listEl.appendChild(frag);
  }

  if (reportEl) {
    const r = state.lastNestReport;
    if (!r) {
      reportEl.classList.add('hidden');
      reportEl.innerHTML = '';
    } else {
      reportEl.classList.remove('hidden');
      reportEl.classList.toggle('warn', r.unplacedTotal > 0);
      reportEl.innerHTML = `
        <div class="nesting-report-row num"><span>Ułożono sztuk:</span><strong>${r.placedTotal} / ${r.requestedTotal}</strong></div>
        <div class="nesting-report-row num"><span>Wykorzystanie:</span><strong>${r.sheetUsagePct.toFixed(1)}%</strong></div>
        <div class="nesting-report-row num"><span>Największa resztka:</span><strong>${r.bestRemnantText}</strong></div>
        ${r.unplacedTotal > 0 ? `<div class="nesting-report-row"><span>Nie zmieściło się:</span><strong>${r.unplacedTotal} szt.</strong></div>` : ''}
      `;
    }
  }
}

function updateSheetForm() {
  const s = state.project?.sheet;
  if (!s) return;

  $('sheet-width').value = s.width;
  $('sheet-height').value = s.height;
  $('sheet-thickness').value = s.thickness;
  $('sheet-material').value = s.material || 'ST37';
  $('sheet-margin').value = s.margin ?? 10;
  $('sheet-spacing').value = s.partSpacing ?? 8;
  if ($('tb-safe-edge') && document.activeElement !== $('tb-safe-edge')) {
    $('tb-safe-edge').value = s.margin ?? 10;
  }
  if ($('tb-safe-part') && document.activeElement !== $('tb-safe-part')) {
    $('tb-safe-part').value = s.partSpacing ?? 8;
  }
  const perEdge = Boolean(s.usePerEdgeMargins);
  if ($('sheet-per-edge-toggle')) $('sheet-per-edge-toggle').checked = perEdge;
  if ($('per-edge-margins-grid')) $('per-edge-margins-grid').classList.toggle('hidden', !perEdge);
  if ($('sheet-margin-left')) $('sheet-margin-left').value = s.marginLeft ?? s.margin ?? 10;
  if ($('sheet-margin-right')) $('sheet-margin-right').value = s.marginRight ?? s.margin ?? 10;
  if ($('sheet-margin-bottom')) $('sheet-margin-bottom').value = s.marginBottom ?? s.margin ?? 10;
  if ($('sheet-margin-top')) $('sheet-margin-top').value = s.marginTop ?? s.margin ?? 10;

  const safeLocked = s.enforceSafeSpacing !== false;
  if ($('sheet-safe-lock')) $('sheet-safe-lock').checked = safeLocked;
  if ($('btn-safe-lock')) {
    $('btn-safe-lock').classList.toggle('active', safeLocked);
    $('btn-safe-lock').setAttribute('aria-pressed', String(safeLocked));
  }
  if ($('safe-spacing-pill')) {
    $('safe-spacing-pill').classList.toggle('unlocked', !safeLocked);
  }
  if ($('sheet-summary-main')) {
    $('sheet-summary-main').textContent = `${fmtNum(s.width)} × ${fmtNum(s.height)} mm • ${s.material || 'ST37'} (${fmtNum(s.thickness)} mm)`;
  }
  if ($('sheet-summary-sub')) {
    const edgeLabel = s.usePerEdgeMargins
      ? `L:${fmtNum(s.marginLeft)} P:${fmtNum(s.marginRight)} D:${fmtNum(s.marginBottom)} G:${fmtNum(s.marginTop)} mm`
      : `${fmtNum(s.margin ?? 10)} mm`;
    $('sheet-summary-sub').textContent = `Krawędź: ${edgeLabel} • Detale: ${fmtNum(s.partSpacing ?? 8)} mm`;
  }

  // Match preset dropdown
  const presetSel = $('sheet-preset');
  let matched = 'custom';
  for (const opt of presetSel.options) {
    if (opt.value === 'custom') continue;
    const p = getPresetByKey(opt.value);
    if (
      p &&
      Math.abs((p.width ?? 0) - s.width) < 0.1 &&
      Math.abs((p.height ?? 0) - s.height) < 0.1 &&
      Math.abs((p.thickness ?? 0) - s.thickness) < 0.05 &&
      (p.material || '').toUpperCase() === (s.material || '').toUpperCase()
    ) {
      matched = opt.value;
      break;
    }
  }
  presetSel.value = matched;

  const partId = getActivePartId();
  const partContours = partId ? state.project.contours.filter((c) => c.partId === partId) : [];
  $('active-part-label').textContent = partId ? `${partContours.length} kont.` : 'Brak detalu';
}

function getPresetByKey(key) {
  if (BUILTIN_PRESETS[key]) return BUILTIN_PRESETS[key];
  const extra = state.settings?.sheetPresets || [];
  const idx = key.startsWith('settings_') ? Number(key.slice(9)) : -1;
  return idx >= 0 ? extra[idx] || null : null;
}

function updateContourList() {
  const listEl = $('contour-list');
  listEl.innerHTML = '';
  if (!state.project) return;

  let bounds;
  try {
    bounds = validateSheetBounds(state.project);
  } catch {
    bounds = { outOfBoundsIds: [] };
  }
  const oobSet = new Set(bounds.outOfBoundsIds || []);
  const chainMap = new Map();
  for (let i = 0; i < (state.project.chains || []).length; i++) {
    const ch = state.project.chains[i];
    for (const cid of ch.contourIds || []) {
      chainMap.set(cid, i + 1);
    }
  }

  const sorted = state.project.contours
    .slice()
    .sort((a, b) => (a.cutOrder ?? 0) - (b.cutOrder ?? 0));

  const filtered = sorted.filter((c) => {
    if (state.contourFilter === 'holes') return c.isHole;
    if (state.contourFilter === 'outers') return !c.isHole;
    return true;
  });

  $('contour-count-badge').textContent = String(filtered.length);

  const frag = document.createDocumentFragment();
  for (const c of filtered) {
    const item = document.createElement('div');
    item.className = 'contour-item';
    if (state.selectedContourIds.has(c.id) || c.id === state.selectedContourId) item.classList.add('selected');
    if (oobSet.has(c.id)) item.classList.add('oob');
    if (c.enabled === false) item.classList.add('disabled');
    item.dataset.id = c.id;

    const orderPill = document.createElement('span');
    orderPill.className = 'order-pill num';
    orderPill.textContent = `#${(c.cutOrder ?? 0) + 1}`;

    const info = document.createElement('div');
    info.className = 'contour-main-info';

    const titleRow = document.createElement('div');
    titleRow.className = 'contour-title-row';
    const labelName = c.circleInfo
      ? `Otwór Ø${fmtNum(c.circleInfo.diameter)} mm`
      : c.name || (c.isHole ? 'Otwór' : 'Kontur zewnętrzny');
    titleRow.textContent = labelName;

    const subRow = document.createElement('div');
    subRow.className = 'contour-sub-row num';
    const perim = contourPerimeter(c.segments || []);
    const chainNum = chainMap.get(c.id);
    const parts = [
      c.isHole ? 'Otwór' : 'Zewn.',
      c.kerf || 'G41',
      `${fmtNum(perim)} mm`
    ];
    if (c.bridges?.length) parts.push(`M:${c.bridges.length}`);
    if (chainNum) parts.push(`Ł:${chainNum}`);
    subRow.textContent = parts.join(' • ');

    info.appendChild(titleRow);
    info.appendChild(subRow);

    const actions = document.createElement('div');
    actions.className = 'contour-actions';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'tiny-btn';
    upBtn.title = 'Przesuń wcześniej w kolejności cięcia';
    upBtn.textContent = '↑';
    upBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applyMutation((proj) => reorderContour(proj, c.id, -1));
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'tiny-btn';
    downBtn.title = 'Przesuń później w kolejności cięcia';
    downBtn.textContent = '↓';
    downBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applyMutation((proj) => reorderContour(proj, c.id, 1));
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'tiny-btn danger';
    delBtn.title = 'Usuń kontur';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      applyMutation((proj) => deleteContour(proj, c.id));
    });

    actions.appendChild(upBtn);
    actions.appendChild(downBtn);
    actions.appendChild(delBtn);

    item.appendChild(orderPill);
    item.appendChild(info);
    item.appendChild(actions);

    item.addEventListener('click', (e) => {
      selectContour(c.id, { shiftKey: e.shiftKey || e.ctrlKey || e.metaKey });
    });

    frag.appendChild(item);
  }
  listEl.appendChild(frag);
}

function updateInspector() {
  const c = getSelectedContour();
  const emptyEl = $('inspector-empty');
  const contentEl = $('inspector-content');
  const badgeEl = $('insp-type-badge');

  if (!c) {
    emptyEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    badgeEl.className = 'mini-badge';
    badgeEl.textContent = 'Brak wyboru';
    return;
  }

  emptyEl.classList.add('hidden');
  contentEl.classList.remove('hidden');

  const multiCount = state.selectedContourIds.size;
  const multiSuffix = multiCount > 1 ? ` (+${multiCount - 1})` : '';
  const isOob = engine?.outOfBoundsSet?.has(c.id);
  if (isOob) {
    badgeEl.className = 'mini-badge oob';
    badgeEl.textContent = `Poza arkuszem!${multiSuffix}`;
  } else if (c.isHole) {
    badgeEl.className = 'mini-badge hole';
    badgeEl.textContent = `Otwór${multiSuffix}`;
  } else {
    badgeEl.className = 'mini-badge outer';
    badgeEl.textContent = `Zewnętrzny${multiSuffix}`;
  }

  const moveContourBtn = $('btn-move-contour');
  if (moveContourBtn) {
    moveContourBtn.textContent = multiCount > 1 ? `Przesuń zaznaczone (${multiCount})` : 'Przesuń kontur';
  }
  const delContourBtn = $('btn-delete-contour');
  if (delContourBtn) {
    delContourBtn.textContent = multiCount > 1 ? `Usuń zaznaczone (${multiCount})` : 'Usuń zaznaczony kontur';
  }

  $('insp-name').textContent = c.name || (c.isHole ? 'Otwór' : 'Kontur zewnętrzny');
  $('insp-enabled').checked = c.enabled !== false;

  const bb = contourBBox(c.segments || []);
  const perim = contourPerimeter(c.segments || []);
  $('insp-meta-summary').innerHTML = `
    <span>Obwód: ${fmtNum(perim)} mm</span>
    <span>Wymiar: ${fmtNum(bb.width)}×${fmtNum(bb.height)} mm</span>
    <span>Seg: ${(c.segments || []).length}</span>
  `;

  // Circle hole diameter block
  const holeBlock = $('insp-hole-block');
  if (c.circleInfo) {
    holeBlock.classList.remove('hidden');
    $('insp-hole-dia').value = fmtNum(c.circleInfo.diameter);
  } else {
    holeBlock.classList.add('hidden');
  }

  // Direction CW/CCW
  const area = contourSignedArea(c.segments || []);
  const isCCW = area >= 0;
  $('insp-dir-label').textContent = isCCW ? 'CCW (G3)' : 'CW (G2)';
  $('insp-kerf').value = c.kerf || 'G41';
  if ($('insp-contour-side')) $('insp-contour-side').value = c.isHole ? 'hole' : 'outer';
  $('insp-feed-ovr').value = c.feedOverride ?? 100;

  // Lead-In
  const li = { ...createDefaultLeadIn(c.isHole), ...(c.leadIn || {}) };
  $('insp-leadin-type').value = li.type === 'none' ? 'none' : (li.type === 'arc' || li.type === 'linear-arc' ? 'arc' : 'linear');
  $('insp-leadin-len').value = li.length ?? 8;
  $('insp-leadin-angle').value = li.angle ?? 90;
  $('insp-leadin-radius').value = li.arcRadius ?? 4;
  $('insp-leadin-overcut').value = li.overcut ?? 0;

  // Lead-Out
  const lo = { ...createDefaultLeadOut(c.isHole), ...(c.leadOut || {}) };
  $('insp-leadout-type').value = lo.type === 'none' ? 'none' : (lo.type === 'arc' ? 'arc' : 'linear');
  $('insp-leadout-len').value = lo.length ?? 4;
  $('insp-leadout-angle').value = lo.angle ?? 90;
  $('insp-leadout-radius').value = lo.arcRadius ?? 3;
  syncLeadFieldVisibility();

  // Bridges list (shown only when contour has bridges)
  const bridgeList = $('insp-bridge-list');
  bridgeList.innerHTML = '';
  const bridges = c.bridges || [];
  $('insp-bridges-section')?.classList.toggle('hidden', bridges.length === 0);
  if (bridges.length > 0) {
    bridges.forEach((b, idx) => {
      const row = document.createElement('div');
      row.className = 'bridge-row';
      const lbl = document.createElement('span');
      lbl.textContent = `#${idx + 1} • seg ${b.segIndex + 1} (t=${Number(b.t).toFixed(2)}) • ${fmtNum(b.width || 3)} mm`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tiny-btn danger';
      btn.textContent = '×';
      btn.title = 'Usuń mostek';
      btn.addEventListener('click', () => {
        applyMutation(() => removeBridge(c, b.id));
      });
      row.appendChild(lbl);
      row.appendChild(btn);
      bridgeList.appendChild(row);
    });
  }

  // Chain status (shown only when contour belongs to a chain)
  const activeChain = (state.project.chains || []).find((ch) => (ch.contourIds || []).includes(c.id));
  $('insp-chain-section')?.classList.toggle('hidden', !activeChain);
  if (activeChain) {
    const pos = activeChain.contourIds.indexOf(c.id) + 1;
    $('insp-chain-status').textContent = `Połączono w łańcuchu (${pos}/${activeChain.contourIds.length} konturów).`;
    $('btn-unlink-chain').disabled = false;
    $('btn-remove-chain').disabled = false;
  } else {
    $('insp-chain-status').textContent = 'Kontur nie należy do żadnego łańcucha.';
    $('btn-unlink-chain').disabled = true;
    $('btn-remove-chain').disabled = true;
  }
}

function updateStatsAndStatus() {
  if (!state.project) return;
  let stats;
  try {
    stats = computeProjectStats(state.project);
  } catch {
    stats = {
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

  const secTotal = Math.round(stats.estimatedTimeSec || 0);
  const mins = Math.floor(secTotal / 60);
  const secs = secTotal % 60;
  const timeStr = mins > 0 ? `${mins}m ${secs}s` : `${secs} s`;

  $('status-stats').innerHTML = `
    <span>Cięcie: <strong>${((stats.cutLengthMm || 0) / 1000).toFixed(2)} m</strong></span>
    <span>G0: <strong>${((stats.rapidLengthMm || 0) / 1000).toFixed(2)} m</strong></span>
    <span>Wpalenia: <strong>${stats.pierceCount ?? 0}</strong></span>
    <span>Otwory: <strong>${stats.holeCount ?? 0}</strong></span>
    <span>Zewn.: <strong>${stats.outerCount ?? 0}</strong></span>
    <span>Czas: <strong>${timeStr}</strong></span>
    <span>Arkusz: <strong>${(stats.sheetUsagePct || 0).toFixed(1)}%</strong></span>
  `;

  const oobCount = stats.outOfBoundsIds?.length || 0;
  const overlapCount = stats.overlaps?.length || 0;
  const pill = $('status-bounds-pill');
  if (oobCount > 0 && overlapCount > 0) {
    pill.className = 'bounds-pill warn';
    pill.textContent = `Poza arkuszem: ${oobCount} | Kolizje: ${overlapCount}`;
  } else if (oobCount > 0) {
    pill.className = 'bounds-pill warn';
    pill.textContent = `Poza arkuszem: ${oobCount}`;
  } else if (overlapCount > 0) {
    pill.className = 'bounds-pill warn';
    pill.textContent = `Kolizje / odstęp: ${overlapCount}`;
  } else {
    pill.className = 'bounds-pill ok';
    pill.textContent = 'Mieści się na arkuszu';
  }
}

function resolveLineContourId(lineMap, lineIdx, lineNumStr) {
  if (!lineMap) return null;
  if (Array.isArray(lineMap)) {
    const lineNo = lineIdx + 1;
    for (const entry of lineMap) {
      if (entry && typeof entry === 'object' && Number.isFinite(entry.startLine) && Number.isFinite(entry.endLine)) {
        if (lineNo >= entry.startLine && lineNo <= entry.endLine) {
          return entry.contourId || null;
        }
      }
    }
    const direct = lineMap[lineIdx];
    return typeof direct === 'string' ? direct : direct?.contourId || null;
  }
  if (lineMap instanceof Map) {
    return lineMap.get(lineIdx) || lineMap.get(lineIdx + 1) || (lineNumStr ? lineMap.get(lineNumStr) : null) || null;
  }
  const byIdx = lineMap[lineIdx] ?? lineMap[lineIdx + 1] ?? (lineNumStr ? lineMap[lineNumStr] : null);
  return typeof byIdx === 'string' ? byIdx : byIdx?.contourId || null;
}

function updateNcpCodeView() {
  const viewer = $('ncp-viewer');
  viewer.innerHTML = '';
  if (!state.project) return;

  let code = '';
  let lineMap = null;
  try {
    const res = exportNCP(state.project);
    code = res?.code || '';
    lineMap = res?.lineMap || null;
  } catch (err) {
    viewer.textContent = `Błąd generowania NCP: ${err.message}`;
    return;
  }

  state.lastLineMap = lineMap;
  const lines = code.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  $('ncp-lines-count').textContent = `${lines.length} linii`;

  const frag = document.createDocumentFragment();
  let firstActiveRow = null;

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const lineMatch = text.match(/^(N\d+)/);
    const contourId = resolveLineContourId(lineMap, i, lineMatch ? lineMatch[1] : null);

    const row = document.createElement('div');
    row.className = 'ncp-line';
    if (contourId) {
      row.dataset.contourId = contourId;
      if (contourId === state.selectedContourId) {
        row.classList.add('active-contour');
        if (!firstActiveRow) firstActiveRow = row;
      }
    }

    const numSpan = document.createElement('span');
    numSpan.className = 'ncp-lnum';
    numSpan.textContent = String(i + 1);

    const textSpan = document.createElement('span');
    textSpan.className = 'ncp-ltext';
    if (text.includes('TECHNOLOGY_ON')) textSpan.classList.add('kw-tech-on');
    else if (text.includes('TECHNOLOGY_OFF')) textSpan.classList.add('kw-tech-off');
    else if (/\bG0\b/.test(text)) textSpan.classList.add('kw-rapid');
    else if (/\bG[123]\b/.test(text)) textSpan.classList.add('kw-cut');
    textSpan.textContent = text;

    row.appendChild(numSpan);
    row.appendChild(textSpan);

    row.addEventListener('click', () => {
      if (contourId) {
        selectContour(contourId, { scrollCode: false });
      }
    });

    frag.appendChild(row);
  }

  viewer.appendChild(frag);
  if (firstActiveRow) {
    firstActiveRow.scrollIntoView({ block: 'nearest' });
  }
}

function highlightCodeForSelection() {
  const viewer = $('ncp-viewer');
  let firstRow = null;
  for (const row of viewer.children) {
    const match = Boolean(state.selectedContourId && row.dataset.contourId === state.selectedContourId);
    row.classList.toggle('active-contour', match);
    if (match && !firstRow) firstRow = row;
  }
  if (firstRow) {
    firstRow.scrollIntoView({ block: 'nearest' });
  }
}

// ---- SELECTION & TOOLS ----
function selectContour(contourId, { scrollCode = true, shiftKey = false } = {}) {
  if (shiftKey) {
    if (!contourId) return;
    if (state.selectedContourIds.has(contourId)) {
      state.selectedContourIds.delete(contourId);
      if (state.selectedContourId === contourId) {
        state.selectedContourId = state.selectedContourIds.size > 0 ? [...state.selectedContourIds].pop() : null;
      }
    } else {
      state.selectedContourIds.add(contourId);
      state.selectedContourId = contourId;
    }
  } else {
    state.selectedContourIds = contourId ? new Set([contourId]) : new Set();
    state.selectedContourId = contourId;
  }
  engine.setSelectedContours(state.selectedContourIds, state.selectedContourId);
  updateContourList();
  updateInspector();
  updateSheetForm();
  if (scrollCode) {
    highlightCodeForSelection();
  }
}

function selectMultipleContours(contourIds) {
  const valid = (contourIds || []).filter((id) => state.project?.contours?.some((c) => c.id === id));
  if (valid.length === 0) return;
  for (const id of valid) {
    state.selectedContourIds.add(id);
  }
  state.selectedContourId = valid[valid.length - 1];
  engine.setSelectedContours(state.selectedContourIds, state.selectedContourId);
  updateContourList();
  updateInspector();
  updateSheetForm();
  highlightCodeForSelection();
}

function setTool(tool) {
  state.tool = tool;
  if (tool !== 'chain') {
    state.chainPendingIds = [];
    state.chainPendingLinks = [];
    state.chainCurrentWaypoints = [];
    $('chain-pending-bar').classList.add('hidden');
  }
  if (tool !== 'ruler') {
    engine.clearRuler();
    $('ruler-readout').classList.add('hidden');
  }

  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  const hintEl = $('tool-hint-pill');
  if (hintEl) hintEl.innerHTML = TOOL_HINTS[tool] || '';
  engine.setTool(tool);
}

function updateChainPendingBar() {
  const bar = $('chain-pending-bar');
  if (state.tool === 'chain' && state.chainPendingIds.length > 0) {
    bar.classList.remove('hidden');
    const wpCount = state.chainPendingLinks.reduce((s, a) => s + a.length, 0) + state.chainCurrentWaypoints.length;
    const wpSuffix = wpCount > 0 ? ` (+${wpCount} pkt trasy)` : '';
    $('chain-pending-text').textContent = `Wybrano do łańcucha: ${state.chainPendingIds.length} konturów${wpSuffix}`;
  } else {
    bar.classList.add('hidden');
  }
  engine.setChainPendingIds(state.chainPendingIds, state.chainPendingLinks, state.chainCurrentWaypoints);
}

// ---- FILE OPEN / SAVE ----
async function loadFilePayload(payload) {
  if (!payload || typeof payload.content !== 'string') return;
  const filename = payload.filename || 'program.ncp';
  const ext = (payload.ext || (filename.includes('.') ? '.' + filename.split('.').pop() : '.ncp')).toLowerCase();

  try {
    const isDxf = ext === '.dxf';
    const parsed = isDxf
      ? parseDXF(payload.content, filename)
      : parseNCP(payload.content, filename);

    if (!parsed || !Array.isArray(parsed.contours)) {
      throw new Error('Nieprawidłowa struktura pliku.');
    }

    // Keep user's permanently saved sheet parameters across all file loads
    const savedSheet = state.project?.sheet || state.settings?.defaultSheet;
    if (savedSheet) {
      parsed.sheet = { ...parsed.sheet, ...savedSheet };
    }
    if (isDxf) {
      parsed.filePath = null;
      parsed.name = filename.replace(/\.dxf$/i, '.ncp');
    } else {
      parsed.filePath = payload.filePath || null;
      parsed.name = filename;
    }

    state.undoStack.length = 0;
    state.redoStack.length = 0;
    state.lastNestReport = null;
    syncPartLibraryFromProject(parsed);
    state.project = parsed;
    state.selectedContourId = parsed.contours[0]?.id || null;
    state.selectedContourIds = state.selectedContourId ? new Set([state.selectedContourId]) : new Set();
    engine.selectedContourId = state.selectedContourId;
    engine.selectedContourIds = new Set(state.selectedContourIds);
    engine.setProject(state.project, { fitContours: true });
    updateAllUI();
    showToast(`Wczytano: ${filename} (${parsed.contours.length} konturów)`, 'success');
  } catch (err) {
    showToast(`Błąd wczytywania pliku ${filename}: ${err.message}`, 'error', 4500);
  }
}

async function appendFilePayloadsToSheet(payloads) {
  if (!Array.isArray(payloads) || payloads.length === 0 || !state.project) return;
  let totalAddedTpls = 0;
  let totalPlaced = 0;
  let totalUnplaced = 0;
  const errors = [];

  applyMutation((proj) => {
    for (const payload of payloads) {
      if (!payload || typeof payload.content !== 'string') continue;
      const filename = payload.filename || 'detal.ncp';
      const ext = (payload.ext || (filename.includes('.') ? '.' + filename.split('.').pop() : '.ncp')).toLowerCase();
      try {
        const parsed = ext === '.dxf'
          ? parseDXF(payload.content, filename)
          : parseNCP(payload.content, filename);
        const res = appendParsedProjectToSheet(proj, parsed, filename, 1);
        totalAddedTpls += res.addedTemplates.length;
        totalPlaced += res.placedCount;
        totalUnplaced += res.unplacedCount;
      } catch (err) {
        errors.push(`${filename}: ${err.message}`);
      }
    }
  }, { fit: true });

  state.lastNestReport = null;
  switchLeftTab('nesting');
  updatePartLibraryUI();

  if (errors.length > 0) {
    showToast(`Błędy importu: ${errors.join('; ')}`, 'error', 4500);
  } else if (totalUnplaced > 0) {
    showToast(`Dodano ${totalAddedTpls} typów detali (${totalUnplaced} nie zmieściło się na arkuszu)`, 'warn', 3500);
  } else if (totalAddedTpls > 0) {
    showToast(`Dodano na arkusz: ${totalAddedTpls} detali (${totalPlaced} szt.)`, 'success');
  }
}

async function handleAddParts() {
  if (window.cncApi?.openFiles) {
    const list = await window.cncApi.openFiles();
    if (Array.isArray(list) && list.length > 0) {
      await appendFilePayloadsToSheet(list);
    }
  } else {
    $('fallback-add-parts-input')?.click();
  }
}

async function handleOpenFile() {
  if (window.cncApi?.openFile) {
    const res = await window.cncApi.openFile();
    if (res) await loadFilePayload(res);
  } else {
    $('fallback-file-input').click();
  }
}

async function handleSaveFile(forceSaveAs = false) {
  if (!state.project) return;
  let code = '';
  try {
    const res = exportNCP(state.project);
    code = (res?.code || '').replace(/\r?\n/g, '\r\n');
  } catch (err) {
    showToast(`Błąd eksportu NCP: ${err.message}`, 'error', 4000);
    return;
  }

  const defaultName = (state.project.name || 'program.ncp').replace(/\.(dxf|nc|cnc)$/i, '.ncp');

  if (window.cncApi?.saveFile && window.cncApi?.saveFileAs) {
    const result = !forceSaveAs && state.project.filePath
      ? await window.cncApi.saveFile(state.project.filePath, code)
      : await window.cncApi.saveFileAs(defaultName, code);

    if (result) {
      state.project.filePath = result.filePath;
      state.project.name = result.filename || defaultName;
      $('project-filename').textContent = state.project.name;
      showToast(`Zapisano: ${state.project.name}`, 'success');
    }
    return;
  }

  // Browser Blob fallback
  const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = defaultName.endsWith('.ncp') ? defaultName : `${defaultName}.ncp`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`Pobrano plik ${a.download}`, 'success');
}

function syncLeadFieldVisibility() {
  const liType = $('insp-leadin-type')?.value || 'linear';
  const liIsArc = liType === 'arc' || liType === 'linear-arc';
  const liIsLinear = liType === 'linear';
  $('wrap-leadin-radius')?.classList.toggle('hidden', !liIsArc);
  $('wrap-leadin-len')?.classList.toggle('hidden', liType === 'none');
  $('wrap-leadin-angle')?.classList.toggle('hidden', !liIsLinear);
  $('insp-leadin-overcut')?.closest('#wrap-leadin-overcut')?.classList.toggle('hidden', liIsArc || liType === 'none');

  const loType = $('insp-leadout-type')?.value || 'linear';
  const loIsArc = loType === 'arc';
  const loIsLinear = loType === 'linear';
  $('wrap-leadout-radius')?.classList.toggle('hidden', !loIsArc);
  $('wrap-leadout-len')?.classList.toggle('hidden', loType === 'none');
  $('wrap-leadout-angle')?.classList.toggle('hidden', !loIsLinear);
}

// ---- READ LEAD INPUTS ----
function readLeadInInputs() {
  return {
    type: $('insp-leadin-type').value,
    length: Math.max(0, Number($('insp-leadin-len').value) || 0),
    angle: Number($('insp-leadin-angle').value) || 90,
    arcRadius: Math.max(0, Number($('insp-leadin-radius').value) || 0),
    overcut: Math.max(0, Number($('insp-leadin-overcut').value) || 0)
  };
}

function readLeadOutInputs() {
  return {
    type: $('insp-leadout-type').value,
    length: Math.max(0, Number($('insp-leadout-len').value) || 0),
    angle: Number($('insp-leadout-angle').value) || 90,
    arcRadius: Math.max(0, Number($('insp-leadout-radius').value) || 0)
  };
}

// ---- BIND DOM EVENTS ----
function bindUIEvents() {
  // Topbar File & History
  $('btn-new').addEventListener('click', () => {
    state.undoStack.length = 0;
    state.redoStack.length = 0;
    state.lastNestReport = null;
    state.project = createEmptyProject(state.settings?.defaultSheet || null);
    syncPartLibraryFromProject(state.project);
    state.selectedContourId = null;
    state.selectedContourIds = new Set();
    engine.selectedContourId = null;
    engine.selectedContourIds = new Set();
    engine.setProject(state.project, { fit: true });
    updateAllUI();
    showToast('Utworzono pusty arkusz', 'info');
  });
  $('btn-open').addEventListener('click', () => handleOpenFile());
  $('btn-add-parts')?.addEventListener('click', () => handleAddParts());
  $('btn-nest-add-files')?.addEventListener('click', () => handleAddParts());
  $('btn-nest-clear')?.addEventListener('click', () => {
    if (!state.project) return;
    applyMutation((proj) => {
      proj.partLibrary = [];
      proj.contours = [];
      proj.chains = [];
    });
    state.lastNestReport = null;
    updatePartLibraryUI();
    showToast('Wyczyszczono listę detali', 'info', 1600);
  });
  $('btn-run-auto-nest')?.addEventListener('click', () => {
    if (!state.project) return;
    const rotationMode = $('auto-nest-rot')?.value || '90';
    const direction = $('auto-nest-dir')?.value || 'auto';
    const tightenShapes = Boolean($('auto-nest-tighten')?.checked ?? true);
    let report = null;
    applyMutation((proj) => {
      report = autoNestProject(proj, { rotationMode, direction, tightenShapes });
    }, { fit: true });
    state.lastNestReport = report;
    updatePartLibraryUI();
    if (report) {
      if (report.unplacedTotal > 0) {
        showToast(
          `Ułożono ${report.placedTotal}/${report.requestedTotal} szt. (${report.unplacedTotal} nie zmieściło się na blasze)`,
          'warn',
          3600
        );
      } else {
        showToast(
          `Auto-Nesting: ułożono ${report.placedTotal} szt. (wykorzystanie ${report.sheetUsagePct.toFixed(1)}%)`,
          'success',
          2800
        );
      }
    }
  });
  $('btn-save').addEventListener('click', () => handleSaveFile(false));
  $('btn-save-as').addEventListener('click', () => handleSaveFile(true));
  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);

  // Fallback file inputs (browser preview mode)
  $('fallback-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const content = await file.text();
    const ext = file.name.includes('.') ? '.' + file.name.split('.').pop().toLowerCase() : '.ncp';
    await loadFilePayload({ filePath: null, filename: file.name, ext, content });
    e.target.value = '';
  });

  $('fallback-add-parts-input')?.addEventListener('change', async (e) => {
    const fileList = Array.from(e.target.files || []);
    e.target.value = '';
    if (fileList.length === 0) return;
    const payloads = [];
    for (const file of fileList) {
      const content = await file.text();
      const ext = file.name.includes('.') ? '.' + file.name.split('.').pop().toLowerCase() : '.ncp';
      payloads.push({ filePath: null, filename: file.name, ext, content });
    }
    await appendFilePayloadsToSheet(payloads);
  });

  // Tools
  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });

  // CAM Quick Actions
  $('btn-optimize').addEventListener('click', () => {
    applyMutation((proj) => optimizeCutOrder(proj));
    showToast('Zoptymalizowano kolejność cięcia', 'success');
  });
  $('btn-common-line').addEventListener('click', () => {
    applyMutation((proj) => applyCommonLineCut(proj, 0.5));
    showToast('Zastosowano wspólne cięcie linii (Common Line)', 'success');
  });

  // Fit view button
  $('btn-fit').addEventListener('click', () => engine.fitToView(true));

  // Left Tabs
  document.querySelectorAll('[data-left-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchLeftTab(btn.dataset.leftTab));
  });

  // Toggle collapsible sheet editor
  $('btn-toggle-sheet-edit')?.addEventListener('click', () => {
    const form = $('sheet-params-form');
    const btn = $('btn-toggle-sheet-edit');
    if (!form || !btn) return;
    const hidden = form.classList.toggle('hidden');
    btn.textContent = hidden ? 'Zmień' : 'Gotowe';
    btn.setAttribute('aria-expanded', String(!hidden));
  });

  // Sheet Preset & Fields
  $('sheet-preset').addEventListener('change', (e) => {
    const p = getPresetByKey(e.target.value);
    if (!p) return;
    applyMutation((proj) => {
      Object.assign(proj.sheet, {
        width: p.width ?? proj.sheet.width,
        height: p.height ?? proj.sheet.height,
        thickness: p.thickness ?? proj.sheet.thickness,
        material: p.material ?? proj.sheet.material
      });
    }, { fit: true });
    if (window.cncApi?.saveSettings && state.settings) {
      state.settings.defaultSheet = { ...state.project.sheet };
      window.cncApi.saveSettings(state.settings).catch(() => {});
    }
  });

  const persistSheetSettings = () => {
    if (window.cncApi?.saveSettings && state.settings && state.project?.sheet) {
      state.settings.defaultSheet = { ...state.project.sheet };
      window.cncApi.saveSettings(state.settings).catch(() => {});
    }
  };

  const bindSheetInput = (id, field, isFloat = true) => {
    $(id).addEventListener('change', (e) => {
      const val = isFloat ? parseFloat(e.target.value) : e.target.value.trim();
      if (isFloat && !Number.isFinite(val)) return;
      applyMutation((proj) => {
        proj.sheet[field] = val;
      });
      persistSheetSettings();
    });
  };
  bindSheetInput('sheet-width', 'width', true);
  bindSheetInput('sheet-height', 'height', true);
  bindSheetInput('sheet-thickness', 'thickness', true);
  bindSheetInput('sheet-material', 'material', false);

  // Live two-way binding for safe spacing (uniform edge, per-edge L/P/D/G, part-to-part)
  const bindLiveSpacingInput = (id, onValue) => {
    const el = $(id);
    if (!el) return;
    let preEditSnap = null;
    el.addEventListener('focus', () => {
      if (state.project) {
        preEditSnap = {
          project: cloneProject(state.project),
          selectedContourId: state.selectedContourId
        };
      }
    });
    el.addEventListener('input', (e) => {
      if (!state.project) return;
      const raw = parseFloat(e.target.value);
      if (!Number.isFinite(raw) || raw < 0) return;
      onValue(state.project, Math.min(1000, raw));
      engine.setProject(state.project, { fit: false });
      // Sync paired inputs without overwriting active focused input
      const s = state.project.sheet;
      if (document.activeElement !== $('sheet-margin')) $('sheet-margin').value = s.margin;
      if (document.activeElement !== $('tb-safe-edge')) $('tb-safe-edge').value = s.margin;
      if (document.activeElement !== $('sheet-spacing')) $('sheet-spacing').value = s.partSpacing;
      if (document.activeElement !== $('tb-safe-part')) $('tb-safe-part').value = s.partSpacing;
      if (document.activeElement !== $('sheet-margin-left')) $('sheet-margin-left').value = s.marginLeft;
      if (document.activeElement !== $('sheet-margin-right')) $('sheet-margin-right').value = s.marginRight;
      if (document.activeElement !== $('sheet-margin-bottom')) $('sheet-margin-bottom').value = s.marginBottom;
      if (document.activeElement !== $('sheet-margin-top')) $('sheet-margin-top').value = s.marginTop;
      updateContourList();
      updateInspector();
      updateStatsAndStatus();
    });
    el.addEventListener('change', (e) => {
      if (!state.project) return;
      let val = parseFloat(e.target.value);
      if (!Number.isFinite(val) || val < 0) val = 0;
      val = Math.min(1000, val);
      e.target.value = val;
      if (preEditSnap) {
        state.undoStack.push(preEditSnap);
        if (state.undoStack.length > MAX_HISTORY) state.undoStack.shift();
        state.redoStack.length = 0;
        preEditSnap = null;
      }
      onValue(state.project, val);
      if (state.project.sheet.enforceSafeSpacing !== false && (state.project.contours?.length || 0) > 0) {
        if (state.lastNestReport && Array.isArray(state.project.partLibrary) && state.project.partLibrary.length > 0) {
          const rotationMode = $('auto-nest-rot')?.value || '90';
          const direction = $('auto-nest-dir')?.value || 'auto';
          const tightenShapes = Boolean($('auto-nest-tighten')?.checked ?? true);
          state.lastNestReport = autoNestProject(state.project, { rotationMode, direction, tightenShapes });
        } else {
          reconcileSafeSpacing(state.project);
        }
      }
      engine.setProject(state.project, { fit: false });
      updateAllUI();
      persistSheetSettings();
    });
  };

  const applyUniformEdgeMargin = (proj, val) => {
    proj.sheet.margin = val;
    proj.sheet.marginLeft = val;
    proj.sheet.marginRight = val;
    proj.sheet.marginBottom = val;
    proj.sheet.marginTop = val;
    if (proj.sheet.usePerEdgeMargins) {
      proj.sheet.usePerEdgeMargins = false;
    }
  };
  const applyPartSpacing = (proj, val) => {
    proj.sheet.partSpacing = val;
    if ($('nest-gap-x')) $('nest-gap-x').value = val;
    if ($('nest-gap-y')) $('nest-gap-y').value = val;
  };

  bindLiveSpacingInput('sheet-margin', applyUniformEdgeMargin);
  bindLiveSpacingInput('tb-safe-edge', applyUniformEdgeMargin);
  bindLiveSpacingInput('sheet-spacing', applyPartSpacing);
  bindLiveSpacingInput('tb-safe-part', applyPartSpacing);
  bindLiveSpacingInput('sheet-margin-left', (p, v) => { p.sheet.usePerEdgeMargins = true; p.sheet.marginLeft = v; });
  bindLiveSpacingInput('sheet-margin-right', (p, v) => { p.sheet.usePerEdgeMargins = true; p.sheet.marginRight = v; });
  bindLiveSpacingInput('sheet-margin-bottom', (p, v) => { p.sheet.usePerEdgeMargins = true; p.sheet.marginBottom = v; });
  bindLiveSpacingInput('sheet-margin-top', (p, v) => { p.sheet.usePerEdgeMargins = true; p.sheet.marginTop = v; });

  $('sheet-per-edge-toggle')?.addEventListener('change', (e) => {
    const enabled = Boolean(e.target.checked);
    applyMutation((proj) => {
      proj.sheet.usePerEdgeMargins = enabled;
      if (enabled) {
        const base = proj.sheet.margin ?? 10;
        if (!Number.isFinite(proj.sheet.marginLeft)) proj.sheet.marginLeft = base;
        if (!Number.isFinite(proj.sheet.marginRight)) proj.sheet.marginRight = base;
        if (!Number.isFinite(proj.sheet.marginBottom)) proj.sheet.marginBottom = base;
        if (!Number.isFinite(proj.sheet.marginTop)) proj.sheet.marginTop = base;
      }
      if (proj.sheet.enforceSafeSpacing !== false && (proj.contours?.length || 0) > 0) {
        if (state.lastNestReport && Array.isArray(proj.partLibrary) && proj.partLibrary.length > 0) {
          const rotationMode = $('auto-nest-rot')?.value || '90';
          const direction = $('auto-nest-dir')?.value || 'auto';
          const tightenShapes = Boolean($('auto-nest-tighten')?.checked ?? true);
          state.lastNestReport = autoNestProject(proj, { rotationMode, direction, tightenShapes });
        } else {
          reconcileSafeSpacing(proj);
        }
      }
    });
    persistSheetSettings();
  });

  const toggleSafeLock = (nextVal) => {
    applyMutation((proj) => {
      proj.sheet.enforceSafeSpacing = nextVal;
    });
    persistSheetSettings();
    showToast(
      nextVal
        ? 'Włączono blokadę kolizji i granic blachy'
        : 'Wyłączono blokadę kolizji i granic blachy',
      nextVal ? 'success' : 'info',
      1800
    );
  };
  $('sheet-safe-lock')?.addEventListener('change', (e) => {
    toggleSafeLock(Boolean(e.target.checked));
  });
  $('btn-safe-lock')?.addEventListener('click', () => {
    const cur = state.project?.sheet?.enforceSafeSpacing !== false;
    toggleSafeLock(!cur);
  });

  // Part Transforms
  const runPartTransform = (fn) => {
    const partId = getActivePartId();
    if (!partId) {
      showToast('Brak aktywnego detalu do transformacji', 'warn');
      return;
    }
    let nudged = false;
    applyMutation((proj) => {
      fn(proj, partId);
      const clampRes = clampPartInsideSheet(proj, partId);
      nudged = clampRes.clamped;
    });
    if (nudged) {
      showToast('Detal dosunięto do marginesu blachy', 'info', 1800);
    }
  };
  $('btn-rot-90').addEventListener('click', () => runPartTransform((p, id) => rotatePart(p, id, 90)));
  $('btn-rot-m90').addEventListener('click', () => runPartTransform((p, id) => rotatePart(p, id, -90)));
  $('btn-mirror-x').addEventListener('click', () => runPartTransform((p, id) => mirrorPart(p, id, 'x')));
  $('btn-mirror-y').addEventListener('click', () => runPartTransform((p, id) => mirrorPart(p, id, 'y')));
  $('btn-rot-custom').addEventListener('click', () => {
    const deg = parseFloat($('part-rot-angle').value) || 0;
    runPartTransform((p, id) => rotatePart(p, id, deg));
  });

  // Array Nesting (Safe)
  $('btn-array-nest').addEventListener('click', () => {
    const partId = getActivePartId();
    if (!partId) {
      showToast('Brak detalu do rozmieszczenia w szyku', 'warn');
      return;
    }
    const cols = Math.max(1, parseInt($('nest-cols').value, 10) || 1);
    const rows = Math.max(1, parseInt($('nest-rows').value, 10) || 1);
    const gapX = Math.max(0, parseFloat($('nest-gap-x').value) || 0);
    const gapY = Math.max(0, parseFloat($('nest-gap-y').value) || 0);
    let res = { newPartIds: [], skippedCount: 0 };
    applyMutation((proj) => {
      res = arrayNestPartSafe(proj, partId, cols, rows, gapX, gapY);
    }, { fit: true });
    if (res.skippedCount > 0) {
      showToast(
        `Dodano ${res.newPartIds.length} kopii (pominięto ${res.skippedCount} poza arkuszem lub w kolizji)`,
        'warn',
        3200
      );
    } else {
      showToast(`Rozmieszczono szyk ${cols}×${rows}`, 'success');
    }
  });

  $('btn-auto-pack')?.addEventListener('click', () => {
    let res = { packedCount: 0, overflowPartIds: [] };
    applyMutation((proj) => {
      res = autoPackParts(proj);
    }, { fit: true });
    if (res.overflowPartIds.length > 0) {
      showToast(
        `Ułożono ${res.packedCount} detali (${res.overflowPartIds.length} nie mieści się na arkuszu)`,
        'warn',
        3400
      );
    } else {
      showToast(`Ułożono ${res.packedCount} detali z bezpiecznym odstępem`, 'success');
    }
  });

  // Contour Filter & Batch Hole Resize
  $('contour-filter').addEventListener('change', (e) => {
    state.contourFilter = e.target.value;
    updateContourList();
  });
  $('btn-pick-selected-dia').addEventListener('click', () => {
    const c = getSelectedContour();
    if (c?.circleInfo) {
      $('batch-target-dia').value = fmtNum(c.circleInfo.diameter);
    } else {
      showToast('Zaznacz otwór okrągły, aby pobrać średnicę', 'warn');
    }
  });
  $('btn-batch-resize').addEventListener('click', () => {
    const targetDia = parseFloat($('batch-target-dia').value);
    const newDia = parseFloat($('batch-new-dia').value);
    const tol = Math.max(0.01, parseFloat($('batch-tol').value) || 0.15);
    if (!Number.isFinite(targetDia) || !Number.isFinite(newDia) || newDia <= 0) {
      showToast('Podaj poprawne średnice otworów', 'warn');
      return;
    }
    applyMutation((proj) => batchResizeHoles(proj, targetDia, newDia, tol));
    showToast(`Zmieniono średnicę otworów Ø${fmtNum(targetDia)} → Ø${fmtNum(newDia)} mm`, 'success');
  });

  // Right Inspector Controls
  $('insp-enabled').addEventListener('change', (e) => {
    const c = getSelectedContour();
    if (!c) return;
    applyMutation(() => {
      c.enabled = e.target.checked;
    });
  });

  $('btn-resize-hole').addEventListener('click', () => {
    const c = getSelectedContour();
    const newDia = parseFloat($('insp-hole-dia').value);
    if (!c || !Number.isFinite(newDia) || newDia <= 0) return;
    applyMutation((proj) => {
      resizeHole(proj, c.id, newDia);
      refreshTemplateFromPart(proj, c.partId);
    });
  });

  $('btn-move-contour').addEventListener('click', () => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    const dx = parseFloat($('insp-move-dx').value) || 0;
    const dy = parseFloat($('insp-move-dy').value) || 0;
    applyMutation((proj) => moveContours(proj, ids, dx, dy));
  });

  $('btn-move-part').addEventListener('click', () => {
    const c = getSelectedContour();
    if (!c) return;
    const dx = parseFloat($('insp-move-dx').value) || 0;
    const dy = parseFloat($('insp-move-dy').value) || 0;
    let res = null;
    applyMutation((proj) => {
      res = movePartSafe(proj, c.partId, dx, dy);
    });
    if (res?.clamped) {
      showToast('Przesunięcie ograniczone przez bezpieczny odstęp / granice blachy', 'warn', 2600);
    }
  });

  $('btn-reverse-dir').addEventListener('click', () => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    applyMutation((proj) => {
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (idSet.has(item.id)) {
          reverseContourDirection(item);
          touchedParts.add(item.partId);
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
  });

  $('insp-kerf').addEventListener('change', (e) => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    applyMutation((proj) => {
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (idSet.has(item.id)) {
          item.kerf = e.target.value;
          touchedParts.add(item.partId);
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
  });

  $('insp-contour-side')?.addEventListener('change', (e) => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    const isHole = e.target.value === 'hole';
    const idSet = new Set(ids);
    applyMutation((proj) => {
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (idSet.has(item.id)) {
          setContourSide(item, isHole);
          touchedParts.add(item.partId);
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
  });

  $('insp-feed-ovr').addEventListener('change', (e) => {
    const c = getSelectedContour();
    if (!c) return;
    const val = Math.max(10, Math.min(200, parseFloat(e.target.value) || 100));
    applyMutation(() => {
      c.feedOverride = val;
    });
  });

  // Lead-In / Lead-Out live persistence on selected contour(s)
  const commitLeadInToSelection = () => {
    syncLeadFieldVisibility();
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    const cfg = readLeadInInputs();
    applyMutation((proj) => {
      const idSet = expandMatchingHolesInPart(proj, ids);
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (idSet.has(item.id)) {
          item.leadIn = { ...cfg };
          item.rawLeadInSegments = null;
          touchedParts.add(item.partId);
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
  };

  const commitLeadOutToSelection = () => {
    syncLeadFieldVisibility();
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    const cfg = readLeadOutInputs();
    applyMutation((proj) => {
      const idSet = expandMatchingHolesInPart(proj, ids);
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (idSet.has(item.id)) {
          item.leadOut = { ...cfg };
          item.rawLeadOutSegments = null;
          touchedParts.add(item.partId);
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
  };

  const previewLeadInOnSelection = () => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0 || !state.project) return;
    const cfg = readLeadInInputs();
    const idSet = expandMatchingHolesInPart(state.project, ids);
    for (const item of state.project.contours) {
      if (idSet.has(item.id)) {
        item.leadIn = { ...cfg };
        item.rawLeadInSegments = null;
      }
    }
    engine.refreshGeometry({ resetSim: false });
    updateStatsAndStatus();
  };

  const previewLeadOutOnSelection = () => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0 || !state.project) return;
    const cfg = readLeadOutInputs();
    const idSet = expandMatchingHolesInPart(state.project, ids);
    for (const item of state.project.contours) {
      if (idSet.has(item.id)) {
        item.leadOut = { ...cfg };
        item.rawLeadOutSegments = null;
      }
    }
    engine.refreshGeometry({ resetSim: false });
    updateStatsAndStatus();
  };

  for (const id of ['insp-leadin-type', 'insp-leadin-len', 'insp-leadin-angle', 'insp-leadin-radius', 'insp-leadin-overcut']) {
    $(id)?.addEventListener('change', commitLeadInToSelection);
    if (id !== 'insp-leadin-type') {
      $(id)?.addEventListener('input', previewLeadInOnSelection);
    }
  }
  for (const id of ['insp-leadout-type', 'insp-leadout-len', 'insp-leadout-angle', 'insp-leadout-radius']) {
    $(id)?.addEventListener('change', commitLeadOutToSelection);
    if (id !== 'insp-leadout-type') {
      $(id)?.addEventListener('input', previewLeadOutOnSelection);
    }
  }

  // Lead-In Apply (Kontur = !isHole, Otwory = isHole)
  const applyLeadInScope = (scope) => {
    const cfg = readLeadInInputs();
    let changed = 0;
    applyMutation((proj) => {
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (
          (scope === 'holes' && item.isHole) ||
          (scope === 'outers' && !item.isHole)
        ) {
          item.leadIn = { ...cfg };
          item.rawLeadInSegments = null;
          touchedParts.add(item.partId);
          changed++;
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
    showToast(
      scope === 'holes'
        ? `Zastosowano wejście dla otworów (${changed})`
        : `Zastosowano wejście dla konturów (${changed})`,
      'success',
      1800
    );
  };
  $('btn-apply-leadin-holes').addEventListener('click', () => applyLeadInScope('holes'));
  $('btn-apply-leadin-outers').addEventListener('click', () => applyLeadInScope('outers'));

  // Lead-Out Apply (Kontur = !isHole, Otwory = isHole)
  const applyLeadOutScope = (scope) => {
    const cfg = readLeadOutInputs();
    let changed = 0;
    applyMutation((proj) => {
      const touchedParts = new Set();
      for (const item of proj.contours) {
        if (
          (scope === 'holes' && item.isHole) ||
          (scope === 'outers' && !item.isHole)
        ) {
          item.leadOut = { ...cfg };
          item.rawLeadOutSegments = null;
          touchedParts.add(item.partId);
          changed++;
        }
      }
      for (const pid of touchedParts) refreshTemplateFromPart(proj, pid);
    });
    showToast(
      scope === 'holes'
        ? `Zastosowano wyjście dla otworów (${changed})`
        : `Zastosowano wyjście dla konturów (${changed})`,
      'success',
      1800
    );
  };
  $('btn-apply-leadout-holes').addEventListener('click', () => applyLeadOutScope('holes'));
  $('btn-apply-leadout-outers').addEventListener('click', () => applyLeadOutScope('outers'));

  // Bridges
  $('insp-bridge-mode').addEventListener('change', (e) => {
    const isSpacing = e.target.value === 'spacing';
    $('insp-bridge-val-label').textContent = isSpacing ? 'Rozstaw [mm]' : 'Liczba mostków';
    $('insp-bridge-val').value = isSpacing ? 100 : 2;
  });

  $('btn-auto-bridges').addEventListener('click', () => {
    const c = getSelectedContour();
    if (!c) return;
    const mode = $('insp-bridge-mode').value;
    const val = Math.max(1, parseFloat($('insp-bridge-val').value) || 2);
    const width = Math.max(0.5, parseFloat($('insp-bridge-width').value) || 3);
    applyMutation(() =>
      autoAddBridges(c, {
        mode,
        count: mode === 'count' ? Math.round(val) : undefined,
        spacing: mode === 'spacing' ? val : undefined,
        width
      })
    );
  });

  $('btn-clear-bridges').addEventListener('click', () => {
    const c = getSelectedContour();
    if (!c) return;
    applyMutation(() => clearBridges(c));
  });

  // Chain Controls
  $('btn-finish-chain').addEventListener('click', () => {
    if (state.chainPendingIds.length < 2) {
      showToast('Wybierz co najmniej 2 kontury, aby utworzyć łańcuch', 'warn');
      return;
    }
    const ids = [...state.chainPendingIds];
    const links = state.chainPendingLinks.map((a) => [...a]);
    state.chainPendingIds = [];
    state.chainPendingLinks = [];
    state.chainCurrentWaypoints = [];
    updateChainPendingBar();
    applyMutation((proj) => createChain(proj, ids, links));
    setTool('select');
    showToast(`Połączono ${ids.length} konturów w łańcuch`, 'success');
  });

  $('btn-cancel-chain').addEventListener('click', () => {
    state.chainPendingIds = [];
    state.chainPendingLinks = [];
    state.chainCurrentWaypoints = [];
    updateChainPendingBar();
    setTool('select');
  });

  $('btn-unlink-chain').addEventListener('click', () => {
    const c = getSelectedContour();
    if (!c) return;
    applyMutation((proj) => unlinkContourFromChain(proj, c.id));
  });

  $('btn-remove-chain').addEventListener('click', () => {
    const c = getSelectedContour();
    if (!c) return;
    const ch = (state.project.chains || []).find((x) => (x.contourIds || []).includes(c.id));
    if (!ch) return;
    applyMutation((proj) => removeChain(proj, ch.id));
  });

  const deleteSelectedContours = () => {
    const c = getSelectedContour();
    const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
    if (ids.length === 0) return;
    applyMutation((proj) => {
      for (const id of ids) deleteContour(proj, id);
    });
  };

  $('btn-delete-contour').addEventListener('click', deleteSelectedContours);

  // Bottom Drawer & Simulation
  $('btn-toggle-drawer').addEventListener('click', () => {
    const drawer = $('bottom-drawer');
    const collapsed = drawer.classList.toggle('collapsed');
    $('btn-toggle-drawer').setAttribute('aria-expanded', String(!collapsed));
  });

  $('btn-sim-play').addEventListener('click', () => {
    if (engine.sim.playing) {
      engine.pauseSimulation();
    } else {
      engine.playSimulation();
    }
  });

  $('btn-sim-reset').addEventListener('click', () => {
    engine.resetSimulation();
  });

  $('sim-speed').addEventListener('change', (e) => {
    engine.setSimulationSpeed(parseFloat(e.target.value));
  });

  $('sim-scrubber').addEventListener('input', (e) => {
    const ratio = Number(e.target.value) / 1000;
    engine.seekSimulation(ratio);
  });

  $('btn-copy-ncp').addEventListener('click', async () => {
    if (!state.project) return;
    try {
      const { code } = exportNCP(state.project);
      await navigator.clipboard.writeText(code);
      showToast('Skopiowano kod Eckert .NCP do schowka', 'success');
    } catch {
      showToast('Nie udało się skopiować kodu do schowka', 'error');
    }
  });

  // About Modal
  const closeAbout = () => $('about-modal').classList.add('hidden');
  $('btn-close-about').addEventListener('click', closeAbout);
  $('btn-ok-about').addEventListener('click', closeAbout);
  $('about-modal').addEventListener('click', (e) => {
    if (e.target === $('about-modal')) closeAbout();
  });

  // Drag-and-drop on viewport
  const vp = $('viewport-wrap');
  const overlay = $('drop-overlay');
  vp.addEventListener('dragover', (e) => {
    e.preventDefault();
    overlay.classList.remove('hidden');
  });
  vp.addEventListener('dragleave', (e) => {
    if (e.target === vp || !vp.contains(e.relatedTarget)) {
      overlay.classList.add('hidden');
    }
  });
  vp.addEventListener('drop', async (e) => {
    e.preventDefault();
    overlay.classList.add('hidden');
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length === 0) return;

    const readDropped = async (file) => {
      const nativePath = window.cncApi?.getPathForFile?.(file);
      if (nativePath && window.cncApi?.readFile) {
        const res = await window.cncApi.readFile(nativePath);
        if (res) return res;
      }
      const content = await file.text();
      const ext = file.name.includes('.') ? '.' + file.name.split('.').pop().toLowerCase() : '.ncp';
      return { filePath: null, filename: file.name, ext, content };
    };

    const payloads = [];
    for (const f of dropped) {
      payloads.push(await readDropped(f));
    }

    if (payloads.length > 1 || e.shiftKey || state.leftTab === 'nesting') {
      await appendFilePayloadsToSheet(payloads);
    } else if (payloads[0]) {
      await loadFilePayload(payloads[0]);
    }
  });

  // Global Keyboard Shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName;
    const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      handleAddParts();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      handleOpenFile();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      handleSaveFile(e.shiftKey);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !isInput) {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y' && !isInput) {
      e.preventDefault();
      redo();
      return;
    }

    if (isInput) return;

    const key = e.key.toLowerCase();
    if (key === 'v') setTool('select');
    else if (key === 'm') setTool('move');
    else if (key === 'p') setTool('pierce');
    else if (key === 'b') setTool('bridge');
    else if (key === 'c') setTool('chain');
    else if (key === 'r') setTool('ruler');
    else if (key === 'f') engine.fitToView(true);
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      const c = getSelectedContour();
      const ids = state.selectedContourIds.size > 0 ? [...state.selectedContourIds] : (c ? [c.id] : []);
      if (ids.length > 0) {
        applyMutation((proj) => {
          for (const id of ids) deleteContour(proj, id);
        });
      }
    } else if (e.key === 'Escape') {
      if (!$('about-modal').classList.contains('hidden')) {
        closeAbout();
      } else {
        setTool('select');
      }
    }
  });
}

// ---- INITIALIZATION ----
async function init() {
  const canvas = $('cad-canvas');
  engine = new CanvasEngine(canvas, {
    onSelectContour: (id, opts) => selectContour(id, opts),
    onBoxSelectContours: (ids) => selectMultipleContours(ids),
    onMovePartEnd: (partId, dx, dy) => {
      applyMutation((proj) => movePartSafe(proj, partId, round2(dx), round2(dy)));
    },
    onSetPierce: (contourId, segIndex, t) => {
      const c = state.project?.contours.find((x) => x.id === contourId);
      if (!c) return;
      applyMutation((proj) => {
        const target = proj.contours.find((x) => x.id === contourId);
        if (!target) return;
        const idSet = expandMatchingHolesInPart(proj, [contourId]);
        for (const item of proj.contours) {
          if (idSet.has(item.id) && item.segments?.length === target.segments?.length) {
            setPiercePoint(item, segIndex, t);
          }
        }
        refreshTemplateFromPart(proj, target.partId);
      });
      selectContour(contourId);
      showToast('Zaktualizowano punkt wpalenia', 'success', 1500);
    },
    onToggleBridge: (contourId, segIndex, t, wx, wy) => {
      const c = state.project?.contours.find((x) => x.id === contourId);
      if (!c) return;
      const width = Math.max(0.5, parseFloat($('insp-bridge-width').value) || 3);
      const hitTol = 12 / Math.max(0.05, engine.zoom);
      const existing = (c.bridges || []).find((b) => {
        if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
          return dist(wx, wy, b.x, b.y) <= hitTol;
        }
        const seg = c.segments[b.segIndex];
        if (!seg) return false;
        const pt = pointAtSegment(seg, b.t);
        return dist(wx, wy, pt.x, pt.y) <= hitTol;
      });
      if (existing) {
        applyMutation(() => removeBridge(c, existing.id));
        showToast('Usunięto mostek', 'info', 1400);
      } else {
        applyMutation(() => addBridge(c, segIndex, t, width));
        showToast('Dodano mostek', 'success', 1400);
      }
      selectContour(contourId);
    },
    onChainPick: (pick) => {
      if (!pick) return;
      if (pick.type === 'waypoint') {
        if (state.chainPendingIds.length > 0) {
          state.chainCurrentWaypoints.push({ x: pick.x, y: pick.y });
          updateChainPendingBar();
        }
        return;
      }
      const contourId = pick.contourId ?? pick;
      const idx = state.chainPendingIds.indexOf(contourId);
      if (idx >= 0) {
        if (idx === state.chainPendingIds.length - 1) {
          state.chainPendingIds.pop();
          if (state.chainPendingLinks.length > 0) state.chainPendingLinks.pop();
          state.chainCurrentWaypoints = [];
        } else {
          state.chainPendingIds.splice(idx, 1);
          state.chainPendingLinks = state.chainPendingIds.slice(0, -1).map(() => []);
          state.chainCurrentWaypoints = [];
        }
      } else {
        if (state.chainPendingIds.length > 0) {
          state.chainPendingLinks.push([...state.chainCurrentWaypoints]);
          state.chainCurrentWaypoints = [];
        }
        state.chainPendingIds.push(contourId);
      }
      updateChainPendingBar();
    },
    onRulerChange: (pts) => {
      const el = $('ruler-readout');
      if (!pts || pts.length < 2) {
        el.classList.add('hidden');
        return;
      }
      const dx = pts[1].x - pts[0].x;
      const dy = pts[1].y - pts[0].y;
      const d = Math.hypot(dx, dy);
      const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
      el.classList.remove('hidden');
      el.textContent = `Dystans: ${fmtNum(d)} mm   |   ΔX: ${fmtNum(dx)} mm   ΔY: ${fmtNum(dy)} mm   |   Kąt: ${fmtNum(ang)}°`;
    },
    onCursorMove: (w) => {
      $('status-coords').innerHTML = `X: ${w.x.toFixed(2)} mm &nbsp; Y: ${w.y.toFixed(2)} mm`;
    },
    onZoomChange: (zoom) => {
      $('status-zoom').textContent = `${Math.round(zoom * 100)}%`;
    },
    onSimUpdate: (info) => {
      $('sim-play-label').textContent = info.playing ? 'Pauza' : 'Symuluj';
      $('sim-scrubber').value = String(Math.round((info.ratio || 0) * 1000));
      $('sim-time-readout').textContent = `${info.timeSec.toFixed(1)} / ${info.totalTimeSec.toFixed(1)} s`;

      // Highlight active simulation contour lines in NCP viewer
      const viewer = $('ncp-viewer');
      for (const row of viewer.children) {
        row.classList.toggle('sim-active', Boolean(info.playing && info.activeContourId && row.dataset.contourId === info.activeContourId));
      }
    }
  });

  bindUIEvents();

  // Load persisted Electron settings (including SheetDB presets) if available
  if (window.cncApi?.loadSettings) {
    try {
      const settings = await window.cncApi.loadSettings();
      state.settings = settings;
      if (Array.isArray(settings?.sheetPresets) && settings.sheetPresets.length > 0) {
        const presetSel = $('sheet-preset');
        const customOpt = presetSel.querySelector('option[value="custom"]');
        settings.sheetPresets.forEach((p, idx) => {
          const opt = document.createElement('option');
          opt.value = `settings_${idx}`;
          opt.textContent = p.label || `${p.width}×${p.height} mm — ${p.material || 'ST37'} (${p.thickness || 2} mm)`;
          presetSel.insertBefore(opt, customOpt);
        });
      }
    } catch {
      // Ignore settings load failure
    }
  }

  // Subscribe to native Electron menu actions
  if (window.cncApi?.onMenuAction) {
    window.cncApi.onMenuAction((action, payload) => {
      if (action === 'open') handleOpenFile();
      else if (action === 'add-parts') handleAddParts();
      else if (action === 'save') handleSaveFile(false);
      else if (action === 'save-as') handleSaveFile(true);
      else if (action === 'undo') undo();
      else if (action === 'redo') redo();
      else if (action === 'fit-view') engine.fitToView(true);
      else if (action === 'toggle-view-layer' && payload?.key) {
        engine.setOptions({ [payload.key]: Boolean(payload.checked) });
      } else if (action === 'set-all-view-layers') {
        const enabled = Boolean(payload);
        engine.setOptions({
          showGrid: enabled,
          showLeads: enabled,
          showOrder: enabled,
          showDimensions: enabled,
          showRapids: enabled
        });
      }
      else if (action === 'optimize-order') $('btn-optimize').click();
      else if (action === 'common-line') $('btn-common-line').click();
      else if (action === 'about') $('about-modal').classList.remove('hidden');
      else if (action === 'open-file' && payload) loadFilePayload(payload);
    });
  }

  // Initialize empty sheet if no file opened yet
  if (!state.project) {
    state.project = createEmptyProject(state.settings?.defaultSheet || null);
    syncPartLibraryFromProject(state.project);
    state.selectedContourId = null;
    state.selectedContourIds = new Set();
    engine.selectedContourId = null;
    engine.selectedContourIds = new Set();
    engine.setProject(state.project, { fit: true });
    if ($('nest-gap-x')) $('nest-gap-x').value = state.project.sheet.partSpacing ?? 8;
    if ($('nest-gap-y')) $('nest-gap-y').value = state.project.sheet.partSpacing ?? 8;
    updateAllUI();
  }
}

init();
