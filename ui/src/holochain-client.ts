/**
 * Thin wrapper over `@holochain/client` for the Battleship zome.
 *
 * Two things here are worth reading carefully:
 *
 * 1. `computeBoardHash` must produce byte-for-byte the same digest as
 *    `board_preimage` / `compute_board_hash` in the integrity zome. If the two
 *    ever disagree, every honest reveal looks like cheating. The encoding is
 *    documented in both places and deliberately kept trivial.
 *
 * 2. Byte vectors cross the wire as msgpack integer arrays, so `Vec<u8>` on the
 *    Rust side is `number[]` here.
 */

import {
  AppWebsocket,
  type ActionHash,
  type AgentPubKey,
  type AppClient,
  type Signal,
  SignalType,
} from '@holochain/client';

import {
  FLEET,
  GRID_SIZE,
  SALT_LEN,
  shipTag,
  type BattleshipSignal,
  type GameState,
  type GameVerification,
  type PendingInvite,
  type ReadyPlayer,
  type RevealedBoard,
  type ShipPlacement,
  type ShipType,
} from './types';

const ROLE_NAME = 'battleship';
const ZOME_NAME = 'battleship';
const RETRY_FOR_MS = 30_000;

/**
 * Canonical commitment preimage: the five ships sorted by their stable tag,
 * each as `[tag, row, col, horizontal]`, followed by the salt.
 *
 * Sorting means the same board committed in a different order yields the same
 * digest. The fixed byte layout, rather than JSON, is what lets Rust and
 * TypeScript agree without depending on two JSON encoders matching.
 */
export function boardPreimage(
  ships: ShipPlacement[],
  salt: Uint8Array,
): Uint8Array {
  const sorted = [...ships].sort(
    (a, b) => shipTag(a.shipType) - shipTag(b.shipType),
  );
  const bytes = new Uint8Array(sorted.length * 4 + salt.length);
  let i = 0;
  for (const ship of sorted) {
    bytes[i++] = shipTag(ship.shipType);
    bytes[i++] = ship.row;
    bytes[i++] = ship.col;
    bytes[i++] = ship.horizontal ? 1 : 0;
  }
  bytes.set(salt, i);
  return bytes;
}

/** SHA-256 of the canonical preimage. Matches `compute_board_hash` in Rust. */
export async function computeBoardHash(
  ships: ShipPlacement[],
  salt: Uint8Array,
): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    boardPreimage(ships, salt) as unknown as BufferSource,
  );
  return new Uint8Array(digest);
}

/** A fresh 32-byte salt. Keep it: without it the reveal cannot be opened. */
export function randomSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SALT_LEN));
}

