/**
 * Pure domain helpers for fleet vessel status, enemy fleet tracking, ship
 * display metadata, and consolidated turn-indexed tactical combat log entries.
 *
 * Kept DOM-free so rules and formatting can be unit-tested directly.
 */

import {
  FLEET,
  formatCoordinate,
  shipCells,
  type ShipPlacement,
  type ShipType,
} from './types';

export type ShipCondition = 'intact' | 'damaged' | 'sunk';

export interface ShipStatusItem {
  shipType: ShipType;
  label: string;
  size: number;
  hits: number;
  condition: ShipCondition;
  /** Per-segment hit state along the ship from bow to stern (true = hit). */
  segments: boolean[];
}

export interface FleetStatusSummary {
  ships: ShipStatusItem[];
  afloatCount: number;
  damagedCount: number;
  sunkCount: number;
  totalCount: number;
  totalHits: number;
  totalCells: number;
}

export interface EnemyFleetTrackerItem {
  shipType: ShipType;
  label: string;
  size: number;
  hits: number;
  sunk: boolean;
}

export const SHIP_LABELS: Record<ShipType, string> = {
  carrier: 'Carrier',
  battleship: 'Battleship',
  cruiser: 'Cruiser',
  submarine: 'Submarine',
  destroyer: 'Destroyer',
};

/**
 * Derive per-ship intact / damaged / sunk status in canonical fleet order
 * (Carrier 5, Battleship 4, Cruiser 3, Submarine 3, Destroyer 2).
 */
export function computeFleetStatus(
  ships: ShipPlacement[],
  shots: Map<string, boolean | null>,
): FleetStatusSummary {
  const byType = new Map<ShipType, ShipPlacement>();
  for (const s of ships) byType.set(s.shipType, s);

  const items: ShipStatusItem[] = [];
  let afloatCount = 0;
  let damagedCount = 0;
  let sunkCount = 0;
  let totalHits = 0;
  let totalCells = 0;

  for (const spec of FLEET) {
    const placement = byType.get(spec.type);
    const cells = placement ? shipCells(placement) : null;
    const segments: boolean[] = [];

    if (cells) {
      for (const c of cells) {
        segments.push(shots.get(formatCoordinate(c.row, c.col)) === true);
      }
    } else {
      for (let i = 0; i < spec.size; i++) segments.push(false);
    }

    const hits = segments.filter(Boolean).length;
    totalHits += hits;
    totalCells += spec.size;

    let condition: ShipCondition;
    if (hits >= spec.size) {
      condition = 'sunk';
      sunkCount++;
    } else if (hits > 0) {
      condition = 'damaged';
      afloatCount++;
      damagedCount++;
    } else {
      condition = 'intact';
      afloatCount++;
    }

    items.push({
      shipType: spec.type,
      label: SHIP_LABELS[spec.type],
      size: spec.size,
      hits,
      condition,
      segments,
    });
  }

  return {
    ships: items,
    afloatCount,
    damagedCount,
    sunkCount,
    totalCount: FLEET.length,
    totalHits,
    totalCells,
  };
}

/**
 * Damage to each enemy ship, from the ship the opponent named in each answer.
 * Their claims are checked against the real board by the end-of-game audit.
 */
export function computeEnemyFleetTracker(
  myShots: ReadonlyArray<{ hit: boolean | null; ship?: ShipType | null }>,
): EnemyFleetTrackerItem[] {
  return FLEET.map((spec) => {
    const hits = myShots.filter((s) => s.hit === true && s.ship === spec.type).length;
    return {
      shipType: spec.type,
      label: SHIP_LABELS[spec.type],
      size: spec.size,
      hits,
      sunk: hits >= spec.size,
    };
  });
}

/**
 * Return the ship whose last remaining cell was just hit at `coordinate`, or null.
 */
