/**
 * Canvas rendering for the 10x10 grids.
 *
 * One renderer draws every board; only what it is told to show differs. The
 * target grid gets no ships until the opponent reveals — not a courtesy, a
 * fact: until then the client genuinely does not hold them.
 *
 * Per-board cell size is passed in `BoardView.cell` (default 34). `cellAt`
 * reads it back from `canvas.dataset.cell`, which `drawBoard` stamps, so the
 * larger active target grid and the smaller "your fleet" grid share this code
 * without callers threading geometry around.
 */

import {
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  type ShipPlacement,
} from './types';

const DEFAULT_CELL = 34;
const gutterFor = (cell: number) => Math.round(cell * 0.62);

export interface BoardView {
  /** Ships to draw. Empty for a target grid before the reveal. */
  ships: ShipPlacement[];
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
  /** Edge length of one cell, px. Default 34. */
  cell?: number;
  /** 0..1 animation phase for the "awaiting answer" pulse. Omit for static. */
  pulse?: number;
}

/**
 * Board colours from CSS custom properties so every grid follows the active
 * theme (design brief §1.1). Resolved once per draw.
 */
function palette() {
  const root = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) =>
    root.getPropertyValue(name).trim() || fallback;
  const rgb = (name: string, fallback: string) => {
    let hex = v(name, fallback).replace('#', '');
    if (hex.length === 3) hex = [...hex].map((c) => c + c).join('');
    const int = parseInt(hex || '000000', 16);
    return [(int >> 16) & 255, (int >> 8) & 255, int & 255] as const;
  };
  // Canvas 2D fillStyle predates color-mix(), so build rgba() ourselves.
  const mix = (name: string, alpha: number, fallback: string) => {
    const [r, g, b] = rgb(name, fallback);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };
  return {
    water: v('--panel-2', '#1f1e30'),
    frame: v('--border-strong', '#3a3856'),
    // Interior grid lines: a translucent light stroke reads clearly on the
    // dark water and stays quiet in light mode.
    gridLine: mix('--text-dim', 0.4, '#a3a2bd'),
    label: v('--text-dim', '#a3a2bd'),
    ship: mix('--text-dim', 0.16, '#a3a2bd'),
    shipEdge: v('--text-dim', '#8fa4bd'),
    ghost: mix('--text-dim', 0.55, '#a3a2bd'),
    hit: v('--danger', '#ff5c5c'),
    hitBg: mix('--danger', 0.22, '#ff5c5c'),
    miss: v('--text-dim', '#a3a2bd'),
    pending: v('--warn', '#ffb800'),
    pendingBg: mix('--warn', 0.2, '#ffb800'),
    hoverFill: mix('--accent', 0.3, '#4fd1c5'),
    hover: v('--accent', '#4fd1c5'),
    sunk: v('--danger', '#ff5c5c'),
    sunkBg: mix('--danger', 0.28, '#ff5c5c'),
  };
}

export function boardPixelSize(cell = DEFAULT_CELL): number {
  return gutterFor(cell) + GRID_SIZE * cell + 1;
}

/** Convert a canvas click to a grid cell, or null if it hit the labels. */
export function cellAt(
  canvas: HTMLCanvasElement,
  event: MouseEvent,
): { row: number; col: number } | null {
  const cell = Number(canvas.dataset.cell) || DEFAULT_CELL;
  const gutter = gutterFor(cell);
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const x = (event.clientX - rect.left) * scaleX;
  const y = (event.clientY - rect.top) * scaleX;

  const dpr = canvas.width / boardPixelSize(cell);
  const col = Math.floor((x / dpr - gutter) / cell);
  const row = Math.floor((y / dpr - gutter) / cell);

  if (row < 0 || col < 0 || row >= GRID_SIZE || col >= GRID_SIZE) return null;
  return { row, col };
}

/** Rounded-rect path (older canvas engines lack ctx.roundRect). */
function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

