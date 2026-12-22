import {
  arcSweep,
  contourBBox,
  dist,
  fmtNum,
  getSheetMargins,
  pointAtSegment,
  segmentLength,
  tangentAtSegment
} from '../core/model.js';
import {
  applyBridgesToSegments,
  buildLeadInSegments,
  buildLeadOutSegments,
  buildOvercutSegments,
  createDragConstraintContext,
  getOrderedContourSegments,
  hitTestContour,
  resolveSafePartDelta,
  validateSheetBounds
} from '../core/cam-ops.js';

const GRID_STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];

export class CanvasEngine {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.callbacks = callbacks;

    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = 800;
    this.height = 600;
    this._hasInitialFit = false;

    this.zoom = 0.35;
    this.panX = 60;
    this.panY = 540;

    this.project = null;
    this.selectedContourId = null;
    this.hoveredContourId = null;
    this.outOfBoundsSet = new Set();

    this.tool = 'select'; // 'select' | 'move' | 'pierce' | 'bridge' | 'chain' | 'ruler'
    this.options = {
      showGrid: true,
      showLeads: true,
      showOrder: true,
      showDimensions: true,
      showRapids: true
    };

    this.selectedContourIds = new Set();
    this.chainPendingIds = [];
    this.chainPendingLinks = [];
    this.chainCurrentWaypoints = [];
    this.rulerPoints = [];
    this.hoverSnap = null;
    this.cursorWorld = { x: 0, y: 0 };

    // Interaction state
    this._rafId = null;
    this._destroyed = false;
    this._spaceDown = false;
    this._isPanning = false;
    this._panLast = { x: 0, y: 0 };
    this._panMoved = false;

    this._isDraggingPart = false;
    this._dragPartId = null;
    this._dragStartWorld = null;
    this._dragDelta = { dx: 0, dy: 0 };
    this._dragContext = null;
    this._dragBlockedBySheet = false;
    this._dragBlockedPartIds = [];
    this._pendingDragWorld = null;
    this._boxSelect = null;
    this._userInteracted = false;
    this._lastFitMode = 'sheet';

    // Company watermark
    this._watermarkImg = new Image();
    this._watermarkLoaded = false;
    this._watermarkImg.onload = () => {
      this._watermarkLoaded = true;
      this.requestRender();
    };
    this._watermarkImg.src = '../../assets/metals-works-watermark.png';

    // Simulation state
    this.sim = {
      playing: false,
      speed: 5,
      timeSec: 0,
      totalTimeSec: 0,
      timeline: [],
      lastFrameMs: 0,
      activeContourId: null
    };