export function findSunkShipAt(
  ships: ShipPlacement[],
  shots: Map<string, boolean | null>,
  coordinate: string,
): ShipPlacement | null {
  for (const ship of ships) {
    const cells = shipCells(ship);
    if (!cells) continue;
    const coords = cells.map((c) => formatCoordinate(c.row, c.col));
    if (!coords.includes(coordinate)) continue;
    if (coords.every((c) => shots.get(c) === true)) {
      return ship;
    }
  }
  return null;
}

/**
 * Count shots fired, confirmed hits, misses, and pending shots on a board.
 */
export function summarizeShots(shots: Map<string, boolean | null>): {
  total: number;
  hits: number;
  misses: number;
  pending: number;
} {
  let hits = 0;
  let misses = 0;
  let pending = 0;
  for (const val of shots.values()) {
    if (val === true) hits++;
    else if (val === false) misses++;
    else pending++;
  }
  return { total: shots.size, hits, misses, pending };
}

export interface PlayerMatchStats {
  hits: number;
  shots: number;
  accuracyPct: number;
  shipsRemaining: number | null;
}

export interface MatchSummary {
  totalTurns: number;
  me: PlayerMatchStats;
  opponent: PlayerMatchStats;
}

/**
 * Compute post-game summary metrics (total turns, accuracy percentages, and
 * remaining ships) for the Reveal & Rematch screen.
 */
export function computeMatchSummary(input: {
  myShots: Map<string, boolean | null>;
  theirShots: Map<string, boolean | null>;
  myShips: ShipPlacement[];
  opponentShips: ShipPlacement[];
  /** Enemy ships afloat by their own answers; used until they reveal. */
  opponentAfloat?: number;
  nextTurn: number;
}): MatchSummary {
  const myStat = summarizeShots(input.myShots);
  const oppStat = summarizeShots(input.theirShots);
  const myResolved = myStat.hits + myStat.misses;
  const oppResolved = oppStat.hits + oppStat.misses;

  const myFleetSummary =
    input.myShips.length > 0
      ? computeFleetStatus(input.myShips, input.theirShots).afloatCount
      : null;
  const oppFleetSummary =
    input.opponentShips.length > 0
      ? computeFleetStatus(input.opponentShips, input.myShots).afloatCount
      : (input.opponentAfloat ?? null);

  const totalTurns = Math.max(input.nextTurn, myStat.total + oppStat.total);

  return {
    totalTurns,
    me: {
      hits: myStat.hits,
      shots: myResolved,
      accuracyPct: myResolved > 0 ? Math.round((myStat.hits / myResolved) * 100) : 0,
      shipsRemaining: myFleetSummary,
    },
    opponent: {
      hits: oppStat.hits,
      shots: oppResolved,
      accuracyPct: oppResolved > 0 ? Math.round((oppStat.hits / oppResolved) * 100) : 0,
      shipsRemaining: oppFleetSummary,
    },
  };
}

/**
 * Move a 10x10 grid cursor via Arrow keys, clamped strictly to A0–J9 (0..9).
 * Returns null if `key` is not an Arrow key.
 */
export function stepGridCoord(
  current: { row: number; col: number } | null,
  key: string,
  gridSize = 10,
): { row: number; col: number } | null {
  const max = gridSize - 1;
  const base = current ?? { row: 0, col: 0 };
  switch (key) {
    case 'ArrowUp':
      return { row: Math.max(0, base.row - 1), col: base.col };
    case 'ArrowDown':
      return { row: Math.min(max, base.row + 1), col: base.col };
    case 'ArrowLeft':
      return { row: base.row, col: Math.max(0, base.col - 1) };
    case 'ArrowRight':
      return { row: base.row, col: Math.min(max, base.col + 1) };
    default:
      return null;
  }
}

export type CombatLogKind = 'hit' | 'miss' | 'sunk' | 'fire' | 'incoming' | 'system';

export interface CombatLogEntry {
  /** Turn indicator such as "T12" or "—" for non-turn system events. */
  turnLabel: string;
  message: string;
  kind: CombatLogKind;
  coordinate?: string;
  /** Optional consolidation key (e.g. "shot:self:B4") so pending -> resolved merges in place. */
  key?: string;
}

