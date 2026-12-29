/**
 * Tactical Canvas 2D renderer for the 10×10 naval grids.
 *
 * Renders:
 * - Subtle maritime sonar/chart backdrop and high-contrast grid geometry
 * - Top-down naval vessel silhouettes (Carrier 5, Battleship 4, Cruiser 3,
 *   Submarine 3, Destroyer 2) with pointed bows, flat/hydrodynamic sterns,
 *   superstructures, bridges, and turrets scaled to each vessel's length
 * - Distinct ship visual states: intact (metallic slate), damaged (hull +
 *   crimson impact marks), sunk (darkened hull + cross-hatch + dashed red outline),
 *   and revealed ghost silhouettes
 * - Interactive target crosshairs (row/column sighting lanes, corner reticle,
 *   and highlighted coordinate labels)
 * - Crisp, shape-differentiated Hit, Miss, and pulsing Pending shot markers
 */

import {
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  type ShipPlacement,
  type ShipType,
} from './types';

const DEFAULT_CELL = 36;
const gutterFor = (cell: number) => Math.round(cell * 0.66);

export interface BoardView {
  /** Ships to draw. Empty for a target grid before the reveal. */
  ships: ShipPlacement[];
  /** Confirmed sunk ships to render as destroyed hulls even before full reveal. */
  sunkShips?: ShipPlacement[];
  /** Shots on this board, keyed by coordinate. `null` = awaiting an answer. */
  shots: Map<string, boolean | null>;
  /** Cell under the pointer, highlighted if it is a legal target. */
  hover?: { row: number; col: number } | null;
  /** Whether hovering should suggest a shot can be fired. */
  interactive?: boolean;
  /** Ships drawn as a dashed outline only, for an opponent's revealed board. */
  ghostShips?: boolean;
  /** A ship being positioned during setup, drawn where the pointer is. */
  preview?: ShipPlacement | null;
  /** Whether `preview` sits in a legal spot (green) or not (red). */
  previewLegal?: boolean;
  /** Edge length of one cell, px. Default 36. */
  cell?: number;
  /** 0..1 animation phase for the "awaiting answer" pulse. Omit for static. */
  pulse?: number;
}

