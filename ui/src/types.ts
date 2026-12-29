/**
 * TypeScript mirrors of the Rust types exposed by the `battleship` coordinator
 * zome.
 *
 * The Rust side uses `#[serde(rename_all = "camelCase")]` throughout, so field
 * names match one-to-one. Enums with no payload (`ShipType`, `GameStatus`)
 * cross the wire as camelCase strings; `BattleshipSignal` is an internally
 * tagged union with a `type` discriminant.
 *
 * `Vec<u8>` fields (board hashes and salts) are plain msgpack integer arrays,
 * not byte strings, so they arrive as `number[]`. Send them the same way -
 * `Array.from(uint8array)` - or rmp-serde will not recognise them.
 */

import type { ActionHash, AgentPubKey } from '@holochain/client';

export type ShipType =
  | 'carrier'
  | 'battleship'
  | 'cruiser'
  | 'submarine'
  | 'destroyer';

/** Ship lengths, and the canonical order used by the commitment digest. */
export const FLEET: ReadonlyArray<{ type: ShipType; size: number; tag: number }> = [
  { type: 'carrier', size: 5, tag: 0 },
  { type: 'battleship', size: 4, tag: 1 },
  { type: 'cruiser', size: 3, tag: 2 },
  { type: 'submarine', size: 3, tag: 3 },
  { type: 'destroyer', size: 2, tag: 4 },
];

export const GRID_SIZE = 10;
export const SALT_LEN = 32;
/** 5 + 4 + 3 + 3 + 2. Sinking this many cells wins. */
export const TOTAL_SHIP_CELLS = 17;

export function shipSize(type: ShipType): number {
  return FLEET.find((s) => s.type === type)!.size;
}

export function shipTag(type: ShipType): number {
  return FLEET.find((s) => s.type === type)!.tag;
}

export interface ShipPlacement {
  shipType: ShipType;
  /** 0-9 */
  row: number;
  /** 0-9 */
  col: number;
  /** true: extends right; false: extends down. */
  horizontal: boolean;
}

export type GameStatus =
  | 'waitingForBoards'
  | 'inProgress'
  | 'reveal'
  | 'complete'
  | 'cancelled';

/** Why a game is over. See `EndReason` in the coordinator's replay.rs. */
export type EndReason =
  | 'fleetSunk'
  | 'resigned'
  | 'turnTimeout'
  | 'revealTimeout'
  | 'ruleBroken'
  | 'bothBrokeRules'
  | 'cancelled';

export interface ShotRecord {
  turn: number;
  coordinate: string;
  /** null until the defender has answered. */
  hit: boolean | null;
  /** Which ship the defender says was hit; null for a miss or no answer. */
  ship: ShipType | null;
  shotHash: ActionHash;
}

export interface GameState {
  gameHash: ActionHash;
  host: AgentPubKey;
  guest: AgentPubKey;
  status: GameStatus;
  hostCommitted: boolean;
  guestCommitted: boolean;
  hostShots: ShotRecord[];
  guestShots: ShotRecord[];
  currentTurn: AgentPubKey | null;
  nextTurn: number;
  /** null while the game is on, and also when it ended with no winner. */
  winner: AgentPubKey | null;
  /** null while the game is on. */
  endedBy: EndReason | null;
  /** Seconds per move; null for no limit. */
  turnLimitSecs: number | null;
  /** When `currentTurn` runs out of time, in microseconds since the epoch. */
  turnDeadline: number | null;
  /** When the winner forfeits unless they have revealed. Microseconds. */
  revealDeadline: number | null;
  hostRevealed: boolean;
  guestRevealed: boolean;
  /** Microseconds since the epoch — when the GameInvite was authored. */
  createdAt: number;
}

export interface PlayerVerification {
  agent: AgentPubKey;
  committed: boolean;
  revealed: boolean;
  commitmentMatches: boolean | null;
  answersMatchBoard: boolean | null;
  discrepancies: string[];
  /** This player's own signatures prove they cheated. */
  brokeRules: boolean;
}