/** Format a 1-based turn number as a concise tactical tag ("T12"). */
export function formatTurnLabel(turn?: number | null): string {
  if (typeof turn === 'number' && Number.isFinite(turn) && turn > 0) {
    return `T${Math.floor(turn)}`;
  }
  return '—';
}

/**
 * Insert or consolidate a combat log entry (newest first).
 * If `entry.key` matches an existing row, update that row in-place and move it
 * to the top rather than creating duplicate pending + resolved rows.
 */
export function upsertCombatLog(
  entries: CombatLogEntry[],
  next: CombatLogEntry,
  maxEntries = 60,
): CombatLogEntry[] {
  const out = entries.slice();
  if (next.key) {
    const idx = out.findIndex((e) => e.key === next.key);
    if (idx !== -1) {
      const existing = out[idx];
      const merged: CombatLogEntry = {
        ...next,
        turnLabel: next.turnLabel !== '—' ? next.turnLabel : existing.turnLabel,
      };
      out.splice(idx, 1);
      out.unshift(merged);
      return out.slice(0, maxEntries);
    }
  }
  out.unshift(next);
  return out.slice(0, maxEntries);
}

/**
 * Infer a combat log category and optional coordinate from a free-text log
 * message so legacy `log("...")` calls automatically get tactical styling.
 */
export function classifyLogMessage(
  message: string,
  explicitKind?: CombatLogKind,
): { kind: CombatLogKind; coordinate?: string } {
  const coordMatch = message.match(/\b([A-J][0-9])\b/);
  const coordinate = coordMatch ? coordMatch[1] : undefined;

  if (explicitKind) {
    return { kind: explicitKind, coordinate };
  }

  const lower = message.toLowerCase();
  if (lower.includes('sunk') || lower.includes('destroyed')) {
    return { kind: 'sunk', coordinate };
  }
  if (/\bhit\b|hit!/.test(lower)) {
    return { kind: 'hit', coordinate };
  }
  if (/\bmiss\b|missed/.test(lower)) {
    return { kind: 'miss', coordinate };
  }
  if (lower.includes('incoming') || lower.includes('opponent fired') || lower.includes('answered')) {
    return { kind: 'incoming', coordinate };
  }
  if (lower.includes('fired at') || lower.includes('you fired')) {
    return { kind: 'fire', coordinate };
  }
  return { kind: 'system', coordinate };
}

/**
 * Crisp inline top-down SVG ship silhouette for the Ship Status Roster and
 * compact Enemy Fleet Tracker, scaled proportionally to ship length (5, 4, 3, 3, 2).
 */