function palette() {
  const root = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) =>
    root.getPropertyValue(name).trim() || fallback;
  const isLight = document.documentElement.dataset.theme === 'light';

  const rgb = (name: string, fallback: string) => {
    let hex = v(name, fallback).replace('#', '');
    if (hex.length === 3) hex = [...hex].map((c) => c + c).join('');
    const int = parseInt(hex || '000000', 16);
    return [(int >> 16) & 255, (int >> 8) & 255, int & 255] as const;
  };
  const mix = (name: string, alpha: number, fallback: string) => {
    const [r, g, b] = rgb(name, fallback);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };

  return {
    isLight,
    water: v('--chart-water', isLight ? '#e8f0f7' : '#0b1624'),
    waterCenter: v('--chart-water-mid', isLight ? '#f2f7fc' : '#102136'),
    radarRing: isLight ? 'rgba(15, 76, 129, 0.07)' : 'rgba(56, 189, 248, 0.07)',
    frame: v('--chart-frame', isLight ? '#64748b' : '#2a435e'),
    gridLine: v('--chart-grid', isLight ? 'rgba(30, 58, 95, 0.16)' : 'rgba(148, 184, 218, 0.15)'),
    gridCenterCross: isLight ? 'rgba(15, 76, 129, 0.34)' : 'rgba(56, 189, 248, 0.28)',
    label: v('--text-dim', isLight ? '#475569' : '#8aa4c0'),
    labelActive: v('--accent', isLight ? '#0284c7' : '#38bdf8'),

    // Metallic naval hull fills
    shipTop: isLight ? '#64748b' : '#506782',
    shipBottom: isLight ? '#475569' : '#33465e',
    shipEdge: isLight ? '#1e293b' : '#9ab4cf',
    shipDetail: isLight ? 'rgba(15, 23, 42, 0.36)' : 'rgba(226, 238, 250, 0.28)',
    shipHighlight: isLight ? 'rgba(255, 255, 255, 0.32)' : 'rgba(226, 240, 255, 0.22)',
    shipTurret: isLight ? '#334155' : '#6c85a3',

    // Sunk vessel tones
    sunkFill: isLight ? 'rgba(153, 27, 27, 0.16)' : 'rgba(42, 16, 22, 0.85)',
    sunkHatch: isLight ? 'rgba(185, 28, 28, 0.3)' : 'rgba(239, 68, 68, 0.34)',
    sunkStroke: v('--danger', isLight ? '#dc2626' : '#f87171'),
    ghost: mix('--text-dim', 0.65, '#94a3b8'),

    // Shots
    hit: v('--danger', isLight ? '#dc2626' : '#ef4444'),
    hitCore: '#fff5f5',
    hitBg: mix('--danger', isLight ? 0.15 : 0.2, '#ef4444'),
    miss: isLight ? '#64748b' : '#7f9bb8',
    missBg: isLight ? 'rgba(100, 116, 139, 0.08)' : 'rgba(127, 155, 184, 0.08)',
    pending: v('--warn', isLight ? '#d97706' : '#f59e0b'),
    pendingBg: mix('--warn', isLight ? 0.16 : 0.18, '#f59e0b'),

    // Interactive crosshair
    hoverLane: mix('--accent', isLight ? 0.08 : 0.075, '#38bdf8'),
    hoverGuide: mix('--accent', isLight ? 0.24 : 0.2, '#38bdf8'),
    hoverHeaderBg: mix('--accent', isLight ? 0.16 : 0.18, '#38bdf8'),
    hoverFill: mix('--accent', isLight ? 0.15 : 0.16, '#38bdf8'),
    hover: v('--accent', isLight ? '#0284c7' : '#38bdf8'),
    hoverBlocked: isLight ? 'rgba(100, 116, 139, 0.45)' : 'rgba(148, 163, 184, 0.38)',

    // Setup placement preview
    legalFill: isLight ? 'rgba(5, 150, 105, 0.28)' : 'rgba(16, 185, 129, 0.28)',
    legalStroke: v('--ok', isLight ? '#059669' : '#34d399'),
    illegalFill: isLight ? 'rgba(220, 38, 38, 0.28)' : 'rgba(239, 68, 68, 0.3)',
    illegalStroke: v('--danger', isLight ? '#dc2626' : '#f87171'),
  };
}

export function boardPixelSize(cell = DEFAULT_CELL): number {
  return gutterFor(cell) + GRID_SIZE * cell + 2;
}

/** Convert a canvas click to a grid cell, or null if it hit the labels. */
export function cellAt(
  canvas: HTMLCanvasElement,
  event: MouseEvent,
): { row: number; col: number } | null {
  const cell = Number(canvas.dataset.cell) || DEFAULT_CELL;
  const gutter = gutterFor(cell);
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const scaleX = canvas.width / rect.width;
  const x = (event.clientX - rect.left) * scaleX;
  const y = (event.clientY - rect.top) * scaleX;

  const dpr = canvas.width / boardPixelSize(cell);
  const col = Math.floor((x / dpr - gutter) / cell);
  const row = Math.floor((y / dpr - gutter) / cell);

  if (row < 0 || col < 0 || row >= GRID_SIZE || col >= GRID_SIZE) return null;
  return { row, col };
}

/**
 * Trace the hull path for a vessel in local space centered at (0, 0),
 * pointing along +X (bow on the right, stern on the left).
 */
