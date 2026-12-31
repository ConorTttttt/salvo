/**
 * A practice game against the computer.
 *
 * It stands in for the zome during one game: the same calls, the same
 * `GameState` and the same signals, so the screens work as they do against a
 * person. It all happens in this page. Nothing is written to the DHT, there is
 * no opponent to prove anything to, and nothing is kept after the page closes.
 */

import type { ActionHash, AgentPubKey } from '@holochain/client';

import { computerShot } from './computer';
import type { GameRules } from './game-state';
import { randomFleet } from './holochain-client';
import {
  TOTAL_SHIP_CELLS,
  formatCoordinate,
  shipCells,
  type BattleshipSignal,
  type EndReason,
  type GameState,
  type RevealedBoard,
  type ShipPlacement,
  type ShipType,
  type ShotRecord,
} from './types';

/** How long the computer takes, so that a player can follow what happens. */
export interface Pace {
  answerMs: number;
  fireMs: number;
}

const DEFAULT_PACE: Pace = { answerMs: 350, fireMs: 800 };
const HASH_BYTES = 39;

/** Shaped like a hash, but it belongs to nothing on the DHT. */
function madeUpHash(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(HASH_BYTES));
}

function shipAt(ships: ShipPlacement[], coordinate: string): ShipType | null {
  const ship = ships.find((s) =>
    (shipCells(s) ?? []).some((c) => formatCoordinate(c.row, c.col) === coordinate),
  );
  return ship?.shipType ?? null;
}

export class PracticeGame implements GameRules {
  readonly gameHash: ActionHash = madeUpHash();
  readonly me: AgentPubKey = madeUpHash();
  private readonly computer: AgentPubKey = madeUpHash();
  private readonly createdAt = Date.now() * 1000;

  private committed = false;
  private readonly myShots: ShotRecord[] = [];
  private readonly computerShots: ShotRecord[] = [];
  private ending: { by: EndReason; winner: AgentPubKey } | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly onSignal: (signal: BattleshipSignal) => void,
    private readonly pace: Pace = DEFAULT_PACE,
    private readonly computerFleet: ShipPlacement[] = randomFleet(),
  ) {}

  /** The player has left: the computer makes no more moves. */
  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  async commitBoard(): Promise<ActionHash> {
    this.committed = true;
    return this.gameHash;
  }

  async fireShot(_gameHash: ActionHash, coordinate: string): Promise<ActionHash> {
    if (!this.isPlayersTurn()) throw new Error('it is not your turn');
    if (this.myShots.some((s) => s.coordinate === coordinate)) {
      throw new Error(`you have already fired at ${coordinate}`);
    }
    const shot = this.addShot(this.myShots, coordinate);
    this.later(this.pace.answerMs, () => this.answerPlayer(shot));
    return shot.shotHash;
  }

  async answerShotWithBoard(
    shotHash: ActionHash,
    ships: ShipPlacement[],
  ): Promise<ActionHash> {
    const shot = this.computerShots.find((s) => s.shotHash === shotHash);
    if (!shot || shot.hit !== null) throw new Error('there is no such shot to answer');
    this.answer(shot, ships);
    this.endIfSunk(this.computerShots, this.computer);
    return shotHash;
  }

  async resignGame(): Promise<ActionHash> {
    this.ending ??= { by: 'resigned', winner: this.computer };
    this.stop();
    // Settle a shot in the air, or it would show as awaiting an answer for good.
    for (const shot of this.myShots) this.answer(shot, this.computerFleet);
    return this.gameHash;
  }

  /** Both boards are open as soon as the game ends, so there is nothing to do. */
  async revealBoard(): Promise<ActionHash> {
    return this.gameHash;
  }

  async getReveals(): Promise<RevealedBoard[]> {
    if (!this.ending) return [];
    return [
      { agent: this.computer, ships: this.computerFleet, salt: [], commitmentMatches: true },
    ];
  }

  async getGameState(): Promise<GameState> {
    const over = !!this.ending;
    return {
      gameHash: this.gameHash,
      host: this.me,
      guest: this.computer,
      status: over ? 'complete' : this.committed ? 'inProgress' : 'waitingForBoards',
      hostCommitted: this.committed,
      guestCommitted: true,
      hostShots: this.myShots.map((s) => ({ ...s })),
      guestShots: this.computerShots.map((s) => ({ ...s })),
      currentTurn:
        over || !this.committed ? null : this.isPlayersTurn() ? this.me : this.computer,
      nextTurn: this.myShots.length + this.computerShots.length,
      winner: this.ending?.winner ?? null,
      endedBy: this.ending?.by ?? null,
      turnLimitSecs: null,
      turnDeadline: null,
      revealDeadline: null,
      hostRevealed: over,
      guestRevealed: over,
      createdAt: this.createdAt,
    };
  }

  /** The player goes first, and every shot is answered before the next. */
  private isPlayersTurn(): boolean {
    return (
      this.committed &&
      !this.ending &&
      this.myShots.length === this.computerShots.length &&
      this.computerShots.every((s) => s.hit !== null)
    );
  }

  private answerPlayer(shot: ShotRecord): void {
    this.answer(shot, this.computerFleet);
    this.endIfSunk(this.myShots, this.me);
    this.onSignal({
      type: 'shotResultReceived',
      gameHash: this.gameHash,
      shotHash: shot.shotHash,
      hit: !!shot.hit,
      ship: shot.ship,
    });
    if (!this.ending) this.later(this.pace.fireMs, () => this.fireBack());
  }

  private fireBack(): void {
    const shot = this.addShot(this.computerShots, computerShot(this.computerShots));
    this.onSignal({
      type: 'shotFired',
      gameHash: this.gameHash,
      shotHash: shot.shotHash,
      coordinate: shot.coordinate,
    });
  }

  private addShot(shots: ShotRecord[], coordinate: string): ShotRecord {
    const shot: ShotRecord = {
      turn: this.myShots.length + this.computerShots.length,
      coordinate,
      hit: null,
      ship: null,
      shotHash: madeUpHash(),
    };
    shots.push(shot);
    return shot;
  }

  private answer(shot: ShotRecord, ships: ShipPlacement[]): void {
    shot.ship = shipAt(ships, shot.coordinate);
    shot.hit = shot.ship !== null;
  }

  private endIfSunk(shots: ShotRecord[], shooter: AgentPubKey): void {
    if (shots.filter((s) => s.hit).length === TOTAL_SHIP_CELLS) {
      this.ending = { by: 'fleetSunk', winner: shooter };
    }
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
  }
}