export function drawBoard(canvas: HTMLCanvasElement, view: BoardView): void {
  const cell = view.cell ?? DEFAULT_CELL;
  const gutter = gutterFor(cell);
  const size = boardPixelSize(cell);
  const grid = GRID_SIZE * cell;
  const dpr = window.devicePixelRatio || 1;
  canvas.dataset.cell = String(cell);

  if (canvas.width !== size * dpr) {
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const C = palette();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, size, size);

  // Water
  ctx.fillStyle = C.water;
  ctx.fillRect(gutter, gutter, grid, grid);

  const cellAtPx = (col: number, row: number) => ({
    x: gutter + col * cell,
    y: gutter + row * cell,
  });

  // --- ships: one capsule per vessel, not per cell -----------------------
  const shotOf = (r: number, c: number) => view.shots.get(formatCoordinate(r, c));
  for (const ship of view.ships) {
    const cells = shipCells(ship);
    if (!cells) continue;
    const first = cells[0];
    const last = cells[cells.length - 1];
    const { x: x0, y: y0 } = cellAtPx(first.col, first.row);
    const { x: x1, y: y1 } = cellAtPx(last.col, last.row);
    const pad = Math.max(2, cell * 0.12);
    const rx = Math.min(x0, x1) + pad;
    const ry = Math.min(y0, y1) + pad;
    const rw = Math.abs(x1 - x0) + cell - pad * 2;
    const rh = Math.abs(y1 - y0) + cell - pad * 2;
    const radius = Math.min(rw, rh) * 0.42;
    const sunk = cells.every(({ row, col }) => shotOf(row, col) === true);

    roundRect(ctx, rx, ry, rw, rh, radius);
    if (view.ghostShips && !sunk) {
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = C.ghost;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.setLineDash([]);
      continue;
    }
    ctx.fillStyle = sunk ? C.sunkBg : C.ship;
    ctx.fill();
    ctx.strokeStyle = sunk ? C.sunk : C.shipEdge;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // internal divisions: one line per cell boundary, clipped to the hull,
    // so a 2-tile and a 4-tile ship read differently at a glance.
    const horiz = ship.horizontal;
    ctx.save();
    roundRect(ctx, rx, ry, rw, rh, radius);
    ctx.clip();
    ctx.strokeStyle = sunk ? C.sunk : C.shipEdge;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    for (let k = 1; k < cells.length; k++) {
      ctx.beginPath();
      if (horiz) {
        const gx = Math.min(x0, x1) + k * cell;
        ctx.moveTo(gx, ry);
        ctx.lineTo(gx, ry + rh);
      } else {
        const gy = Math.min(y0, y1) + k * cell;
        ctx.moveTo(rx, gy);
        ctx.lineTo(rx + rw, gy);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    if (sunk) {
      ctx.strokeStyle = C.sunk;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(rx + pad, ry + pad);
      ctx.lineTo(rx + rw - pad, ry + rh - pad);
      ctx.moveTo(rx + rw - pad, ry + pad);
      ctx.lineTo(rx + pad, ry + rh - pad);
      ctx.stroke();
    }
  }

  // --- hover: obvious "you can fire here" -------------------------------
  if (view.interactive && view.hover) {
    const { x, y } = cellAtPx(view.hover.col, view.hover.row);
    ctx.fillStyle = C.hoverFill;
    ctx.fillRect(x, y, cell, cell);
    ctx.strokeStyle = C.hover;
    ctx.lineWidth = 2;
    ctx.strokeRect(x + 1, y + 1, cell - 2, cell - 2);
  }

  // --- placement preview (setup) --------------------------------------
  if (view.preview) {
    const cells = shipCells(view.preview) ?? [];
    ctx.fillStyle = view.previewLegal
      ? 'rgba(76, 175, 125, 0.45)'
      : 'rgba(217, 65, 65, 0.45)';
    if (cells.length === 0 && view.hover) {
      const { x, y } = cellAtPx(view.hover.col, view.hover.row);
      ctx.fillRect(x, y, cell, cell);
    }
    for (const { row, col } of cells) {
      const { x, y } = cellAtPx(col, row);
      ctx.fillRect(x, y, cell, cell);
    }
  }

  // --- grid: light interior lines, solid outer frame ------------------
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
  ctx.strokeStyle = C.frame;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(gutter + 0.75, gutter + 0.75, grid - 1.5, grid - 1.5);

  // --- labels: sit just outside the frame, not floating in the gutter --
  ctx.fillStyle = C.label;
  ctx.font = `${Math.round(cell * 0.34)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const off = Math.max(4, cell * 0.14);
  ctx.textBaseline = 'middle';
  for (let i = 0; i < GRID_SIZE; i++) {
    // row letters: right-aligned against the left frame edge
    ctx.textAlign = 'right';
    ctx.fillText(String.fromCharCode(65 + i), gutter - off, gutter + i * cell + cell / 2);
    // column digits: baseline just above the top frame line
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(String(i), gutter + i * cell + cell / 2, gutter - off + 2);
    ctx.textBaseline = 'middle';
  }

  // --- shot markers ------------------------------------------------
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
        ctx.fillStyle = C.hitBg;
        ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.24, 0, Math.PI * 2);
        ctx.fillStyle = C.hit;
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.7)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else if (hit === false) {
        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.2, 0, Math.PI * 2);
        ctx.strokeStyle = C.miss;
        ctx.lineWidth = 2;
        ctx.stroke();
      } else {
        // awaiting the defender's answer: amber dot + a ring that pulses
        // outward when animated, or a static double ring otherwise.
        ctx.fillStyle = C.pendingBg;
        ctx.fillRect(x + 1, y + 1, cell - 2, cell - 2);
        ctx.beginPath();
        ctx.arc(cx, cy, cell * 0.15, 0, Math.PI * 2);
        ctx.fillStyle = C.pending;
        ctx.fill();
        ctx.strokeStyle = C.pending;
        ctx.lineWidth = 2;
        if (pulse === undefined) {
          ctx.beginPath();
          ctx.arc(cx, cy, cell * 0.3, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          const t = pulse % 1;
          ctx.globalAlpha = 1 - t;
          ctx.beginPath();
          ctx.arc(cx, cy, cell * (0.18 + 0.22 * t), 0, Math.PI * 2);
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    }
  }
}