function traceShipHull(
  ctx: CanvasRenderingContext2D,
  shipType: ShipType,
  len: number,
  beam: number,
): void {
  const halfL = len / 2;
  const halfB = beam / 2;
  ctx.beginPath();

  if (shipType === 'submarine') {
    // Hydrodynamic teardrop / cigar hull
    const bowR = halfB * 1.15;
    const sternR = halfB * 0.85;
    ctx.moveTo(-halfL + sternR, -halfB * 0.72);
    ctx.quadraticCurveTo(0, -halfB * 1.08, halfL - bowR, -halfB * 0.92);
    ctx.quadraticCurveTo(halfL + 1, 0, halfL - bowR, halfB * 0.92);
    ctx.quadraticCurveTo(0, halfB * 1.08, -halfL + sternR, halfB * 0.72);
    ctx.quadraticCurveTo(-halfL - 0.5, 0, -halfL + sternR, -halfB * 0.72);
    ctx.closePath();
    return;
  }

  if (shipType === 'carrier') {
    // Broad flat flight deck with angled bow taper and flat transom stern
    const bowStart = halfL - Math.min(beam * 0.95, len * 0.22);
    ctx.moveTo(-halfL, -halfB * 0.88);
    ctx.lineTo(bowStart, -halfB);
    ctx.lineTo(halfL, -halfB * 0.42);
    ctx.lineTo(halfL, halfB * 0.42);
    ctx.lineTo(bowStart, halfB);
    ctx.lineTo(-halfL, halfB * 0.88);
    ctx.closePath();
    return;
  }

  // Pointed naval surface combatant (Battleship, Cruiser, Destroyer)
  const bowShoulder =
    shipType === 'battleship'
      ? halfL - Math.min(beam * 1.35, len * 0.26)
      : shipType === 'cruiser'
        ? halfL - Math.min(beam * 1.3, len * 0.3)
        : halfL - Math.min(beam * 1.25, len * 0.36);

  const sternTaper = shipType === 'battleship' ? 0.86 : 0.78;
  const sternCorner = halfL - Math.min(beam * 0.4, len * 0.12);

  ctx.moveTo(-halfL, -halfB * sternTaper);
  ctx.lineTo(-sternCorner, -halfB);
  ctx.lineTo(bowShoulder, -halfB);
  ctx.quadraticCurveTo(halfL - beam * 0.35, -halfB * 0.62, halfL, 0);
  ctx.quadraticCurveTo(halfL - beam * 0.35, halfB * 0.62, bowShoulder, halfB);
  ctx.lineTo(-sternCorner, halfB);
  ctx.lineTo(-halfL, halfB * sternTaper);
  ctx.closePath();
}

/**
 * Draw superstructure, bridge, flight-deck markings, and gun turrets in the
 * vessel's local coordinate space.
 */