export function toHex(bytes: Uint8Array | number[]): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export class BattleshipClient {
  private constructor(
    private readonly client: AppClient,
    readonly myPubKey: AgentPubKey,
  ) {}

  static async connect(url?: string): Promise<BattleshipClient> {
    const client = await AppWebsocket.connect(
      url ? { url: new URL(url) } : undefined,
    );
    return new BattleshipClient(client, client.myPubKey);
  }

  /** Use a connection that the page around the game has already set up. */
  static fromHost(client: AppClient): BattleshipClient {
    return new BattleshipClient(client, client.myPubKey);
  }

  /** Current transport connection count — the header's live-peer indicator. */
  async peerCount(): Promise<number> {
    const stats = await this.client.dumpNetworkStats();
    return stats?.transport_stats?.connections?.length ?? 0;
  }

  /**
   * Subscribe to signals from this cell.
   *
   * Signals are best-effort: they can be missed if the app was not running.
   * Treat one as a prompt to re-read `getGameState`, never as the record.
   */
  onSignal(handler: (signal: BattleshipSignal) => void): void {
    this.client.on('signal', (signal: Signal) => {
      if (signal.type !== SignalType.App) return;
      handler(signal.value.payload as BattleshipSignal);
    });
  }

  /**
   * Call the zome, waiting out records that are still on their way.
   *
   * A move refers to the opponent's last one. If that has not fully arrived,
   * the conductor writes nothing and says the commit "may be retried".
   */
  private async call<T>(fn_name: string, payload: unknown): Promise<T> {
    const deadline = Date.now() + RETRY_FOR_MS;
    for (;;) {
      try {
        return (await this.client.callZome({
          role_name: ROLE_NAME,
          zome_name: ZOME_NAME,
          fn_name,
          payload,
        })) as T;
      } catch (e) {
        if (!String(e).includes('may be retried') || Date.now() > deadline) throw e;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  /** `turnLimitSecs` is how long each player has per move; null for no limit. */
  createGameInvite(
    guest: AgentPubKey,
    turnLimitSecs: number | null,
  ): Promise<ActionHash> {
    return this.call('create_game_invite', { guest, turnLimitSecs });
  }

  /** Lose a started game, or call off one that has not started. */
  resignGame(gameHash: ActionHash): Promise<ActionHash> {
    return this.call('resign_game', gameHash);
  }

  /** Win a game whose opponent has run out of time. */
  claimTimeout(gameHash: ActionHash): Promise<ActionHash> {
    return this.call('claim_timeout', gameHash);
  }

  acceptInvite(inviteHash: ActionHash): Promise<ActionHash> {
    return this.call('accept_invite', inviteHash);
  }

  commitBoard(gameHash: ActionHash, boardHash: Uint8Array): Promise<ActionHash> {
    return this.call('commit_board', {
      gameHash,
      boardHash: Array.from(boardHash),
    });
  }

  fireShot(gameHash: ActionHash, coordinate: string): Promise<ActionHash> {
    return this.call('fire_shot', { gameHash, coordinate });
  }

  /** `ship` is the ship that was hit, or null for a miss. */
  respondToShot(shotHash: ActionHash, ship: ShipType | null): Promise<ActionHash> {
    return this.call('respond_to_shot', { shotHash, hit: ship !== null, ship });
  }

  /**
   * Answer a shot from a board held locally. The fleet is sent to our own
   * conductor only - it never reaches the DHT or the opponent - and the zome
   * works out what was hit from the coordinate.
   */
  answerShotWithBoard(
    shotHash: ActionHash,
    ships: ShipPlacement[],
  ): Promise<ActionHash> {
    return this.call('answer_shot_with_board', { shotHash, ships });
  }

  revealBoard(
    gameHash: ActionHash,
    ships: ShipPlacement[],
    salt: Uint8Array,
  ): Promise<ActionHash> {
    return this.call('reveal_board', {
      gameHash,
      ships,
      salt: Array.from(salt),
    });
  }

  getGameState(gameHash: ActionHash): Promise<GameState> {
    return this.call('get_game_state', gameHash);
  }

  getMyGames(): Promise<ActionHash[]> {
    return this.call('get_my_games', null);
  }

  /** Invites to this agent not yet accepted, whether or not a signal arrived. */
  getPendingInvites(): Promise<PendingInvite[]> {
    return this.call('get_pending_invites', null);
  }

  /** Advertise in the lobby, or stop. A listing lapses after 30 minutes. */
  setReady(ready: boolean): Promise<void> {
    return this.call('set_ready', ready);
  }

  /** Everyone advertising right now, this agent included. */
  getReadyPlayers(): Promise<ReadyPlayer[]> {
    return this.call('get_ready_players', null);
  }

  verifyGame(gameHash: ActionHash): Promise<GameVerification> {
    return this.call('verify_game', gameHash);
  }

  /**
   * Boards opened so far. Empty until someone reveals - before that the ships
   * are not on the DHT at all, which is the point of the commitment.
   */
  getReveals(gameHash: ActionHash): Promise<RevealedBoard[]> {
    return this.call('get_reveals', gameHash);
  }
}

/**
 * A random legal fleet, used by the "shuffle" button during setup.
 *
 * Rejection sampling: try random placements, restart on a dead end. With only
 * 17 cells on a 100-cell grid this terminates almost immediately.
 */
export function randomFleet(): ShipPlacement[] {
  for (let attempt = 0; attempt < 500; attempt++) {
    const ships: ShipPlacement[] = [];
    const taken = new Set<string>();
    let ok = true;

    for (const { type, size } of FLEET) {
      let placed = false;
      for (let tries = 0; tries < 200 && !placed; tries++) {
        const horizontal = Math.random() < 0.5;
        const maxRow = horizontal ? GRID_SIZE : GRID_SIZE - size + 1;
        const maxCol = horizontal ? GRID_SIZE - size + 1 : GRID_SIZE;
        const row = Math.floor(Math.random() * maxRow);
        const col = Math.floor(Math.random() * maxCol);

        const cells: string[] = [];
        for (let s = 0; s < size; s++) {
          cells.push(
            horizontal ? `${row},${col + s}` : `${row + s},${col}`,
          );
        }
        if (cells.some((c) => taken.has(c))) continue;

        cells.forEach((c) => taken.add(c));
        ships.push({ shipType: type, row, col, horizontal });
        placed = true;
      }
      if (!placed) {
        ok = false;
        break;
      }
    }
    if (ok) return ships;
  }
  throw new Error('could not generate a random fleet');
}
