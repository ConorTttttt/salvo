/**
 * Open invites addressed to this player.
 *
 * They come from `get_pending_invites`, which reads the DHT and limits how many
 * there can be, as anyone can invite anyone. The `invited` signal only says that it
 * is time to look: whoever sends it can name any game and any time limit. An invite
 * stays until it is accepted or dismissed. Dismissals are local to this device.
 */

import { encodeHashToBase64, type ActionHash } from '@holochain/client';
import type { PendingInvite } from './types';

const DISMISSED_KEY = 'battleship:dismissedInvites';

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
  private onDht = new Map<string, PendingInvite>();
  private closed = readDismissed();
  private announcedAt = new Map<string, number>();

  /** Replace the DHT's view. Returns the invites not known about before. */
  setFromDht(invites: PendingInvite[]): PendingInvite[] {
    const next = new Map(invites.map((i) => [encodeHashToBase64(i.gameHash), i]));
    const fresh = [...next]
      .filter(([key]) => !this.onDht.has(key) && !this.closed.has(key))
      .map(([, invite]) => invite);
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
    return [...this.onDht]
      .filter(([key]) => !this.closed.has(key))
      .map(([, invite]) => invite)
      .sort((a, b) => b.createdAt - a.createdAt);
  }
}