function drawShipSuperstructure(
  ctx: CanvasRenderingContext2D,
  shipType: ShipType,
  len: number,
  beam: number,
  C: ReturnType<typeof palette>,
  sunk: boolean,
): void {
  const halfL = len / 2;
  const halfB = beam / 2;
  const detailColor = sunk ? C.sunkHatch : C.shipDetail;
  const turretColor = sunk ? C.sunkStroke : C.shipTurret;
  const hiColor = sunk ? 'rgba(239, 68, 68, 0.22)' : C.shipHighlight;

  const drawTurret = (cx: number, r: number, barrels: number, dir: 1 | -1) => {
    ctx.fillStyle = turretColor;
    ctx.strokeStyle = C.shipEdge;
    ctx.lineWidth = Math.max(0.8, beam * 0.04);
    ctx.beginPath();
    ctx.arc(cx, 0, r, 0, Math.PI * 2);
    ctx.fill();
    if (!sunk) ctx.stroke();

    // Gun barrel(s)
    ctx.strokeStyle = sunk ? C.sunkStroke : C.shipEdge;
    ctx.lineWidth = Math.max(1, r * 0.34);
    ctx.lineCap = 'round';
    const bLen = r * 1.85 * dir;
    if (barrels === 2) {
      const off = r * 0.38;
      ctx.beginPath();
      ctx.moveTo(cx, -off);
      ctx.lineTo(cx + bLen, -off);
      ctx.moveTo(cx, off);
      ctx.lineTo(cx + bLen, off);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx + bLen, 0);
      ctx.stroke();
    }
    ctx.lineCap = 'butt';
  };

  if (shipType === 'carrier') {
    // Runway centerline dashes
    ctx.save();
    ctx.strokeStyle = hiColor;
    ctx.lineWidth = Math.max(1, beam * 0.06);
    ctx.setLineDash([beam * 0.26, beam * 0.22]);
    ctx.beginPath();
    ctx.moveTo(-halfL + beam * 0.35, -halfB * 0.08);
    ctx.lineTo(halfL - beam * 0.45, -halfB * 0.08);
    ctx.stroke();
    ctx.setLineDash([]);

    // Angled recovery strip subtle line
    ctx.strokeStyle = detailColor;
    ctx.lineWidth = Math.max(1, beam * 0.06);
    ctx.beginPath();
    ctx.moveTo(-halfL + beam * 0.2, halfB * 0.52);
    ctx.lineTo(halfL * 0.28, -halfB * 0.62);
    ctx.stroke();

    // Starboard bridge island
    const islandW = len * 0.19;
    const islandH = beam * 0.24;
    ctx.fillStyle = turretColor;
    ctx.fillRect(-len * 0.02, halfB * 0.38, islandW, islandH);
    ctx.strokeStyle = sunk ? C.sunkStroke : C.shipEdge;
    ctx.lineWidth = 0.9;
    ctx.strokeRect(-len * 0.02, halfB * 0.38, islandW, islandH);
    ctx.restore();
    return;
  }

  if (shipType === 'battleship') {
    // Central armored citadel & bridge
    const bridgeW = len * 0.28;
    const bridgeH = beam * 0.5;
    ctx.fillStyle = detailColor;
    ctx.fillRect(-bridgeW * 0.52, -bridgeH / 2, bridgeW, bridgeH);
    ctx.strokeStyle = hiColor;
    ctx.lineWidth = 0.9;
    ctx.strokeRect(-bridgeW * 0.52, -bridgeH / 2, bridgeW, bridgeH);

    // Fore & aft main twin turrets
    const r = beam * 0.21;
    drawTurret(halfL * 0.44, r, 2, 1);
    drawTurret(-halfL * 0.54, r, 2, -1);
    return;
  }

  if (shipType === 'cruiser') {
    // Midship bridge & aft deck ring
    const bridgeW = len * 0.26;
    const bridgeH = beam * 0.48;
    ctx.fillStyle = detailColor;
    ctx.fillRect(-bridgeW * 0.42, -bridgeH / 2, bridgeW, bridgeH);
    ctx.strokeStyle = hiColor;
    ctx.lineWidth = 0.85;
    ctx.strokeRect(-bridgeW * 0.42, -bridgeH / 2, bridgeW, bridgeH);

    // Fore turret
    drawTurret(halfL * 0.42, beam * 0.19, 2, 1);

    // Aft helipad circle
    ctx.strokeStyle = hiColor;
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    ctx.arc(-halfL * 0.62, 0, beam * 0.2, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }

  if (shipType === 'submarine') {
    // Bow diving planes
    ctx.fillStyle = detailColor;
    ctx.fillRect(halfL * 0.32, -halfB * 1.06, len * 0.08, beam * 1.06);

    // Conning tower (sail)
    const sailW = len * 0.21;
    const sailH = beam * 0.34;
    ctx.fillStyle = turretColor;
    ctx.beginPath();
    ctx.roundRect?.(-sailW * 0.25, -sailH / 2, sailW, sailH, sailH / 2);
    if (!ctx.roundRect) {
      ctx.rect(-sailW * 0.25, -sailH / 2, sailW, sailH);
    }
    ctx.fill();
    ctx.strokeStyle = sunk ? C.sunkStroke : C.shipEdge;
    ctx.lineWidth = 0.9;
    ctx.stroke();

    // Spine highlight
    ctx.strokeStyle = hiColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(-halfL * 0.62, 0);
    ctx.lineTo(-sailW * 0.35, 0);
    ctx.stroke();
    return;
  }

  // Destroyer (2 cells)
  const bridgeW = len * 0.28;
  const bridgeH = beam * 0.46;
  ctx.fillStyle = detailColor;
  ctx.fillRect(-bridgeW * 0.62, -bridgeH / 2, bridgeW, bridgeH);
  ctx.strokeStyle = hiColor;
  ctx.lineWidth = 0.85;
  ctx.strokeRect(-bridgeW * 0.62, -bridgeH / 2, bridgeW, bridgeH);
  drawTurret(halfL * 0.34, beam * 0.19, 1, 1);
}

