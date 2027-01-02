/**
 * Local state machine for one browser tab.
 *
 * Holds the two things the DHT deliberately does not know until the end - this
 * player's fleet and their salt - alongside a cached copy of the shared game
 * state. Everything else is derived from `GameState`, which is the DHT's word
 * and always wins over anything cached here.
 */

import {
  type ActionHash,
  type AgentPubKey,
  encodeHashToBase64,
} from '@holochain/client';

import type { BattleshipClient } from './holochain-client';
import {
  formatCoordinate,
  parseCoordinate,
  type GameState,
  type ShipPlacement,
  type ShotRecord,
} from './types';

export type Phase =
  | 'lobby'
  | 'setup'
  | 'myTurn'
  | 'theirTurn'
  | 'reveal'
  | 'complete';

/** The private half of a commitment. Losing the salt means losing the game. */
export interface SecretBoard {
  ships: ShipPlacement[];
  salt: Uint8Array;
}

/** What a game on screen needs from the zome, or from whatever stands in for it. */
export type GameRules = Pick<
  BattleshipClient,
  | 'commitBoard'
  | 'fireShot'
  | 'answerShotWithBoard'
  | 'resignGame'
  | 'revealBoard'
  | 'getGameState'
  | 'getReveals'
>;

export function sameAgent(a: AgentPubKey | null, b: AgentPubKey | null): boolean {
  if (!a || !b) return false;
  return encodeHashToBase64(a) === encodeHashToBase64(b);
}

export class LocalGame {
  /** Set once the player locks in their fleet during setup. */
  board: SecretBoard | null = null;
  state: GameState | null = null;

  constructor(
    readonly gameHash: ActionHash,
    readonly me: AgentPubKey,
    readonly rules: GameRules,
  ) {}

  get amHost(): boolean {
    return !!this.state && sameAgent(this.state.host, this.me);
  }

  /** My shots at the opponent, in turn order. */
  get myShots(): ShotRecord[] {
    if (!this.state) return [];
    return this.amHost ? this.state.hostShots : this.state.guestShots;
  }

  /** The opponent's shots at me. */
  get theirShots(): ShotRecord[] {
    if (!this.state) return [];
    return this.amHost ? this.state.guestShots : this.state.hostShots;
  }

  get iCommitted(): boolean {
    if (!this.state) return false;
    return this.amHost ? this.state.hostCommitted : this.state.guestCommitted;
  }

  get iRevealed(): boolean {
    if (!this.state) return false;
    return this.amHost ? this.state.hostRevealed : this.state.guestRevealed;
  }

  get opponent(): AgentPubKey | null {
    if (!this.state) return null;
    return this.amHost ? this.state.guest : this.state.host;
  }

  get isMyTurn(): boolean {
    return !!this.state && sameAgent(this.state.currentTurn, this.me);
  }

  /** Until I have fired or answered a shot, giving up only cancels the game. */
  get iHaveMoved(): boolean {
    return this.myShots.length > 0 || this.theirShots.some((s) => s.hit !== null);
  }

  get iWon(): boolean {
    return !!this.state && sameAgent(this.state.winner, this.me);
  }

  /**
   * Which screen to show. Derived from the DHT state plus whether this tab
   * still holds the secret board.
   */
  get phase(): Phase {
    const state = this.state;
    if (!state) return 'lobby';
    switch (state.status) {
      case 'waitingForBoards':
        return 'setup';
      case 'inProgress':
        return this.isMyTurn ? 'myTurn' : 'theirTurn';
      case 'reveal':
        return 'reveal';
      case 'complete':
      case 'cancelled':
        return 'complete';
    }
  }

  /** Cells I have already fired at, so the UI can grey them out. */
  get firedAt(): Map<string, boolean | null> {
    const map = new Map<string, boolean | null>();
    for (const shot of this.myShots) map.set(shot.coordinate, shot.hit);
    return map;
  }

  /** Incoming shots against my board, keyed by coordinate. */
  get incoming(): Map<string, boolean | null> {
    const map = new Map<string, boolean | null>();
    for (const shot of this.theirShots) map.set(shot.coordinate, shot.hit);
    return map;
  }

  /**
   * The most recent unanswered shot fired at me, if any.
   *
   * The UI answers these automatically from the local board: there is no
   * decision to make, and a player who could choose their answer would be
   * choosing whether to cheat.
   */
  unansweredIncoming(): ShotRecord | null {
    return this.theirShots.find((s) => s.hit === null) ?? null;
  }

  /** Have I already fired at this cell? */
  alreadyFired(row: number, col: number): boolean {
    return this.firedAt.has(formatCoordinate(row, col));
  }

  /** Is this a legal cell to fire at right now? */
  canFireAt(row: number, col: number): boolean {
    if (this.phase !== 'myTurn') return false;
    const coordinate = formatCoordinate(row, col);
    return parseCoordinate(coordinate) !== null && !this.firedAt.has(coordinate);
  }
}