export interface RevealedBoard {
  agent: AgentPubKey;
  ships: ShipPlacement[];
  salt: number[];
  /** True when SHA-256(ships || salt) equals this player's commitment. */
  commitmentMatches: boolean;
}

export interface GameVerification {
  gameHash: ActionHash;
  host: PlayerVerification;
  guest: PlayerVerification;
  verified: boolean;
}

/** An invite addressed to this agent that they have not accepted. */
export interface PendingInvite {
  gameHash: ActionHash;
  host: AgentPubKey;
  /** Microseconds since the epoch. */
  createdAt: number;
  turnLimitSecs: number | null;
}

/** Someone advertising in the lobby that they want a game. */
export interface ReadyPlayer {
  agent: AgentPubKey;
  /** Microseconds since the epoch. */
  since: number;
}

export type BattleshipSignal =
  | {
      type: 'invited';
      gameHash: ActionHash;
      host: AgentPubKey;
      turnLimitSecs: number | null;
    }
  | {
      type: 'shotFired';
      gameHash: ActionHash;
      shotHash: ActionHash;
      coordinate: string;
    }
  | {
      type: 'shotResultReceived';
      gameHash: ActionHash;
      shotHash: ActionHash;
      hit: boolean;
      ship: ShipType | null;
    }
  | { type: 'gameOver'; gameHash: ActionHash }
  | { type: 'boardRevealed'; gameHash: ActionHash; revealer: AgentPubKey };

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------

/** `(row, col)` -> `"B4"`. Row is the letter, column is the digit. */
export function formatCoordinate(row: number, col: number): string {
  return `${String.fromCharCode(65 + row)}${col}`;
}

/** `"B4"` -> `{ row, col }`, or null if outside the `[A-J][0-9]` grammar. */
export function parseCoordinate(
  coordinate: string,
): { row: number; col: number } | null {
  if (!/^[A-J][0-9]$/.test(coordinate)) return null;
  return {
    row: coordinate.charCodeAt(0) - 65,
    col: coordinate.charCodeAt(1) - 48,
  };
}

/** Every cell a ship occupies, or null if it runs off the grid. */
export function shipCells(
  ship: ShipPlacement,
): Array<{ row: number; col: number }> | null {
  const cells = [];
  for (let step = 0; step < shipSize(ship.shipType); step++) {
    const row = ship.horizontal ? ship.row : ship.row + step;
    const col = ship.horizontal ? ship.col + step : ship.col;
    if (row >= GRID_SIZE || col >= GRID_SIZE) return null;
    cells.push({ row, col });
  }
  return cells;
}

/** Does a shot at this cell land on any ship? */
export function isHit(
  ships: ShipPlacement[],
  row: number,
  col: number,
): boolean {
  return ships.some((s) =>
    (shipCells(s) ?? []).some((c) => c.row === row && c.col === col),
  );
}

/**
 * Is this a complete, legal fleet? Mirrors `validate_fleet` in the integrity
 * zome, so the UI can refuse a board the DHT would reject anyway.
 *
 * Returns null when the fleet is legal, or a reason when it is not.
 */
export function validateFleet(ships: ShipPlacement[]): string | null {
  if (ships.length !== FLEET.length) {
    return `a fleet must contain exactly ${FLEET.length} ships, found ${ships.length}`;
  }
  for (const { type } of FLEET) {
    const count = ships.filter((s) => s.shipType === type).length;
    if (count === 0) return `${type} is missing from the fleet`;
    if (count > 1) return `${type} was placed more than once`;
  }
  const seen = new Map<string, ShipType>();
  for (const ship of ships) {
    const cells = shipCells(ship);
    if (!cells) return `${ship.shipType} does not fit inside the grid`;
    for (const { row, col } of cells) {
      const key = `${row},${col}`;
      const other = seen.get(key);
      if (other) return `${ship.shipType} overlaps ${other}`;
      seen.set(key, ship.shipType);
    }
  }
  return null;
}