/**
 * Draw one complete naval vessel silhouette onto the grid.
 */
function drawVessel(
  ctx: CanvasRenderingContext2D,
  ship: ShipPlacement,
  cell: number,
  gutter: number,
  C: ReturnType<typeof palette>,
  opts: {
    sunk: boolean;
    ghost: boolean;
    preview?: 'legal' | 'illegal';
  },
): void {
  const cells = shipCells(ship);
  if (!cells || cells.length === 0) return;

  const first = cells[0];
  const last = cells[cells.length - 1];
  const x0 = gutter + first.col * cell;
  const y0 = gutter + first.row * cell;
  const x1 = gutter + last.col * cell;
  const y1 = gutter + last.row * cell;

  const cx = (x0 + x1 + cell) / 2;
  const cy = (y0 + y1 + cell) / 2;

  const padLong = Math.max(2, cell * 0.1);
  const padCross = Math.max(3, cell * 0.16);
  const len = cells.length * cell - padLong * 2;
  const beam = cell - padCross * 2;

  ctx.save();
  ctx.translate(cx, cy);
  if (!ship.horizontal) ctx.rotate(Math.PI / 2);

  traceShipHull(ctx, ship.shipType, len, beam);

  if (opts.preview) {
    ctx.fillStyle = opts.preview === 'legal' ? C.legalFill : C.illegalFill;
    ctx.fill();
    ctx.strokeStyle = opts.preview === 'legal' ? C.legalStroke : C.illegalStroke;
    ctx.lineWidth = 1.75;
    ctx.setLineDash([5, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  if (opts.ghost && !opts.sunk) {
    ctx.fillStyle = C.isLight ? 'rgba(71, 85, 105, 0.08)' : 'rgba(148, 163, 184, 0.09)';
    ctx.fill();
    ctx.setLineDash([5, 3.5]);
    ctx.strokeStyle = C.ghost;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  // Hull fill
  if (opts.sunk) {
    ctx.fillStyle = C.sunkFill;
    ctx.fill();
  } else {
    const grad = ctx.createLinearGradient(0, -beam / 2, 0, beam / 2);
    grad.addColorStop(0, C.shipTop);
    grad.addColorStop(0.5, C.shipTop);
    grad.addColorStop(1, C.shipBottom);
    ctx.fillStyle = grad;
    ctx.fill();
  }

  // Clipped interior details (cross-hatch when sunk, deck superstructure otherwise)
  ctx.save();
  ctx.clip();

  if (opts.sunk) {
    // Diagonal cross-hatch across the sunk hull
    ctx.strokeStyle = C.sunkHatch;
    ctx.lineWidth = 1.25;
    const step = Math.max(6, cell * 0.24);
    for (let d = -len; d <= len + beam; d += step) {
      ctx.beginPath();
      ctx.moveTo(d - beam, -beam);
      ctx.lineTo(d + beam, beam);
      ctx.stroke();
    }
  } else {
    // Subtle top deck bevel highlight
    ctx.strokeStyle = C.shipHighlight;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(-len * 0.44, -beam * 0.34);
    ctx.lineTo(len * 0.32, -beam * 0.34);
    ctx.stroke();
  }

  drawShipSuperstructure(ctx, ship.shipType, len, beam, C, opts.sunk);
  ctx.restore();

  // Outer hull outline
  traceShipHull(ctx, ship.shipType, len, beam);
  if (opts.sunk) {
    ctx.setLineDash([5, 3]);
    ctx.strokeStyle = C.sunkStroke;
    ctx.lineWidth = 1.75;
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    ctx.strokeStyle = C.shipEdge;
    ctx.lineWidth = 1.35;
    ctx.stroke();
  }

  ctx.restore();
}

export function drawBoard(canvas: HTMLCanvasElement, view: BoardView): void {
  const cell = view.cell ?? DEFAULT_CELL;
  const gutter = gutterFor(cell);
  const size = boardPixelSize(cell);
  const grid = GRID_SIZE * cell;
  const dpr = window.devicePixelRatio || 1;
  canvas.dataset.cell = String(cell);

  const targetPx = Math.round(size * dpr);
  if (canvas.width !== targetPx || canvas.height !== targetPx) {
    canvas.width = targetPx;
    canvas.height = targetPx;
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const C = palette();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, size, size);

  const cellAtPx = (col: number, row: number) => ({
    x: gutter + col * cell,
    y: gutter + row * cell,
  });

  // --- 1. Water surface with subtle tactical sonar depth -----------------
  const waterGrad = ctx.createRadialGradient(
    gutter + grid * 0.5,
    gutter + grid * 0.45,
    cell * 0.6,
    gutter + grid * 0.5,
    gutter + grid * 0.5,
    grid * 0.78,
  );
  waterGrad.addColorStop(0, C.waterCenter);
  waterGrad.addColorStop(1, C.water);
  ctx.fillStyle = waterGrad;
  ctx.fillRect(gutter, gutter, grid, grid);

  // Subtle sonar range arcs clipped inside the chart area
  ctx.save();
  ctx.beginPath();
  ctx.rect(gutter, gutter, grid, grid);
  ctx.clip();
  ctx.strokeStyle = C.radarRing;
  ctx.lineWidth = 1;
  const rcx = gutter + grid * 0.5;
  const rcy = gutter + grid * 0.5;
  for (const frac of [0.22, 0.42, 0.62]) {
    ctx.beginPath();
    ctx.arc(rcx, rcy, grid * frac, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();

  // --- 2. Interactive hover sighting lanes (under grid lines) ------------
  const activeHover = view.interactive && view.hover ? view.hover : null;
  if (activeHover) {
    ctx.fillStyle = C.hoverLane;
    // Row sighting band
    ctx.fillRect(gutter, gutter + activeHover.row * cell, grid, cell);
    // Column sighting band
    ctx.fillRect(gutter + activeHover.col * cell, gutter, cell, grid);

    // Subtle dashed center crosshair sight lines along hovered row & column
    const hcx = gutter + activeHover.col * cell + cell / 2;
    const hcy = gutter + activeHover.row * cell + cell / 2;
    ctx.save();
    ctx.strokeStyle = C.hoverGuide;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(gutter, hcy);
    ctx.lineTo(gutter + grid, hcy);
    ctx.moveTo(hcx, gutter);
    ctx.lineTo(hcx, gutter + grid);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  // --- 3. Interior grid lines & quadrant crosshair -----------------------
  ctx.strokeStyle = C.gridLine;
  ctx.lineWidth = 1;
  for (let i = 1; i < GRID_SIZE; i++) {
    const p = gutter + i * cell + 0.5;
    ctx.beginPath();
    ctx.moveTo(p, gutter);
    ctx.lineTo(p, gutter + grid);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(gutter, p);
    ctx.lineTo(gutter + grid, p);
    ctx.stroke();
  }

  // Subtle quadrant center tick at 5x5 intersection
  const mid = gutter + 5 * cell + 0.5;
  ctx.strokeStyle = C.gridCenterCross;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  ctx.moveTo(mid - 6, mid);
  ctx.lineTo(mid + 6, mid);
  ctx.moveTo(mid, mid - 6);
  ctx.lineTo(mid, mid + 6);
  ctx.stroke();

  // --- 4. Ships (top-down tactical naval silhouettes) --------------------
  const shotOf = (r: number, c: number) => view.shots.get(formatCoordinate(r, c));
  const drawnShipTypes = new Set<ShipType>();
  for (const ship of view.ships) {
    const cells = shipCells(ship);
    if (!cells) continue;
    drawnShipTypes.add(ship.shipType);
    const sunk = cells.every(({ row, col }) => shotOf(row, col) === true);
    drawVessel(ctx, ship, cell, gutter, C, {
      sunk,
      ghost: !!view.ghostShips,
    });
  }
  // Draw confirmed sunk enemy ships on Target Grid even before full reveal
  if (view.sunkShips && view.sunkShips.length > 0) {
    for (const ship of view.sunkShips) {
      if (drawnShipTypes.has(ship.shipType)) continue;
      drawVessel(ctx, ship, cell, gutter, C, {
        sunk: true,
        ghost: false,
      });
    }
  }

  // --- 5. Setup placement preview ----------------------------------------
  if (view.preview) {
    const cells = shipCells(view.preview);
    if (cells) {
      drawVessel(ctx, view.preview, cell, gutter, C, {
        sunk: false,
        ghost: false,
        preview: view.previewLegal ? 'legal' : 'illegal',
      });
    } else if (view.hover) {
      const { x, y } = cellAtPx(view.hover.col, view.hover.row);
      ctx.fillStyle = C.illegalFill;
      ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
      ctx.strokeStyle = C.illegalStroke;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x + 1.5, y + 1.5, cell - 3, cell - 3);
    }
  }

  // --- 6. Shot markers (Hit / Miss / Pending) ----------------------------
  const pulse = view.pulse;
  for (let row = 0; row < GRID_SIZE; row++) {
    for (let col = 0; col < GRID_SIZE; col++) {
      const key = formatCoordinate(row, col);
      if (!view.shots.has(key)) continue;
      const hit = view.shots.get(key);
      const { x, y } = cellAtPx(col, row);
      const cx = x + cell / 2;
      const cy = y + cell / 2;

      if (hit === true) {
        // Crimson impact wash
        ctx.fillStyle = C.hitBg;
        ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);

        // Outer impact ring
        const r = cell * 0.27;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fillStyle = C.hit;
        ctx.fill();
        ctx.strokeStyle = C.isLight ? 'rgba(255,255,255,0.85)' : 'rgba(15,23,42,0.75)';
        ctx.lineWidth = 1.4;
        ctx.stroke();

        // Crisp tactical X-reticle ticks inside hit marker for shape distinction
        const tick = r * 0.56;
        ctx.strokeStyle = C.hitCore;
        ctx.lineWidth = Math.max(1.5, cell * 0.055);
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(cx - tick, cy - tick);
        ctx.lineTo(cx + tick, cy + tick);
        ctx.moveTo(cx + tick, cy - tick);
        ctx.lineTo(cx - tick, cy + tick);
        ctx.stroke();
        ctx.lineCap = 'butt';
      } else if (hit === false) {
        // Subtle splash water dimple
        ctx.fillStyle = C.missBg;
        ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);

        // Distinct hollow sonar splash ring + center pip
        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.21, 0, Math.PI * 2);
        ctx.strokeStyle = C.miss;
        ctx.lineWidth = Math.max(1.5, cell * 0.055);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(1.8, cell * 0.055), 0, Math.PI * 2);
        ctx.fillStyle = C.miss;
        ctx.fill();
      } else {
        // Awaiting answer: amber lock reticle with expanding radar pulse
        ctx.fillStyle = C.pendingBg;
        ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);

        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.14, 0, Math.PI * 2);
        ctx.fillStyle = C.pending;
        ctx.fill();

        ctx.strokeStyle = C.pending;
        ctx.lineWidth = 1.75;
        if (pulse === undefined) {
          ctx.beginPath();
          ctx.arc(cx, cy, cell * 0.3, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          const t = pulse % 1;
          ctx.globalAlpha = 1 - t;
          ctx.beginPath();
          ctx.arc(cx, cy, cell * (0.16 + 0.26 * t), 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    }
  }

  // --- 7. Interactive hover reticle (above markers) ----------------------
  if (activeHover) {
    const key = formatCoordinate(activeHover.row, activeHover.col);
    const alreadyShot = view.shots.has(key);
    const { x, y } = cellAtPx(activeHover.col, activeHover.row);

    if (!alreadyShot) {
      ctx.fillStyle = C.hoverFill;
      ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);

      // Tactical corner reticle brackets
      const br = Math.max(6, cell * 0.24);
      const ins = 2.5;
      ctx.strokeStyle = C.hover;
      ctx.lineWidth = 2;
      ctx.beginPath();
      // Top-left
      ctx.moveTo(x + ins, y + ins + br);
      ctx.lineTo(x + ins, y + ins);
      ctx.lineTo(x + ins + br, y + ins);
      // Top-right
      ctx.moveTo(x + cell - ins - br, y + ins);
      ctx.lineTo(x + cell - ins, y + ins);
      ctx.lineTo(x + cell - ins, y + ins + br);
      // Bottom-right
      ctx.moveTo(x + cell - ins, y + cell - ins - br);
      ctx.lineTo(x + cell - ins, y + cell - ins);
      ctx.lineTo(x + cell - ins - br, y + cell - ins);
      // Bottom-left
      ctx.moveTo(x + ins + br, y + cell - ins);
      ctx.lineTo(x + ins, y + cell - ins);
      ctx.lineTo(x + ins, y + cell - ins - br);
      ctx.stroke();

      // Subtle inner circular sight & center pip
      ctx.strokeStyle = C.hoverGuide;
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.arc(x + cell / 2, y + cell / 2, cell * 0.21, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = C.hover;
      ctx.beginPath();
      ctx.arc(x + cell / 2, y + cell / 2, 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = C.hoverBlocked;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(x + 2, y + 2, cell - 4, cell - 4);
      ctx.setLineDash([]);
    }
  }

  // --- 8. Solid outer chart frame ----------------------------------------
  ctx.strokeStyle = C.frame;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(gutter + 0.75, gutter + 0.75, grid - 1.5, grid - 1.5);

  // --- 9. Coordinate labels (highlighted header plates on active axis) ---
  const fontSize = Math.max(10, Math.round(cell * 0.33));
  ctx.textBaseline = 'middle';

  for (let i = 0; i < GRID_SIZE; i++) {
    const rowActive = activeHover?.row === i;
    const colActive = activeHover?.col === i;

    const rowCy = gutter + i * cell + cell / 2;
    const colCx = gutter + i * cell + cell / 2;

    if (rowActive) {
      const bw = Math.max(16, gutter - 4);
      const bh = Math.round(cell * 0.58);
      ctx.fillStyle = C.hoverHeaderBg;
      ctx.beginPath();
      ctx.roundRect?.(2, rowCy - bh / 2, bw, bh, 4);
      if (!ctx.roundRect) ctx.rect(2, rowCy - bh / 2, bw, bh);
      ctx.fill();
    }

    if (colActive) {
      const bw = Math.round(cell * 0.56);
      const bh = Math.max(15, gutter - 5);
      ctx.fillStyle = C.hoverHeaderBg;
      ctx.beginPath();
      ctx.roundRect?.(colCx - bw / 2, 2, bw, bh, 4);
      if (!ctx.roundRect) ctx.rect(colCx - bw / 2, 2, bw, bh);
      ctx.fill();
    }

    // Row letter (A–J)
    ctx.font = `${rowActive ? 700 : 600} ${fontSize}px "JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillStyle = rowActive ? C.labelActive : C.label;
    ctx.textAlign = 'center';
    ctx.fillText(
      String.fromCharCode(65 + i),
      gutter / 2,
      rowCy + 0.5,
    );

    // Column digit (0–9)
    ctx.font = `${colActive ? 700 : 600} ${fontSize}px "JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillStyle = colActive ? C.labelActive : C.label;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      String(i),
      colCx,
      gutter / 2 + 0.5,
    );
  }
}
