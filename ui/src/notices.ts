/**
 * Open invites addressed to this player.
 *
 * Two sources feed this: the `invited` signal, which is instant but lost if
 * either side was offline or not yet connected, and `get_pending_invites`,
 * which reads the DHT and so lags a little but never forgets. An invite stays
 * until it is accepted or dismissed. Dismissals are local to this device.
 *
 * Anyone can invite anyone, so both sources are limited: `get_pending_invites` by
 * the zome, and signals here.
 */

import { encodeHashToBase64, type ActionHash } from '@holochain/client';
import type { PendingInvite } from './types';

const DISMISSED_KEY = 'battleship:dismissedInvites';

/** The most invites kept on the strength of a signal alone. */
const MAX_SIGNALLED_PER_HOST = 3;
const MAX_SIGNALLED = 20;
/** One player makes a sound at most this often. */
const ANNOUNCE_EVERY_MS = 60_000;

function readDismissed(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(parsed) ? (parsed as string[]) : []);
  } catch {
    return new Set();
  }
}

export class InviteInbox {
  /** Heard by signal, not yet seen on the DHT. */
  private signalled = new Map<string, PendingInvite>();
  private onDht = new Map<string, PendingInvite>();
  private closed = readDismissed();
  private announcedAt = new Map<string, number>();

  /** Returns true if this invite is news. */
  addSignalled(invite: PendingInvite): boolean {
    const key = encodeHashToBase64(invite.gameHash);
    if (this.has(key) || this.closed.has(key)) return false;
    const host = encodeHashToBase64(invite.host);
    const waiting = [...this.signalled]
      .filter(([other]) => !this.closed.has(other))
      .map(([, other]) => encodeHashToBase64(other.host));
    if (
      waiting.length >= MAX_SIGNALLED ||
      waiting.filter((other) => other === host).length >= MAX_SIGNALLED_PER_HOST
    ) {
      return false;
    }
    this.signalled.set(key, invite);
    return true;
  }

  /** Replace the DHT's view. Returns the invites not known about before. */
  setFromDht(invites: PendingInvite[]): PendingInvite[] {
    const next = new Map(invites.map((i) => [encodeHashToBase64(i.gameHash), i]));
    const fresh = [...next]
      .filter(([key]) => !this.has(key) && !this.closed.has(key))
      .map(([, invite]) => invite);
    for (const key of next.keys()) this.signalled.delete(key);
    this.onDht = next;
    return fresh;
  }

  /** Which of these to make a noise about: one per player, and not too often. */
  toAnnounce(invites: PendingInvite[], now = Date.now()): PendingInvite[] {
    for (const [host, at] of this.announcedAt) {
      if (now - at >= ANNOUNCE_EVERY_MS) this.announcedAt.delete(host);
    }
    return invites.filter((invite) => {
      const host = encodeHashToBase64(invite.host);
      if (this.announcedAt.has(host)) return false;
      this.announcedAt.set(host, now);
      return true;
    });
  }

  /** Accepted: hide it now, without waiting for the DHT to agree. */
  accepted(gameHash: ActionHash): void {
    this.closed.add(encodeHashToBase64(gameHash));
  }

  dismiss(gameHash: ActionHash): void {
    const key = encodeHashToBase64(gameHash);
    this.closed.add(key);
    try {
      const saved = readDismissed().add(key);
      // Newest last; old ones are long since irrelevant.
      localStorage.setItem(DISMISSED_KEY, JSON.stringify([...saved].slice(-200)));
    } catch {
      /* private mode: it stays dismissed until reload */
    }
  }

  /** Open invites, newest first. */
  list(): PendingInvite[] {
    return [...this.signalled, ...this.onDht]
      .filter(([key]) => !this.closed.has(key))
      .map(([, invite]) => invite)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private has(key: string): boolean {
    return this.signalled.has(key) || this.onDht.has(key);
  }
}