export function shipSilhouetteSvg(
  shipType: ShipType,
  size: number,
  opts: { compact?: boolean } = {},
): string {
  const compact = opts.compact ?? false;
  const w = compact ? Math.round(size * 7.5 + 6) : Math.round(size * 11 + 8);
  const h = compact ? 12 : 16;
  const cy = h / 2;
  const inset = compact ? 2 : 3;

  let hullPath: string;
  let detailMarkup = '';

  switch (shipType) {
    case 'carrier': {
      hullPath = `M ${inset} ${compact ? 2.2 : 3} L ${w - (compact ? 7 : 10)} ${compact ? 1.8 : 2.2} L ${w - 1.5} ${cy} L ${w - (compact ? 7 : 10)} ${h - (compact ? 1.8 : 2.2)} L ${inset} ${h - (compact ? 2.2 : 3)} Z`;
      if (!compact) {
        detailMarkup =
          `<line x1="6" y1="${cy}" x2="${w - 8}" y2="${cy}" stroke="currentColor" stroke-width="0.9" stroke-dasharray="3 2.5" opacity="0.55"/>` +
          `<rect x="${Math.round(w * 0.48)}" y="2.6" width="9" height="3.2" rx="0.8" fill="currentColor" opacity="0.8"/>`;
      }
      break;
    }
    case 'battleship': {
      hullPath = `M ${inset} ${compact ? 2.5 : 3.4} L ${w - (compact ? 8 : 11)} ${compact ? 2 : 2.6} L ${w - 1.5} ${cy} L ${w - (compact ? 8 : 11)} ${h - (compact ? 2 : 2.6)} L ${inset} ${h - (compact ? 2.5 : 3.4)} Z`;
      if (!compact) {
        detailMarkup =
          `<rect x="${Math.round(w * 0.38)}" y="4.5" width="10" height="${h - 9}" rx="1.2" fill="currentColor" opacity="0.72"/>` +
          `<circle cx="${Math.round(w * 0.22)}" cy="${cy}" r="2.1" fill="currentColor" opacity="0.82"/>` +
          `<circle cx="${Math.round(w * 0.72)}" cy="${cy}" r="2.1" fill="currentColor" opacity="0.82"/>`;
      }
      break;
    }
    case 'cruiser': {
      hullPath = `M ${inset} ${compact ? 2.9 : 4} L ${w - (compact ? 7.5 : 10)} ${compact ? 2.4 : 3.2} L ${w - 1.5} ${cy} L ${w - (compact ? 7.5 : 10)} ${h - (compact ? 2.4 : 3.2)} L ${inset} ${h - (compact ? 2.9 : 4)} Z`;
      if (!compact) {
        detailMarkup =
          `<rect x="${Math.round(w * 0.36)}" y="5" width="8" height="${h - 10}" rx="1" fill="currentColor" opacity="0.72"/>` +
          `<circle cx="${Math.round(w * 0.7)}" cy="${cy}" r="1.8" fill="currentColor" opacity="0.82"/>`;
      }
      break;
    }
    case 'submarine': {
      hullPath = `M ${compact ? 4 : 5} ${compact ? 3 : 4.2} Q ${w * 0.5} ${compact ? 1.8 : 2.6} ${w - (compact ? 4.5 : 6)} ${compact ? 3 : 4.2} Q ${w - 1} ${cy} ${w - (compact ? 4.5 : 6)} ${h - (compact ? 3 : 4.2)} Q ${w * 0.5} ${h - (compact ? 1.8 : 2.6)} ${compact ? 4 : 5} ${h - (compact ? 3 : 4.2)} Q ${compact ? 1.5 : 2} ${cy} ${compact ? 4 : 5} ${compact ? 3 : 4.2} Z`;
      if (!compact) {
        detailMarkup =
          `<rect x="${Math.round(w * 0.44)}" y="5.2" width="6.5" height="${h - 10.4}" rx="2" fill="currentColor" opacity="0.8"/>`;
      }
      break;
    }
    case 'destroyer': {
      hullPath = `M ${inset} ${compact ? 3.1 : 4.2} L ${w - (compact ? 6.5 : 9)} ${compact ? 2.6 : 3.5} L ${w - 1.5} ${cy} L ${w - (compact ? 6.5 : 9)} ${h - (compact ? 2.6 : 3.5)} L ${inset} ${h - (compact ? 3.1 : 4.2)} Z`;
      if (!compact) {
        detailMarkup =
          `<rect x="${Math.round(w * 0.34)}" y="5.4" width="6" height="${h - 10.8}" rx="1" fill="currentColor" opacity="0.75"/>` +
          `<circle cx="${Math.round(w * 0.68)}" cy="${cy}" r="1.5" fill="currentColor" opacity="0.85"/>`;
      }
      break;
    }
  }

  return (
    `<svg class="roster-silhouette" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">` +
    `<path d="${hullPath}" fill="currentColor" fill-opacity="0.22" stroke="currentColor" stroke-width="${compact ? 1.25 : 1.35}" stroke-linejoin="round"/>` +
    detailMarkup +
    `</svg>`
  );
}
