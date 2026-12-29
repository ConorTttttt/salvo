/**
 * Local friends list — per device, `localStorage` only, no zome involvement.
 * A map of base64 agent key → nickname. See holochain-ui-design-brief.md
 * §5.1 (local-only nicknames) and §5.8 (per-device preference sets).
 */

import { encodeHashToBase64, type AgentPubKey } from '@holochain/client';
import { partyName } from './game-hub';

const KEY = 'battleship:friends';

type Book = Record<string, string>;

function read(): Book {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return parsed && typeof parsed === 'object' ? (parsed as Book) : {};
  } catch {
    return {};
  }
}

function write(book: Book): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(book));
  } catch {
    /* private mode — friends just won't persist */
  }
}

function b64(key: AgentPubKey | string): string {
  return typeof key === 'string' ? key : encodeHashToBase64(key);
}

/** All friends, as `[keyBase64, name]` pairs, name-sorted. */
export function listFriends(): Array<[string, string]> {
  return Object.entries(read()).sort((a, b) =>
    a[1].localeCompare(b[1], undefined, { sensitivity: 'base' }),
  );
}

/** The nickname saved here, else the name they use in the party. */
export function friendName(key: AgentPubKey | string): string | null {
  return read()[b64(key)] ?? partyName(b64(key));
}

export function isFriend(key: AgentPubKey | string): boolean {
  return b64(key) in read();
}

export function setFriend(key: AgentPubKey | string, name: string): void {
  const book = read();
  book[b64(key)] = name.trim() || 'friend';
  write(book);
}

export function removeFriend(key: AgentPubKey | string): void {
  const book = read();
  delete book[b64(key)];
  write(book);
}