    this._onFrame = this._onFrame.bind(this);
    this._onVisibilityChange = this._onVisibilityChange.bind(this);
    this._bindEvents();
  }

  _bindEvents() {
    document.addEventListener('visibilitychange', this._onVisibilityChange);

    this._resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const rect = entry.contentRect;
        if (rect.width > 0 && rect.height > 0) {
          this.resize(rect.width, rect.height);
        }
      }
    });
    this._resizeObserver.observe(this.canvas.parentElement || this.canvas);

    this.canvas.addEventListener('wheel', (e) => this._handleWheel(e), { passive: false });
    this.canvas.addEventListener('pointerdown', (e) => this._handlePointerDown(e));
    window.addEventListener('pointermove', (e) => this._handlePointerMove(e));
    window.addEventListener('pointerup', (e) => this._handlePointerUp(e));
    this.canvas.addEventListener('dblclick', (e) => this._handleDblClick(e));
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !this._isEditableTarget(e.target)) {
        this._spaceDown = true;
        this._updateCursor();
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this._spaceDown = false;
        this._updateCursor();
      }
    });
  }

  _isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  _onVisibilityChange() {
    if (document.hidden && this.sim.playing) {
      this.pauseSimulation();
      this.callbacks.onSimUpdate?.(this.getSimInfo());
    }
  }

  destroy() {
    this._destroyed = true;
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._resizeObserver?.disconnect();
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
  }

  resize(cssWidth, cssHeight) {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(100, Math.floor(cssWidth));
    this.height = Math.max(100, Math.floor(cssHeight));
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);

    if ((!this._hasInitialFit || !this._userInteracted) && this.project) {
      this._hasInitialFit = true;
      if (this._lastFitMode === 'contours') {
        this.fitToContours(false);
      } else {
        this.fitToView(false);
      }
    }
    this.render();
  }

  setProject(project, { fit = false, fitContours = false } = {}) {
    this.project = project;
    this._refreshBounds();
    this.buildSimulationTimeline();
    if (fitContours) {
      this._hasInitialFit = true;
      this._userInteracted = false;
      this._lastFitMode = 'contours';
      this.fitToContours(false);
    } else if (fit || !this._hasInitialFit) {
      this._hasInitialFit = true;
      this._userInteracted = false;
      this._lastFitMode = 'sheet';
      this.fitToView(false);
    }
    this.requestRender();
  }

  refreshGeometry({ resetSim = true } = {}) {
    this._refreshBounds();
    if (resetSim) {
      const prevRatio = this.sim.totalTimeSec > 0 ? this.sim.timeSec / this.sim.totalTimeSec : 0;
      this.buildSimulationTimeline();
      if (this.sim.playing) {
        this.sim.timeSec = prevRatio * this.sim.totalTimeSec;
      }
    }
    this.requestRender();
  }

  _refreshBounds() {
    if (!this.project) {
      this.outOfBoundsSet = new Set();
      return;
    }
    try {
      const res = validateSheetBounds(this.project);
      this.outOfBoundsSet = new Set(res?.outOfBoundsIds || []);
    } catch {
      this.outOfBoundsSet = new Set();
    }
  }

  setSelectedContour(id) {
    this.selectedContourId = id;
    this.selectedContourIds = id ? new Set([id]) : new Set();
    this.requestRender();
  }

  setSelectedContours(ids, primaryId = null) {
    this.selectedContourIds = new Set(ids || []);
    this.selectedContourId = primaryId ?? (this.selectedContourIds.size > 0 ? [...this.selectedContourIds].pop() : null);
    this.requestRender();
  }

  setTool(tool) {
    this.tool = tool;
    this.hoverSnap = null;
    if (tool !== 'chain') {
      this.chainPendingIds = [];
      this.chainPendingLinks = [];
      this.chainCurrentWaypoints = [];
    }
    this._updateCursor();
    this.requestRender();
  }

  setChainPendingIds(ids, links = [], currentWaypoints = []) {
    this.chainPendingIds = Array.isArray(ids) ? [...ids] : [];
    this.chainPendingLinks = Array.isArray(links) ? links.map((arr) => (Array.isArray(arr) ? [...arr] : [])) : [];
    this.chainCurrentWaypoints = Array.isArray(currentWaypoints) ? [...currentWaypoints] : [];
    this.requestRender();
  }

  setOptions(partial) {
    Object.assign(this.options, partial);
    this.requestRender();
  }

  clearRuler() {
    this.rulerPoints = [];
    this.requestRender();
  }

  // ---- COORDINATE TRANSFORMS (Cartesian Y-up) ----

  worldToScreen(wx, wy) {
    return {
      x: this.panX + wx * this.zoom,
      y: this.panY - wy * this.zoom
    };
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.panX) / this.zoom,
      y: (this.panY - sy) / this.zoom
    };
  }

  fitToView(renderNow = true) {
    if (!this.project) return;
    const sheet = this.project.sheet || { width: 3000, height: 1500 };
    let minX = 0;
    let minY = 0;
    let maxX = sheet.width || 3000;
    let maxY = sheet.height || 1500;

    for (const c of this.project.contours || []) {
      if (!c.segments || c.segments.length === 0) continue;
      const b = contourBBox(c.segments);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }

    const spanX = Math.max(10, maxX - minX);
    const spanY = Math.max(10, maxY - minY);
    const padPx = 48;
    const availW = Math.max(100, this.width - padPx * 2);
    const availH = Math.max(100, this.height - padPx * 2);

    this.zoom = Math.min(availW / spanX, availH / spanY);
    this.zoom = Math.max(0.02, Math.min(100, this.zoom));

    const cxWorld = (minX + maxX) * 0.5;
    const cyWorld = (minY + maxY) * 0.5;
    this.panX = this.width * 0.5 - cxWorld * this.zoom;
    this.panY = this.height * 0.5 + cyWorld * this.zoom;

    this.callbacks.onZoomChange?.(this.zoom);
    if (renderNow) this.requestRender();
  }

  fitToContours(renderNow = true) {
    if (!this.project) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const c of this.project.contours || []) {
      if (!c.segments || c.segments.length === 0) continue;
      const b = contourBBox(c.segments);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }

    if (!Number.isFinite(minX)) {
      this.fitToView(renderNow);
      return;
    }

    const spanX = Math.max(5, maxX - minX);
    const spanY = Math.max(5, maxY - minY);
    const padPx = 72;
    const availW = Math.max(100, this.width - padPx * 2);
    const availH = Math.max(100, this.height - padPx * 2);

    this.zoom = Math.min(availW / spanX, availH / spanY);
    this.zoom = Math.max(0.02, Math.min(100, this.zoom));

    const cxWorld = (minX + maxX) * 0.5;
    const cyWorld = (minY + maxY) * 0.5;
    this.panX = this.width * 0.5 - cxWorld * this.zoom;
    this.panY = this.height * 0.5 + cyWorld * this.zoom;

    this.callbacks.onZoomChange?.(this.zoom);
    if (renderNow) this.requestRender();
  }

  // ---- ON-DEMAND RENDER LOOP ----

  requestRender() {
    if (this._destroyed) return;
    if (this._rafId === null) {
      this._rafId = requestAnimationFrame(this._onFrame);
    }
  }

  _onFrame(nowMs) {
    this._rafId = null;
    if (this._destroyed) return;

    if (this._isDraggingPart && this._pendingDragWorld && this._dragStartWorld) {
      const w = this._pendingDragWorld;
      this._pendingDragWorld = null;
      const rawDx = w.x - this._dragStartWorld.x;
      const rawDy = w.y - this._dragStartWorld.y;
      const res = resolveSafePartDelta(
        this._dragContext || this.project,
        this._dragPartId,
        rawDx,
        rawDy,
        this._dragDelta.dx,
        this._dragDelta.dy
      );
      this._dragDelta = { dx: res.dx, dy: res.dy };
      this._dragBlockedBySheet = Boolean(res.blockedBySheet);
      this._dragBlockedPartIds = res.blockedByPartIds || [];
      this.cursorWorld = w;
      this.callbacks.onCursorMove?.(w);
    }

    if (this.sim.playing && !document.hidden) {
      const dt = this.sim.lastFrameMs > 0 ? Math.min(0.1, (nowMs - this.sim.lastFrameMs) / 1000) : 0;
      this.sim.lastFrameMs = nowMs;
      this.sim.timeSec += dt * this.sim.speed;
      if (this.sim.timeSec >= this.sim.totalTimeSec) {
        this.sim.timeSec = this.sim.totalTimeSec;
        this.sim.playing = false;
      }
      this.callbacks.onSimUpdate?.(this.getSimInfo());
    }

    this.render();

    if (this.sim.playing && !document.hidden) {
      this.requestRender();
    }
  }

  // ---- POINTER & KEYBOARD HANDLERS ----

  _canvasPos(e) {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  }

  _handleWheel(e) {
    e.preventDefault();
    this._userInteracted = true;
    const pos = this._canvasPos(e);
    const before = this.screenToWorld(pos.x, pos.y);
    const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
    const nextZoom = Math.max(0.02, Math.min(120, this.zoom * factor));
    this.zoom = nextZoom;
    this.panX = pos.x - before.x * this.zoom;
    this.panY = pos.y + before.y * this.zoom;

    this.callbacks.onZoomChange?.(this.zoom);
    this.requestRender();
  }

  _handleDblClick(e) {
    if (e.button !== 0) return;
    this.fitToView(true);
  }

  _handlePointerDown(e) {
    this.canvas.focus();
    const pos = this._canvasPos(e);
    const world = this.screenToWorld(pos.x, pos.y);

    // Middle / Right / Space+Left => Pan
    if (e.button === 1 || e.button === 2 || (e.button === 0 && this._spaceDown)) {
      this._isPanning = true;
      this._panLast = { x: e.clientX, y: e.clientY };
      this._panMoved = false;
      this._updateCursor();
      return;
    }

    if (e.button !== 0 || !this.project) return;

    const hitMaxWorld = 12 / this.zoom;
    const hit = hitTestContour(this.project, world.x, world.y, hitMaxWorld);

    if (this.tool === 'ruler') {
      const snap = this._getRulerSnap(world, hit, { ortho: e.shiftKey });
      const pt = snap ? { x: snap.x, y: snap.y } : { x: world.x, y: world.y };
      if (this.rulerPoints.length >= 2) {
        this.rulerPoints = [pt];
      } else {
        this.rulerPoints.push(pt);
      }
      this.callbacks.onRulerChange?.(this.rulerPoints);
      this.requestRender();
      return;
    }

    if (this.tool === 'pierce') {
      if (hit) {
        const snapped = this._snapHitToCorner(hit, world);
        this.callbacks.onSetPierce?.(snapped.contour.id, snapped.segIndex, snapped.t);
      }
      return;
    }

    if (this.tool === 'bridge') {
      if (hit) {
        this.callbacks.onToggleBridge?.(hit.contour.id, hit.segIndex, hit.t, hit.x, hit.y);
      }
      return;
    }

    if (this.tool === 'chain') {
      if (hit) {
        this.callbacks.onChainPick?.({ type: 'contour', contourId: hit.contour.id });
      } else if (this.chainPendingIds.length > 0) {
        this.callbacks.onChainPick?.({
          type: 'waypoint',
          x: Math.round(world.x * 100) / 100,
          y: Math.round(world.y * 100) / 100
        });
      }
      return;
    }

    if (this.tool === 'move') {
      if (e.shiftKey) {
        if (hit) {
          this.callbacks.onSelectContour?.(hit.contour.id, { shiftKey: true });
        }
        return;
      }
      if (hit) {
        this.callbacks.onSelectContour?.(hit.contour.id, { shiftKey: false });
        this._isDraggingPart = true;
        this._dragPartId = hit.contour.partId;
        this._dragStartWorld = { x: world.x, y: world.y };
        this._dragDelta = { dx: 0, dy: 0 };
        this._dragContext = createDragConstraintContext(this.project, hit.contour.partId);
        this._dragBlockedBySheet = false;
        this._dragBlockedPartIds = [];
        this._updateCursor();
      } else {
        this.callbacks.onSelectContour?.(null, { shiftKey: false });
      }
      return;
    }

    // Default 'select'
    if (e.shiftKey) {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      this._boxSelect = {
        startWorld: { x: world.x, y: world.y },
        curWorld: { x: world.x, y: world.y },
        startScreen: { x: sx, y: sy },
        curScreen: { x: sx, y: sy },
        moved: false,
        hitId: hit ? hit.contour.id : null
      };
      return;
    }
    this.callbacks.onSelectContour?.(hit ? hit.contour.id : null, { shiftKey: false });
  }

  _handlePointerMove(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const inside = sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height;

    if (this._isPanning) {
      this._userInteracted = true;
      const dx = e.clientX - this._panLast.x;
      const dy = e.clientY - this._panLast.y;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) this._panMoved = true;
      this.panX += dx;
      this.panY += dy;
      this._panLast = { x: e.clientX, y: e.clientY };
      this.requestRender();
      return;
    }

    if (this._boxSelect) {
      const w = this.screenToWorld(sx, sy);
      this._boxSelect.curWorld = w;
      this._boxSelect.curScreen = { x: sx, y: sy };
      if (Math.hypot(sx - this._boxSelect.startScreen.x, sy - this._boxSelect.startScreen.y) > 4) {
        this._boxSelect.moved = true;
      }
      this.requestRender();
      return;
    }

    if (this._isDraggingPart && this._dragStartWorld) {
      this._pendingDragWorld = this.screenToWorld(sx, sy);
      this.requestRender();
      return;
    }

    if (!inside || !this.project) return;

    const w = this.screenToWorld(sx, sy);
    this.cursorWorld = w;
    this.callbacks.onCursorMove?.(w);

    const hitMaxWorld = 12 / this.zoom;
    const hit = hitTestContour(this.project, w.x, w.y, hitMaxWorld);
    const nextHoverId = hit ? hit.contour.id : null;
    let nextSnap = null;
    if (this.tool === 'pierce') {
      nextSnap = hit ? this._snapHitToCorner(hit, w) : null;
    } else if (this.tool === 'bridge') {
      nextSnap = hit || null;
    } else if (this.tool === 'ruler') {
      nextSnap = this._getRulerSnap(w, hit, { ortho: e.shiftKey });
    }

    const hoverChanged = nextHoverId !== this.hoveredContourId;
    const snapChanged = Boolean(nextSnap) !== Boolean(this.hoverSnap) ||
      (nextSnap && this.hoverSnap && (
        Math.abs(nextSnap.x - this.hoverSnap.x) > 0.01 ||
        Math.abs(nextSnap.y - this.hoverSnap.y) > 0.01 ||
        nextSnap.kind !== this.hoverSnap.kind
      ));
    const rulerLive = this.tool === 'ruler' && this.rulerPoints.length === 1;
    const chainLive = this.tool === 'chain' && this.chainPendingIds.length > 0;

    if (hoverChanged || snapChanged || rulerLive || chainLive) {
      this.hoveredContourId = nextHoverId;
      this.hoverSnap = nextSnap;
      this.callbacks.onHoverContour?.(nextHoverId);
      if (rulerLive) {
        const endPt = nextSnap ? { x: nextSnap.x, y: nextSnap.y } : w;
        this.callbacks.onRulerChange?.([this.rulerPoints[0], endPt]);
      }
      this.requestRender();
    }
  }

  _handlePointerUp() {
    if (this._boxSelect) {
      const bs = this._boxSelect;
      this._boxSelect = null;
    this._userInteracted = false;
    this._lastFitMode = 'sheet';

    // Company watermark
    this._watermarkImg = new Image();
    this._watermarkLoaded = false;
    this._watermarkImg.onload = () => {
      this._watermarkLoaded = true;
      this.requestRender();
    };
    this._watermarkImg.src = '../../assets/metals-works-watermark.png';
      if (bs.moved && this.project?.contours) {
        const minX = Math.min(bs.startWorld.x, bs.curWorld.x);
        const maxX = Math.max(bs.startWorld.x, bs.curWorld.x);
        const minY = Math.min(bs.startWorld.y, bs.curWorld.y);
        const maxY = Math.max(bs.startWorld.y, bs.curWorld.y);
        const matchedIds = [];
        for (const c of this.project.contours) {
          if (c.enabled === false || !c.segments?.length) continue;
          const b = contourBBox(c.segments);
          if (b.minX >= minX && b.maxX <= maxX && b.minY >= minY && b.maxY <= maxY) {
            matchedIds.push(c.id);
          }
        }
        this.callbacks.onBoxSelectContours?.(matchedIds);
      } else if (bs.hitId) {
        this.callbacks.onSelectContour?.(bs.hitId, { shiftKey: true });
      }
      this.requestRender();
      return;
    }
    if (this._isPanning) {
      this._isPanning = false;
      this._updateCursor();
    }
    if (this._isDraggingPart) {
      if (this._pendingDragWorld && this._dragStartWorld) {
        const w = this._pendingDragWorld;
        this._pendingDragWorld = null;
        const res = resolveSafePartDelta(
          this._dragContext || this.project,
          this._dragPartId,
          w.x - this._dragStartWorld.x,
          w.y - this._dragStartWorld.y,
          this._dragDelta.dx,
          this._dragDelta.dy
        );
        this._dragDelta = { dx: res.dx, dy: res.dy };
      }
      const partId = this._dragPartId;
      const { dx, dy } = this._dragDelta;
      this._isDraggingPart = false;
      this._dragPartId = null;
      this._dragStartWorld = null;
      this._dragDelta = { dx: 0, dy: 0 };
      this._dragContext = null;
      this._dragBlockedBySheet = false;
      this._dragBlockedPartIds = [];
      this._updateCursor();

      if (partId && (Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05)) {
        this.callbacks.onMovePartEnd?.(partId, dx, dy);
      } else {
        this.requestRender();
      }
    }
  }

  _updateCursor() {
    if (this._isPanning) {
      this.canvas.style.cursor = 'grabbing';
    } else if (this._spaceDown) {
      this.canvas.style.cursor = 'grab';
    } else if (this._isDraggingPart || this.tool === 'move') {
      this.canvas.style.cursor = 'move';
    } else if (this.tool === 'select') {
      this.canvas.style.cursor = 'default';
    } else {
      this.canvas.style.cursor = 'crosshair';
    }
  }

  // ---- EXECUTION ORDER & PATH HELPERS ----

  _getExecutionUnits() {
    if (!this.project) return [];
    const enabled = (this.project.contours || [])
      .filter((c) => c.enabled !== false && c.segments && c.segments.length > 0)
      .slice()
      .sort((a, b) => (a.cutOrder ?? 0) - (b.cutOrder ?? 0));

    const byId = new Map(enabled.map((c) => [c.id, c]));
    const contourToChain = new Map();
    for (const ch of this.project.chains || []) {
      const validIds = (ch.contourIds || []).filter((id) => byId.has(id));
      if (validIds.length >= 2) {
        for (const id of validIds) {
          contourToChain.set(id, {
            id: ch.id,
            contourIds: validIds,
            links: Array.isArray(ch.links) ? ch.links : []
          });
        }
      }
    }

    const hasOuterChain = [...contourToChain.values()].some((ch) =>
      ch.contourIds.some((id) => {
        const m = byId.get(id);
        return m && !m.isHole;
      })
    );
    const orderedEnabled = hasOuterChain
      ? [
          ...enabled.filter((c) => c.isHole && !contourToChain.has(c.id)),
          ...enabled.filter((c) => !(c.isHole && !contourToChain.has(c.id)))
        ]
      : enabled;

    const visitedChains = new Set();
    const units = [];
    for (const c of orderedEnabled) {
      const ch = contourToChain.get(c.id);
      if (ch) {
        if (visitedChains.has(ch.id)) continue;
        visitedChains.add(ch.id);
        units.push({
          type: 'chain',
          chainId: ch.id,
          links: ch.links,
          contours: ch.contourIds.map((id) => byId.get(id)).filter(Boolean)
        });
      } else {
        units.push({ type: 'single', contours: [c] });
      }
    }
    return units;
  }

  _getContourCutGeometry(contour) {
    const ordered = getOrderedContourSegments(contour);
    const leadIn = buildLeadInSegments(contour);
    const spans = applyBridgesToSegments(ordered, contour.bridges || []);
    const overcut = buildOvercutSegments(contour);
    const leadOut = buildLeadOutSegments(contour);

    let entryPt = null;
    if (leadIn.length > 0) {
      entryPt = { x: leadIn[0].x1, y: leadIn[0].y1 };
    } else if (ordered.length > 0) {
      entryPt = { x: ordered[0].x1, y: ordered[0].y1 };
    }

    let exitPt = null;
    if (leadOut.length > 0) {
      const last = leadOut[leadOut.length - 1];
      exitPt = { x: last.x2, y: last.y2 };
    } else if (overcut.length > 0) {
      const last = overcut[overcut.length - 1];
      exitPt = { x: last.x2, y: last.y2 };
    } else if (ordered.length > 0) {
      const last = ordered[ordered.length - 1];
      exitPt = { x: last.x2, y: last.y2 };
    }

    return { ordered, leadIn, spans, overcut, leadOut, entryPt, exitPt };
  }

  _appendSegmentsToPath(path, segments, dx = 0, dy = 0) {
    let lastSx = null;
    let lastSy = null;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const p1 = this.worldToScreen(seg.x1 + dx, seg.y1 + dy);
      if (lastSx === null || Math.hypot(p1.x - lastSx, p1.y - lastSy) > 0.5) {
        path.moveTo(p1.x, p1.y);
      }
      if (seg.type === 'line') {
        const p2 = this.worldToScreen(seg.x2 + dx, seg.y2 + dy);
        path.lineTo(p2.x, p2.y);
        lastSx = p2.x;
        lastSy = p2.y;
      } else if (seg.type === 'arc') {
        const c = this.worldToScreen(seg.cx + dx, seg.cy + dy);
        const rWorld = seg.r || dist(seg.x1, seg.y1, seg.cx, seg.cy);
        const rScreen = rWorld * this.zoom;
        const a1w = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
        const sweepW = arcSweep(seg);
        const a1s = -a1w;
        const a2s = -(a1w + sweepW);
        const p2 = this.worldToScreen(seg.x2 + dx, seg.y2 + dy);
        if (rScreen > 0.05) {
          path.arc(c.x, c.y, rScreen, a1s, a2s, Boolean(seg.ccw));
        } else {
          path.lineTo(p2.x, p2.y);
        }
        lastSx = p2.x;
        lastSy = p2.y;
      }
    }
  }

  // ---- SIMULATION TIMELINE ----

  buildSimulationTimeline() {
    const timeline = [];
    if (!this.project) {
      this.sim.timeline = [];
      this.sim.totalTimeSec = 0;
      this.sim.timeSec = 0;
      return;
    }

    const sheet = this.project.sheet || {};
    const rapidSpeedSec = Math.max(10, (sheet.rapidSpeed || 12000) / 60);
    const baseCutSpeedSec = Math.max(1, (sheet.cutSpeed || 1800) / 60);
    const pierceSec = Math.max(0, sheet.pierceTimeSec ?? 0.6);

    let tAcc = 0;
    let curX = 0;
    let curY = 0;

    const pushRapid = (tx, ty, contourId = null) => {
      const d = dist(curX, curY, tx, ty);
      if (d < 0.01) return;
      const dur = d / rapidSpeedSec;
      timeline.push({
        kind: 'rapid',
        contourId,
        seg: { type: 'line', x1: curX, y1: curY, x2: tx, y2: ty },
        t0: tAcc,
        t1: tAcc + dur
      });
      tAcc += dur;
      curX = tx;
      curY = ty;
    };

    const pushCutSegs = (segs, contourId, speedMmSec) => {
      for (const seg of segs) {
        const len = segmentLength(seg);
        if (len < 1e-4) continue;
        const dur = len / speedMmSec;
        timeline.push({
          kind: 'cut',
          contourId,
          seg,
          t0: tAcc,
          t1: tAcc + dur
        });
        tAcc += dur;
        curX = seg.x2;
        curY = seg.y2;
      }
    };

    const units = this._getExecutionUnits();
    for (const unit of units) {
      const first = unit.contours[0];
      const firstGeom = this._getContourCutGeometry(first);
      if (!firstGeom.entryPt) continue;

      pushRapid(firstGeom.entryPt.x, firstGeom.entryPt.y, first.id);
      if (pierceSec > 0) {
        timeline.push({
          kind: 'pierce',
          contourId: first.id,
          x: curX,
          y: curY,
          t0: tAcc,
          t1: tAcc + pierceSec
        });
        tAcc += pierceSec;
      }

      for (let ci = 0; ci < unit.contours.length; ci++) {
        const c = unit.contours[ci];
        const geom = ci === 0 ? firstGeom : this._getContourCutGeometry(c);
        const feedFactor = Math.max(0.1, (c.feedOverride || 100) / 100);
        const cutSpeed = baseCutSpeedSec * feedFactor;

        if (ci > 0 && geom.entryPt) {
          // Chain link cut (plasma stays ON, through any intermediate waypoints)
          const waypoints = Array.isArray(unit.links?.[ci - 1]) ? unit.links[ci - 1] : [];
          for (const wp of waypoints) {
            pushCutSegs(
              [{ type: 'line', x1: curX, y1: curY, x2: wp.x, y2: wp.y }],
              c.id,
              cutSpeed
            );
          }
          pushCutSegs(
            [{ type: 'line', x1: curX, y1: curY, x2: geom.entryPt.x, y2: geom.entryPt.y }],
            c.id,
            cutSpeed
          );
        }

        pushCutSegs(geom.leadIn, c.id, cutSpeed);
        for (let si = 0; si < geom.spans.length; si++) {
          const span = geom.spans[si];
          if (si > 0 && span.length > 0) {
            // Micro-joint bridge skip: rapid across gap + pierce
            pushRapid(span[0].x1, span[0].y1, c.id);
            if (pierceSec > 0) {
              timeline.push({
                kind: 'pierce',
                contourId: c.id,
                x: curX,
                y: curY,
                t0: tAcc,
                t1: tAcc + pierceSec * 0.5
              });
              tAcc += pierceSec * 0.5;
            }
          }
          pushCutSegs(span, c.id, cutSpeed);
        }
        pushCutSegs(geom.overcut, c.id, cutSpeed);
        pushCutSegs(geom.leadOut, c.id, cutSpeed);
      }
    }

    if (units.length > 0) {
      pushRapid(0, 0, null);
    }

    this.sim.timeline = timeline;
    this.sim.totalTimeSec = tAcc;
    if (this.sim.timeSec > tAcc) this.sim.timeSec = tAcc;
    this.callbacks.onSimUpdate?.(this.getSimInfo());
  }

  playSimulation() {
    if (this.sim.totalTimeSec <= 0) return;
    if (this.sim.timeSec >= this.sim.totalTimeSec - 1e-4) {
      this.sim.timeSec = 0;
    }
    this.sim.playing = true;
    this.sim.lastFrameMs = performance.now();
    this.callbacks.onSimUpdate?.(this.getSimInfo());
    this.requestRender();
  }

  pauseSimulation() {
    this.sim.playing = false;
    this.callbacks.onSimUpdate?.(this.getSimInfo());
  }

  resetSimulation() {
    this.sim.playing = false;
    this.sim.timeSec = 0;
    this.sim.activeContourId = null;
    this.callbacks.onSimUpdate?.(this.getSimInfo());
    this.requestRender();
  }

  seekSimulation(ratio) {
    const r = Math.max(0, Math.min(1, ratio));
    this.sim.timeSec = r * this.sim.totalTimeSec;
    this.callbacks.onSimUpdate?.(this.getSimInfo());
    this.requestRender();
  }

  setSimulationSpeed(speed) {
    this.sim.speed = Math.max(0.5, Number(speed) || 5);
  }

  getSimInfo() {
    const active = this._sampleSimulationAt(this.sim.timeSec);
    this.sim.activeContourId = active ? active.contourId : null;
    return {
      playing: this.sim.playing,
      timeSec: this.sim.timeSec,
      totalTimeSec: this.sim.totalTimeSec,
      ratio: this.sim.totalTimeSec > 0 ? this.sim.timeSec / this.sim.totalTimeSec : 0,
      activeContourId: this.sim.activeContourId,
      phase: active ? active.kind : 'idle'
    };
  }

  _sampleSimulationAt(tSec) {
    const tl = this.sim.timeline;
    if (!tl || tl.length === 0) return null;
    for (let i = 0; i < tl.length; i++) {
      const ev = tl[i];
      if (tSec <= ev.t1 || i === tl.length - 1) {
        const span = Math.max(1e-6, ev.t1 - ev.t0);
        const u = Math.max(0, Math.min(1, (tSec - ev.t0) / span));
        if (ev.kind === 'pierce') {
          return { kind: 'pierce', x: ev.x, y: ev.y, contourId: ev.contourId, u };
        }
        const pt = pointAtSegment(ev.seg, u);
        return { kind: ev.kind, x: pt.x, y: pt.y, contourId: ev.contourId, u };
      }
    }
    return null;
  }

  // ---- MAIN RENDER ----

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Background
    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, w, h);

    if (!this.project) return;

    const sheet = this.project.sheet || { width: 3000, height: 1500, margin: 10 };
    const sw = sheet.width || 3000;
    const sh = sheet.height || 1500;
    const m = getSheetMargins(sheet);

    // 2. Sheet & Grid
    const tl = this.worldToScreen(0, sh);
    const br = this.worldToScreen(sw, 0);
    const sheetPxW = br.x - tl.x;
    const sheetPxH = br.y - tl.y;

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(tl.x, tl.y, sheetPxW, sheetPxH);

    if (this.options.showGrid) {
      this._drawGrid(ctx, w, h);
    }

    // Subtle company watermark anchored to the center of the sheet (world-space)
    if (this._watermarkLoaded && this._watermarkImg.naturalWidth > 0 && sheetPxW > 40) {
      const targetW = Math.min(sheetPxW * 0.52, sheetPxH * 1.4);
      const aspect = this._watermarkImg.naturalHeight / this._watermarkImg.naturalWidth;
      const targetH = targetW * aspect;
      ctx.save();
      ctx.globalAlpha = 0.045;
      ctx.drawImage(
        this._watermarkImg,
        tl.x + (sheetPxW - targetW) * 0.5,
        tl.y + (sheetPxH - targetH) * 0.5,
        targetW,
        targetH
      );
      ctx.restore();
    }

    // Sheet border
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(tl.x, tl.y, sheetPxW, sheetPxH);

    // Margin dashed rectangle (supports uniform or per-edge L/P/D/G margins)
    if ((m.left > 0 || m.right > 0 || m.bottom > 0 || m.top > 0) && sw > m.left + m.right && sh > m.bottom + m.top) {
      const mtl = this.worldToScreen(m.left, sh - m.top);
      const mbr = this.worldToScreen(sw - m.right, m.bottom);
      ctx.save();
      const sheetBlocked = this._isDraggingPart && this._dragBlockedBySheet && sheet.enforceSafeSpacing !== false;
      ctx.strokeStyle = sheetBlocked ? 'rgba(244, 63, 94, 0.92)' : '#334155';
      ctx.lineWidth = sheetBlocked ? 2 : 1;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(mtl.x, mtl.y, mbr.x - mtl.x, mbr.y - mtl.y);
      ctx.restore();
    } else if (this._isDraggingPart && this._dragBlockedBySheet && sheet.enforceSafeSpacing !== false) {
      ctx.save();
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.92)';
      ctx.lineWidth = 2.2;
      ctx.strokeRect(tl.x, tl.y, sheetPxW, sheetPxH);
      ctx.restore();
    }

    // Origin (0,0) triad
    this._drawOrigin(ctx);

    // 3. Batch geometries into Path2Ds
    const outerPath = new Path2D();
    const holePath = new Path2D();
    const disabledPath = new Path2D();
    const oobPath = new Path2D();
    const selectedPath = new Path2D();
    const hoveredPath = new Path2D();
    const leadInPath = new Path2D();
    const leadOutPath = new Path2D();
    const overcutPath = new Path2D();
    const rapidPath = new Path2D();
    const chainPath = new Path2D();

    const pierceDots = [];
    const arrowMarkers = [];
    const bridgeMarkers = [];
    const orderBadges = [];
    const holeLabels = [];

    const contours = this.project.contours || [];
    const dragPartId = this._isDraggingPart ? this._dragPartId : null;
    const dragDx = dragPartId ? this._dragDelta.dx : 0;
    const dragDy = dragPartId ? this._dragDelta.dy : 0;

    // Collect rapid & chain links from execution units
    const chainArrows = [];
    const chainWaypointDots = [];
    const units = this._getExecutionUnits();
    let curX = 0;
    let curY = 0;
    let orderIdx = 1;

    for (const unit of units) {
      for (let ci = 0; ci < unit.contours.length; ci++) {
        const c = unit.contours[ci];
        const dx = c.partId === dragPartId ? dragDx : 0;
        const dy = c.partId === dragPartId ? dragDy : 0;
        const geom = this._getContourCutGeometry(c);

        if (geom.entryPt) {
          const ex = geom.entryPt.x + dx;
          const ey = geom.entryPt.y + dy;
          if (ci === 0) {
            if (this.options.showRapids) {
              const p1 = this.worldToScreen(curX, curY);
              const p2 = this.worldToScreen(ex, ey);
              rapidPath.moveTo(p1.x, p1.y);
              rapidPath.lineTo(p2.x, p2.y);
            }
          } else {
            const waypoints = Array.isArray(unit.links?.[ci - 1]) ? unit.links[ci - 1] : [];
            const pts = [{ x: curX, y: curY }, ...waypoints, { x: ex, y: ey }];
            for (let wi = 0; wi < pts.length - 1; wi++) {
              const p1 = this.worldToScreen(pts[wi].x, pts[wi].y);
              const p2 = this.worldToScreen(pts[wi + 1].x, pts[wi + 1].y);
              chainPath.moveTo(p1.x, p1.y);
              chainPath.lineTo(p2.x, p2.y);
              const lenPx = Math.hypot(p2.x - p1.x, p2.y - p1.y);
              if (lenPx > 14) {
                chainArrows.push({
                  mx: (p1.x + p2.x) * 0.5,
                  my: (p1.y + p2.y) * 0.5,
                  ang: Math.atan2(p2.y - p1.y, p2.x - p1.x)
                });
              }
              if (wi > 0) {
                chainWaypointDots.push(p1);
              }
            }
          }
        }

        if (geom.exitPt) {
          curX = geom.exitPt.x + dx;
          curY = geom.exitPt.y + dy;
        }

        if (this.options.showOrder && geom.entryPt) {
          orderBadges.push({
            num: orderIdx++,
            x: geom.entryPt.x + dx,
            y: geom.entryPt.y + dy,
            isChained: unit.type === 'chain'
          });
        }
      }
    }

    if (this.options.showRapids && units.length > 0) {
      const p1 = this.worldToScreen(curX, curY);
      const p0 = this.worldToScreen(0, 0);
      rapidPath.moveTo(p1.x, p1.y);
      rapidPath.lineTo(p0.x, p0.y);
    }

    // Batch contour geometry
    for (const c of contours) {
      if (!c.segments || c.segments.length === 0) continue;
      const dx = c.partId === dragPartId ? dragDx : 0;
      const dy = c.partId === dragPartId ? dragDy : 0;
      const ordered = getOrderedContourSegments(c);
      const spans = applyBridgesToSegments(ordered, c.bridges || []);

      const isSelected = c.id === this.selectedContourId || this.selectedContourIds.has(c.id);
      const isHovered = c.id === this.hoveredContourId;
      const isOob = this.outOfBoundsSet.has(c.id);
      const isDisabled = c.enabled === false;

      for (const span of spans) {
        if (isDisabled) {
          this._appendSegmentsToPath(disabledPath, span, dx, dy);
        } else if (isSelected) {
          this._appendSegmentsToPath(selectedPath, span, dx, dy);
        } else if (isOob) {
          this._appendSegmentsToPath(oobPath, span, dx, dy);
        } else if (c.isHole) {
          this._appendSegmentsToPath(holePath, span, dx, dy);
        } else {
          this._appendSegmentsToPath(outerPath, span, dx, dy);
        }
        if (isHovered && !isSelected) {
          this._appendSegmentsToPath(hoveredPath, span, dx, dy);
        }
      }

      // Bridge gap markers
      for (const b of c.bridges || []) {
        const seg = c.segments[b.segIndex];
        if (!seg) continue;
        const pt = pointAtSegment(seg, b.t);
        const tan = tangentAtSegment(seg, b.t);
        bridgeMarkers.push({ x: pt.x + dx, y: pt.y + dy, tx: tan.x, ty: tan.y, width: b.width || 3 });
      }

      // Lead-in / Lead-out / Overcut
      if (this.options.showLeads && !isDisabled) {
        const li = buildLeadInSegments(c);
        const lo = buildLeadOutSegments(c);
        const oc = buildOvercutSegments(c);

        if (li.length > 0) {
          this._appendSegmentsToPath(leadInPath, li, dx, dy);
          pierceDots.push({ x: li[0].x1 + dx, y: li[0].y1 + dy, selected: isSelected });
          const lastLi = li[li.length - 1];
          const tanLi = tangentAtSegment(lastLi, 1);
          arrowMarkers.push({ x: lastLi.x2 + dx, y: lastLi.y2 + dy, tx: tanLi.x, ty: tanLi.y, color: '#10b981' });
        } else if (ordered.length > 0) {
          pierceDots.push({ x: ordered[0].x1 + dx, y: ordered[0].y1 + dy, selected: isSelected });
        }

        if (oc.length > 0) {
          this._appendSegmentsToPath(overcutPath, oc, dx, dy);
        }
        if (lo.length > 0) {
          this._appendSegmentsToPath(leadOutPath, lo, dx, dy);
        }

        if ((isSelected || isHovered) && ordered.length > 0) {
          const midSeg = ordered[0];
          const midPt = pointAtSegment(midSeg, 0.5);
          const midTan = tangentAtSegment(midSeg, 0.5);
          arrowMarkers.push({ x: midPt.x + dx, y: midPt.y + dy, tx: midTan.x, ty: midTan.y, color: '#fbbf24' });
        }
      }

      // Hole Ø labels
      if (this.options.showDimensions && c.circleInfo && c.circleInfo.r * 2 * this.zoom >= 24) {
        holeLabels.push({
          x: c.circleInfo.cx + dx,
          y: c.circleInfo.cy + dy,
          rPx: c.circleInfo.r * this.zoom,
          text: `Ø${fmtNum(c.circleInfo.diameter)}`,
          selected: isSelected
        });
      }
    }

    // 4. Stroke batched Path2Ds
    if (this.options.showRapids) {
      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 5]);
      ctx.stroke(rapidPath);
      ctx.restore();
    }

    // Chain links (continuous torch-ON cut between end of element and start of next)
    ctx.save();
    ctx.strokeStyle = '#c084fc';
    ctx.lineWidth = 2.2;
    ctx.setLineDash([]);
    ctx.stroke(chainPath);
    ctx.fillStyle = '#c084fc';
    for (const arr of chainArrows) {
      ctx.save();
      ctx.translate(arr.mx, arr.my);
      ctx.rotate(arr.ang);
      ctx.beginPath();
      ctx.moveTo(6, 0);
      ctx.lineTo(-4, -4);
      ctx.lineTo(-4, 4);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    for (const dp of chainWaypointDots) {
      ctx.beginPath();
      ctx.arc(dp.x, dp.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Disabled contours
    ctx.save();
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 4]);
    ctx.stroke(disabledPath);
    ctx.restore();

    // Normal holes
    ctx.strokeStyle = '#818cf8';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke(holePath);

    // Normal outers
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 2;
    ctx.stroke(outerPath);

    // Out-of-bounds contours
    ctx.save();
    ctx.strokeStyle = 'rgba(244, 63, 94, 0.35)';
    ctx.lineWidth = 6;
    ctx.stroke(oobPath);
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 2.2;
    ctx.stroke(oobPath);
    ctx.restore();

    // Hovered contour
    ctx.strokeStyle = 'rgba(241, 245, 249, 0.75)';
    ctx.lineWidth = 2.8;
    ctx.stroke(hoveredPath);

    // Selected contour (glow + crisp amber stroke)
    ctx.save();
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.28)';
    ctx.lineWidth = 7;
    ctx.stroke(selectedPath);
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 2.6;
    ctx.stroke(selectedPath);
    ctx.restore();

    // Leads & Overcut
    if (this.options.showLeads) {
      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 1.6;
      ctx.stroke(leadInPath);

      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.6;
      ctx.stroke(overcutPath);

      ctx.strokeStyle = '#fb7185';
      ctx.lineWidth = 1.5;
      ctx.stroke(leadOutPath);

      for (const dot of pierceDots) {
        const p = this.worldToScreen(dot.x, dot.y);
        ctx.beginPath();
        ctx.arc(p.x, p.y, dot.selected ? 4.2 : 3.2, 0, Math.PI * 2);
        ctx.fillStyle = '#10b981';
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = '#0b1120';
        ctx.stroke();
      }

      for (const arr of arrowMarkers) {
        this._drawArrow(ctx, arr.x, arr.y, arr.tx, arr.ty, arr.color, 7);
      }
    }

    // Bridge micro-joint markers
    for (const bm of bridgeMarkers) {
      const p = this.worldToScreen(bm.x, bm.y);
      // Perpendicular in screen coords: world tangent (tx, ty) -> screen (tx, -ty) -> perp (ty, tx)
      const px = bm.ty;
      const py = bm.tx;
      const norm = Math.hypot(px, py) || 1;
      const nx = (px / norm) * 6;
      const ny = (py / norm) * 6;
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(p.x - nx, p.y - ny);
      ctx.lineTo(p.x + nx, p.y + ny);
      ctx.stroke();
    }

    // Screen-space collision registry to avoid overlapping labels/badges
    const placedLabels = [
      // Reserve top HUD bar area
      { x: 8, y: 6, w: Math.min(w - 16, 660), h: 36 }
    ];
    const rectsOverlap = (a, b, pad = 2) =>
      a.x < b.x + b.w + pad && a.x + a.w + pad > b.x &&
      a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
    const isFreeRect = (rect) => !placedLabels.some((p) => rectsOverlap(rect, p));

    // Selected contour bounding box dimensions
    if (this.options.showDimensions && this.selectedContourId) {
      const sel = contours.find((c) => c.id === this.selectedContourId);
      if (sel && sel.segments.length > 0) {
        const dx = sel.partId === dragPartId ? dragDx : 0;
        const dy = sel.partId === dragPartId ? dragDy : 0;
        const dimRect = this._drawSelectedDimensions(ctx, sel, dx, dy);
        if (dimRect) placedLabels.push(dimRect);
      }
    }

    // Cut order badges (placed cleanly before hole labels, avoiding dimension pill)
    if (this.options.showOrder && orderBadges.length > 0) {
      ctx.font = '700 10px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const offsets = [
        [10, -10], [-10, -10], [10, 10], [-10, 10],
        [0, -18], [0, 18], [18, 0], [-18, 0],
        [18, -18], [-18, -18]
      ];
      for (const b of orderBadges) {
        const p = this.worldToScreen(b.x, b.y);
        let bx = p.x + 10;
        let by = p.y - 10;
        for (const [ox, oy] of offsets) {
          const cand = { x: p.x + ox - 8, y: p.y + oy - 8, w: 16, h: 16 };
          if (isFreeRect(cand)) {
            bx = p.x + ox;
            by = p.y + oy;
            break;
          }
        }
        placedLabels.push({ x: bx - 8, y: by - 8, w: 16, h: 16 });
        ctx.beginPath();
        ctx.arc(bx, by, 8, 0, Math.PI * 2);
        ctx.fillStyle = b.isChained ? '#7e22ce' : '#1e293b';
        ctx.fill();
        ctx.strokeStyle = b.isChained ? '#c084fc' : '#475569';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(String(b.num), bx, by + 0.5);
      }
    }

    // Hole Ø labels (avoid overlaps with dimension pill & order badges)
    if (holeLabels.length > 0) {
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const lbl of holeLabels) {
        const p = this.worldToScreen(lbl.x, lbl.y);
        const tw = ctx.measureText(lbl.text).width + 8;
        const candidates = [
          { x: p.x, y: p.y },
          { x: p.x, y: p.y + lbl.rPx + 12 },
          { x: p.x, y: p.y - lbl.rPx - 12 }
        ];
        let chosen = null;
        for (const cPt of candidates) {
          const rect = { x: cPt.x - tw * 0.5, y: cPt.y - 8, w: tw, h: 16 };
          if (isFreeRect(rect)) {
            chosen = { ...cPt, rect };
            break;
          }
        }
        if (!chosen) continue;
        placedLabels.push(chosen.rect);
        ctx.fillStyle = 'rgba(11, 17, 32, 0.78)';
        ctx.fillRect(chosen.rect.x, chosen.rect.y, tw, 16);
        ctx.fillStyle = lbl.selected ? '#fde047' : '#cbd5e1';
        ctx.fillText(lbl.text, chosen.x, chosen.y);
      }
    }

    // Pending chain selection highlights
    if (this.tool === 'chain' && this.chainPendingIds.length > 0) {
      this._drawChainOverlay(ctx, contours);
    }

    // Hover snap preview for pierce / bridge / ruler tools
    if (this.hoverSnap) {
      if (this.hoverSnap.circleCenter) {
        const cp = this.worldToScreen(this.hoverSnap.circleCenter.x, this.hoverSnap.circleCenter.y);
        ctx.save();
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cp.x - 8, cp.y);
        ctx.lineTo(cp.x + 8, cp.y);
        ctx.moveTo(cp.x, cp.y - 8);
        ctx.lineTo(cp.x, cp.y + 8);
        ctx.stroke();
        ctx.restore();
      }
      if (this.hoverSnap.kind !== 'center') {
        const p = this.worldToScreen(this.hoverSnap.x, this.hoverSnap.y);
        if (this.hoverSnap.kind === 'corner') {
          ctx.save();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.6;
          ctx.fillStyle = '#10b981';
          ctx.beginPath();
          ctx.rect(p.x - 5.5, p.y - 5.5, 11, 11);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 5.5, 0, Math.PI * 2);
          ctx.fillStyle = this.tool === 'pierce' ? '#10b981' : '#f59e0b';
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
      }
    }

    // Ruler measurement overlay
    if (this.rulerPoints.length > 0) {
      this._drawRuler(ctx);
    }

    // Shift+drag box selection overlay
    if (this._boxSelect?.moved) {
      const x1 = Math.min(this._boxSelect.startScreen.x, this._boxSelect.curScreen.x);
      const y1 = Math.min(this._boxSelect.startScreen.y, this._boxSelect.curScreen.y);
      const w = Math.abs(this._boxSelect.curScreen.x - this._boxSelect.startScreen.x);
      const h = Math.abs(this._boxSelect.curScreen.y - this._boxSelect.startScreen.y);
      ctx.save();
      ctx.fillStyle = 'rgba(16, 185, 129, 0.22)';
      ctx.fillRect(x1, y1, w, h);
      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(x1, y1, w, h);
      ctx.restore();
    }

    // Simulation progress & torch head
    if (this.sim.playing || this.sim.timeSec > 0) {
      this._drawSimulation(ctx);
    }

    // Active drag collision / boundary feedback
    if (this._isDraggingPart && sheet.enforceSafeSpacing !== false) {
      if (this._dragBlockedPartIds.length > 0) {
        const blockedSet = new Set(this._dragBlockedPartIds);
        const cushionPath = new Path2D();
        for (const c of contours) {
          if (c.enabled !== false && !c.isHole && blockedSet.has(c.partId)) {
            this._appendSegmentsToPath(cushionPath, c.segments, 0, 0);
          }
        }
        const spacing = Math.max(0, sheet.partSpacing ?? 0);
        ctx.save();
        ctx.lineJoin = 'bevel';
        ctx.lineCap = 'butt';
        if (spacing > 0) {
          ctx.strokeStyle = 'rgba(244, 63, 94, 0.22)';
          ctx.lineWidth = Math.min(20, Math.max(6, spacing * 0.8 * this.zoom));
          ctx.stroke(cushionPath);
        }
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 2.4;
        ctx.stroke(cushionPath);
        ctx.restore();
      }

      if (this._dragBlockedBySheet || this._dragBlockedPartIds.length > 0) {
        const msgs = [];
        if (this._dragBlockedPartIds.length > 0) {
          msgs.push(`odstęp detali (${fmtNum(sheet.partSpacing ?? 0)} mm)`);
        }
        if (this._dragBlockedBySheet) {
          const edgeStr = sheet.usePerEdgeMargins
            ? `L:${fmtNum(m.left)} P:${fmtNum(m.right)} D:${fmtNum(m.bottom)} G:${fmtNum(m.top)}`
            : fmtNum(m.left);
          msgs.push(`krawędź blachy (${edgeStr} mm)`);
        }
        const text = `Blokada: ${msgs.join(' + ')}`;
        ctx.save();
        ctx.font = '600 11.5px "Segoe UI", system-ui, sans-serif';
        const tw = ctx.measureText(text).width + 22;
        const px = (w - tw) * 0.5;
        const py = Math.max(46, h - 38);
        ctx.fillStyle = 'rgba(127, 29, 29, 0.92)';
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(px, py, tw, 24, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#fecdd3';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, w * 0.5, py + 12);
        ctx.restore();
      }
    }
  }

  _drawGrid(ctx, w, h) {
    const targetPx = 48;
    const rawWorldStep = targetPx / this.zoom;
    let step = GRID_STEPS[GRID_STEPS.length - 1];
    for (const s of GRID_STEPS) {
      if (s >= rawWorldStep) {
        step = s;
        break;
      }
    }

    const topLeftW = this.screenToWorld(0, 0);
    const botRightW = this.screenToWorld(w, h);
    const minX = Math.floor(topLeftW.x / step) * step;
    const maxX = Math.ceil(botRightW.x / step) * step;
    const minY = Math.floor(botRightW.y / step) * step;
    const maxY = Math.ceil(topLeftW.y / step) * step;

    const minorPath = new Path2D();
    const majorPath = new Path2D();
    const majorStep = step * 5;

    for (let x = minX; x <= maxX; x += step) {
      const sx = Math.round(this.panX + x * this.zoom) + 0.5;
      const target = Math.abs(x % majorStep) < 1e-6 ? majorPath : minorPath;
      target.moveTo(sx, 0);
      target.lineTo(sx, h);
    }
    for (let y = minY; y <= maxY; y += step) {
      const sy = Math.round(this.panY - y * this.zoom) + 0.5;
      const target = Math.abs(y % majorStep) < 1e-6 ? majorPath : minorPath;
      target.moveTo(0, sy);
      target.lineTo(w, sy);
    }

    ctx.strokeStyle = 'rgba(30, 41, 59, 0.48)';
    ctx.lineWidth = 1;
    ctx.stroke(minorPath);

    ctx.strokeStyle = 'rgba(51, 65, 85, 0.55)';
    ctx.stroke(majorPath);

    // Subtle axis scale labels along sheet bottom and left
    ctx.fillStyle = '#64748b';
    ctx.font = '10px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const yAxisLabel = Math.min(h - 16, Math.max(4, this.panY + 5));
    for (let x = minX; x <= maxX; x += majorStep) {
      const sx = this.panX + x * this.zoom;
      if (sx > 30 && sx < w - 20) {
        ctx.fillText(fmtNum(x), sx, yAxisLabel);
      }
    }
  }

  _drawOrigin(ctx) {
    const o = this.worldToScreen(0, 0);
    const axisLen = 28;
    // X axis (red/rose)
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(o.x, o.y);
    ctx.lineTo(o.x + axisLen, o.y);
    ctx.stroke();

    // Y axis (emerald/cyan)
    ctx.strokeStyle = '#10b981';
    ctx.beginPath();
    ctx.moveTo(o.x, o.y);
    ctx.lineTo(o.x, o.y - axisLen);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(o.x, o.y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#f8fafc';
    ctx.fill();

    ctx.font = '600 10px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('(0,0)', o.x + 5, o.y + 4);
  }

  _drawArrow(ctx, wx, wy, tx, ty, color, size = 7) {
    const p = this.worldToScreen(wx, wy);
    const ang = Math.atan2(-ty, tx);
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + Math.cos(ang + Math.PI - 0.48) * size, p.y + Math.sin(ang + Math.PI - 0.48) * size);
    ctx.lineTo(p.x + Math.cos(ang - Math.PI + 0.48) * size, p.y + Math.sin(ang - Math.PI + 0.48) * size);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  _drawSelectedDimensions(ctx, contour, dx, dy) {
    const b = contourBBox(contour.segments);
    const tl = this.worldToScreen(b.minX + dx, b.maxY + dy);
    const br = this.worldToScreen(b.maxX + dx, b.minY + dy);

    ctx.save();
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
    ctx.restore();

    const label = `${fmtNum(b.width)} × ${fmtNum(b.height)} mm`;
    ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
    const tw = ctx.measureText(label).width + 10;
    const cx = (tl.x + br.x) * 0.5;
    const ty = Math.max(54, tl.y - 18);
    const rect = { x: cx - tw * 0.5, y: ty - 8, w: tw, h: 16 };
    ctx.fillStyle = 'rgba(15, 23, 42, 0.90)';
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.fillStyle = '#fde047';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, cx, ty);
    return rect;
  }

  _drawChainOverlay(ctx, contours) {
    const badges = [];
    const links = [];
    const wpScreenDots = [];
    let prevExitScreen = null;
    for (let i = 0; i < this.chainPendingIds.length; i++) {
      const c = contours.find((x) => x.id === this.chainPendingIds[i]);
      if (!c) continue;
      const geom = this._getContourCutGeometry(c);
      const b = contourBBox(c.segments);
      const centerP = this.worldToScreen(b.cx, b.cy);
      const entryP = geom.entryPt ? this.worldToScreen(geom.entryPt.x, geom.entryPt.y) : centerP;
      const exitP = geom.exitPt ? this.worldToScreen(geom.exitPt.x, geom.exitPt.y) : centerP;
      if (prevExitScreen) {
        const wps = Array.isArray(this.chainPendingLinks[i - 1]) ? this.chainPendingLinks[i - 1] : [];
        let lastP = prevExitScreen;
        for (const wp of wps) {
          const wpP = this.worldToScreen(wp.x, wp.y);
          links.push({ from: lastP, to: wpP });
          wpScreenDots.push(wpP);
          lastP = wpP;
        }
        links.push({ from: lastP, to: entryP });
      }
      badges.push(entryP);
      prevExitScreen = exitP;
    }
    if (badges.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#c084fc';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      for (const ln of links) {
        ctx.moveTo(ln.from.x, ln.from.y);
        ctx.lineTo(ln.to.x, ln.to.y);
      }
      if (prevExitScreen) {
        let lastP = prevExitScreen;
        for (const wp of this.chainCurrentWaypoints) {
          const wpP = this.worldToScreen(wp.x, wp.y);
          ctx.moveTo(lastP.x, lastP.y);
          ctx.lineTo(wpP.x, wpP.y);
          wpScreenDots.push(wpP);
          lastP = wpP;
        }
        const cur = this.worldToScreen(this.cursorWorld.x, this.cursorWorld.y);
        ctx.moveTo(lastP.x, lastP.y);
        ctx.lineTo(cur.x, cur.y);
      }
      ctx.stroke();
      ctx.fillStyle = '#e9d5ff';
      for (const dp of wpScreenDots) {
        ctx.beginPath();
        ctx.arc(dp.x, dp.y, 4, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      for (let i = 0; i < badges.length; i++) {
        ctx.beginPath();
        ctx.arc(badges[i].x, badges[i].y, 10, 0, Math.PI * 2);
        ctx.fillStyle = '#7e22ce';
        ctx.fill();
        ctx.strokeStyle = '#f3e8ff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 10px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), badges[i].x, badges[i].y);
      }
    }
  }

  _snapHitToCorner(hit, world) {
    if (!hit || !hit.contour?.segments?.length) return hit;
    const cornerTol = 11 / this.zoom;
    const segs = hit.contour.segments;
    let best = null;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const d = Math.hypot(world.x - s.x1, world.y - s.y1);
      if (d <= cornerTol && (!best || d < best.d)) {
        best = { segIndex: i, t: 0, x: s.x1, y: s.y1, d };
      }
      if (!hit.contour.isClosed && i === segs.length - 1) {
        const dEnd = Math.hypot(world.x - s.x2, world.y - s.y2);
        if (dEnd <= cornerTol && (!best || dEnd < best.d)) {
          best = { segIndex: i, t: 1, x: s.x2, y: s.y2, d: dEnd };
        }
      }
    }
    if (best) {
      return {
        ...hit,
        segIndex: best.segIndex,
        t: best.t,
        x: best.x,
        y: best.y,
        kind: 'corner'
      };
    }
    return hit;
  }

  _getCircleCenter(contour) {
    if (!contour || contour.enabled === false || !contour.segments?.length) return null;
    if (contour.circleInfo && Number.isFinite(contour.circleInfo.cx) && Number.isFinite(contour.circleInfo.cy)) {
      const r = contour.circleInfo.r || (contour.circleInfo.diameter ? contour.circleInfo.diameter * 0.5 : 0);
      if (r > 0) return { x: contour.circleInfo.cx, y: contour.circleInfo.cy, r };
    }
    const segs = contour.segments;
    if (segs.every((s) => s.type === 'arc' && Number.isFinite(s.cx) && Number.isFinite(s.cy))) {
      const cx = segs[0].cx;
      const cy = segs[0].cy;
      if (segs.every((s) => Math.hypot(s.cx - cx, s.cy - cy) < 0.5)) {
        const r = Math.hypot(segs[0].x1 - cx, segs[0].y1 - cy);
        if (r > 0.2) return { x: cx, y: cy, r };
      }
    }
    return null;
  }

  _getRulerSnap(world, hit, { ortho = false } = {}) {
    if (!this.project?.contours?.length) return null;
    const snapTol = 12 / this.zoom;

    // 1. Check circle/hole centers (hovering inside or near a circle shows & snaps to center)
    let bestCircle = null;
    for (const c of this.project.contours) {
      const cc = this._getCircleCenter(c);
      if (!cc) continue;
      const dCenter = Math.hypot(world.x - cc.x, world.y - cc.y);
      if (dCenter <= cc.r + snapTol) {
        if (!bestCircle || dCenter < bestCircle.dCenter) {
          bestCircle = { ...cc, dCenter, contourId: c.id };
        }
      }
    }

    if (bestCircle) {
      const rimDist = Math.abs(bestCircle.dCenter - bestCircle.r);
      const insideOrNearCenter = bestCircle.dCenter <= Math.max(snapTol, bestCircle.r * 0.85) ||
        (bestCircle.dCenter < bestCircle.r && rimDist > 4 / this.zoom);
      if (insideOrNearCenter) {
        return {
          x: bestCircle.x,
          y: bestCircle.y,
          kind: 'center',
          circleCenter: { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r }
        };
      }
    }

    // 2. Straight-line (ortho horizontal/vertical) snap when second point is being placed
    if (this.rulerPoints.length === 1) {
      const p0 = this.rulerPoints[0];
      const dx = world.x - p0.x;
      const dy = world.y - p0.y;
      const len = Math.hypot(dx, dy);
      const nearOrtho = len > 4 / this.zoom && Math.min(Math.abs(dx), Math.abs(dy)) / len < 0.045;
      if (ortho || nearOrtho) {
        const horiz = Math.abs(dx) >= Math.abs(dy);
        const targetPt = horiz ? { x: world.x, y: p0.y } : { x: p0.x, y: world.y };
        const orthoHit = hitTestContour(this.project, targetPt.x, targetPt.y, snapTol);
        if (orthoHit) {
          const seg = orthoHit.contour.segments[orthoHit.segIndex];
          if (seg && seg.type === 'line') {
            if (horiz && Math.abs(seg.y2 - seg.y1) > 1e-6) {
              const t = (p0.y - seg.y1) / (seg.y2 - seg.y1);
              if (t >= -0.01 && t <= 1.01) {
                const ct = Math.max(0, Math.min(1, t));
                return {
                  x: seg.x1 + ct * (seg.x2 - seg.x1),
                  y: p0.y,
                  kind: 'edge',
                  circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
                };
              }
            } else if (!horiz && Math.abs(seg.x2 - seg.x1) > 1e-6) {
              const t = (p0.x - seg.x1) / (seg.x2 - seg.x1);
              if (t >= -0.01 && t <= 1.01) {
                const ct = Math.max(0, Math.min(1, t));
                return {
                  x: p0.x,
                  y: seg.y1 + ct * (seg.y2 - seg.y1),
                  kind: 'edge',
                  circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
                };
              }
            }
          }
          return {
            x: horiz ? orthoHit.x : p0.x,
            y: horiz ? p0.y : orthoHit.y,
            kind: 'edge',
            circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
          };
        }
        return {
          x: targetPt.x,
          y: targetPt.y,
          kind: 'ortho',
          circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
        };
      }
    }

    // 3. Snap to nearest contour vertex or edge
    if (hit) {
      const seg = hit.contour.segments[hit.segIndex];
      if (seg) {
        const d1 = Math.hypot(world.x - seg.x1, world.y - seg.y1);
        const d2 = Math.hypot(world.x - seg.x2, world.y - seg.y2);
        const vTol = 9 / this.zoom;
        if (d1 <= vTol && d1 <= d2) {
          return {
            x: seg.x1,
            y: seg.y1,
            kind: 'vertex',
            circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
          };
        }
        if (d2 <= vTol) {
          return {
            x: seg.x2,
            y: seg.y2,
            kind: 'vertex',
            circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
          };
        }
      }
      return {
        x: hit.x,
        y: hit.y,
        kind: 'edge',
        circleCenter: bestCircle ? { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r } : null
      };
    }

    if (bestCircle) {
      return {
        x: world.x,
        y: world.y,
        kind: 'hover',
        circleCenter: { x: bestCircle.x, y: bestCircle.y, r: bestCircle.r }
      };
    }
    return null;
  }

  _drawRuler(ctx) {
    const p1 = this.worldToScreen(this.rulerPoints[0].x, this.rulerPoints[0].y);
    const w2 = this.rulerPoints.length >= 2
      ? this.rulerPoints[1]
      : (this.hoverSnap ? { x: this.hoverSnap.x, y: this.hoverSnap.y } : this.cursorWorld);
    const p2 = this.worldToScreen(w2.x, w2.y);

    ctx.save();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
    ctx.restore();

    for (const p of [p1, p2]) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#f59e0b';
      ctx.fill();
      ctx.strokeStyle = '#0b1120';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    const d = dist(this.rulerPoints[0].x, this.rulerPoints[0].y, w2.x, w2.y);
    const label = `${fmtNum(d)} mm`;
    const mx = (p1.x + p2.x) * 0.5;
    const my = (p1.y + p2.y) * 0.5 - 12;
    ctx.font = '700 11px "Segoe UI", system-ui, sans-serif';
    const tw = ctx.measureText(label).width + 10;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.92)';
    ctx.fillRect(mx - tw * 0.5, my - 8, tw, 17);
    ctx.fillStyle = '#fbbf24';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, mx, my);
  }

  _drawSimulation(ctx) {
    const tSec = this.sim.timeSec;
    const cutDonePath = new Path2D();
    const cutSegs = [];

    for (const ev of this.sim.timeline) {
      if (ev.kind !== 'cut') continue;
      if (tSec >= ev.t1) {
        cutSegs.push(ev.seg);
      } else if (tSec > ev.t0) {
        const u = (tSec - ev.t0) / Math.max(1e-6, ev.t1 - ev.t0);
        const pt = pointAtSegment(ev.seg, u);
        if (ev.seg.type === 'line') {
          cutSegs.push({ type: 'line', x1: ev.seg.x1, y1: ev.seg.y1, x2: pt.x, y2: pt.y });
        } else {
          cutSegs.push({
            type: 'arc',
            x1: ev.seg.x1,
            y1: ev.seg.y1,
            x2: pt.x,
            y2: pt.y,
            cx: ev.seg.cx,
            cy: ev.seg.cy,
            r: ev.seg.r,
            ccw: ev.seg.ccw,
            fullCircle: false
          });
        }
        break;
      } else {
        break;
      }
    }

    if (cutSegs.length > 0) {
      this._appendSegmentsToPath(cutDonePath, cutSegs);
      ctx.save();
      ctx.strokeStyle = 'rgba(249, 115, 22, 0.35)';
      ctx.lineWidth = 6;
      ctx.stroke(cutDonePath);
      ctx.strokeStyle = '#fb923c';
      ctx.lineWidth = 2.6;
      ctx.stroke(cutDonePath);
      ctx.restore();
    }

    const head = this._sampleSimulationAt(tSec);
    if (!head) return;

    const p = this.worldToScreen(head.x, head.y);
    ctx.save();
    if (head.kind === 'cut') {
      const grad = ctx.createRadialGradient(p.x, p.y, 1, p.x, p.y, 20);
      grad.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
      grad.addColorStop(0.28, 'rgba(34, 211, 238, 0.85)');
      grad.addColorStop(0.65, 'rgba(249, 115, 22, 0.35)');
      grad.addColorStop(1, 'rgba(249, 115, 22, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 20, 0, Math.PI * 2);
      ctx.fill();
    } else if (head.kind === 'pierce') {
      const pulse = 10 + Math.sin(head.u * Math.PI * 4) * 4;
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, pulse, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Torch nozzle crosshair
    ctx.strokeStyle = head.kind === 'rapid' ? '#94a3b8' : '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.moveTo(p.x - 13, p.y);
    ctx.lineTo(p.x - 5, p.y);
    ctx.moveTo(p.x + 5, p.y);
    ctx.lineTo(p.x + 13, p.y);
    ctx.moveTo(p.x, p.y - 13);
    ctx.lineTo(p.x, p.y - 5);
    ctx.moveTo(p.x, p.y + 5);
    ctx.lineTo(p.x, p.y + 13);
    ctx.stroke();
    ctx.restore();
  }
}
