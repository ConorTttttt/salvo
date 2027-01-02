/**
 * Matches that Game Hub arranges with its Play now button.
 *
 * Game Hub brings two players into a party of their own and says which round they
 * are to play. Pressing Play now was the yes to it, so nobody is asked again: one of
 * the two opens the game, and the other joins it.
 */

import { encodeHashToBase64, type ActionHash, type AgentPubKey } from '@holochain/client';
import type { GameState, PendingInvite } from './types';

export interface QuickMatchTask {
  /** Counts from 1. A higher one means that both players want a rematch. */
  round: number;
  /** Whether this player opens the game. */
  first: boolean;
  opponent: AgentPubKey;
}

/** Strangers should not keep each other waiting for a day. */
export const QUICK_MATCH_TURN_LIMIT = 120;

export interface QuickMatchDeps {
  /** Asks the host, and tells it which round has ended. */
  ask(finished: number): Promise<QuickMatchTask | null>;
  open(opponent: AgentPubKey): Promise<ActionHash>;
  /** Invites that were not accepted yet, newest first. */
  invites(): Promise<PendingInvite[]>;
  /** Returns whether it worked. */
  join(gameHash: ActionHash): Promise<boolean>;
  show(gameHash: ActionHash): Promise<void>;
  state(gameHash: ActionHash): Promise<Pick<GameState, 'endedBy' | 'status'>>;
  /** The game of each round, kept so that a reload does not open a second one. */
  load(): Record<number, string>;
  save(games: Record<number, string>): void;
  decode(hash: string): ActionHash;
}

export class QuickMatchPlayer {
  /** What the host said last. Null in an ordinary party. */
  task: QuickMatchTask | null = null;
  private readonly games: Record<number, string>;
  private shown: number | undefined;
  private finished = 0;
  private busy = false;

  constructor(private readonly deps: QuickMatchDeps) {
    this.games = deps.load();
  }

  /** Does the next step of the match, if there is one. Called every few seconds. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.task = await this.deps.ask(this.finished);
      if (this.task) await this.play(this.task);
    } finally {
      this.busy = false;
    }
  }

  private async play({ round, first, opponent }: QuickMatchTask): Promise<void> {
    const known = this.games[round];
    if (known) {
      const gameHash = this.deps.decode(known);
      // Once only: the player may look at another game in the meantime.
      if (this.shown !== round) {
        this.shown = round;
        await this.deps.show(gameHash);
      }
      const { endedBy, status } = await this.deps.state(gameHash);
      if (endedBy || status === 'cancelled') this.finished = round;
      return;
    }
    if (first) {
      this.keep(round, await this.deps.open(opponent));
      return;
    }
    const from = encodeHashToBase64(opponent);
    const earlier = Object.values(this.games);
    const invite = (await this.deps.invites()).find(
      ({ host, gameHash, turnLimitSecs }) =>
        encodeHashToBase64(host) === from &&
        // Nobody is asked before joining, so take no other terms than we would offer.
        turnLimitSecs === QUICK_MATCH_TURN_LIMIT &&
        !earlier.includes(encodeHashToBase64(gameHash)),
    );
    if (invite && (await this.deps.join(invite.gameHash))) {
      this.shown = round;
      this.keep(round, invite.gameHash);
    }
  }

  private keep(round: number, gameHash: ActionHash): void {
    this.games[round] = encodeHashToBase64(gameHash);
    this.deps.save(this.games);
  }
}
