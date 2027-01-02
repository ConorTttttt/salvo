import test from 'node:test';
import assert from 'node:assert/strict';
import { inGameHub, isOnline, matchResult, sortMembers, type PartyMember } from './game-hub';
import type { GameState } from './types';

const member = (name: string | undefined, online: boolean): PartyMember => ({
  agent: new Uint8Array(39),
  name,
  online,
});

test('outside Game Hub the game connects by itself', () => {
  assert.equal(inGameHub(), false);
});

test('members who can play now come first, and nameless ones last', () => {
  const sorted = sortMembers([
    member('zoe', false),
    member(undefined, true),
    member('Rowan', true),
    member('freya', true),
  ]);
  assert.deepEqual(
    sorted.map((m) => m.name),
    ['freya', 'Rowan', undefined, 'zoe'],
  );
});

test('a member is online only while the host keeps hearing from them', () => {
  const now = 1_000_000;
  assert.equal(isOnline(undefined, now), false);
  assert.equal(isOnline({ lastSeen: now - 10_000, status: 'online' }, now), true);
  assert.equal(isOnline({ lastSeen: now - 10_000, status: 'offline' }, now), false);
  assert.equal(isOnline({ lastSeen: now - 120_000, status: 'online' }, now), false);
});

const host = new Uint8Array(39).fill(1);
const guest = new Uint8Array(39).fill(2);
const game = (change: Partial<GameState>): GameState => ({
  gameHash: new Uint8Array(39).fill(3),
  host,
  guest,
  status: 'reveal',
  hostCommitted: true,
  guestCommitted: true,
  hostShots: [],
  guestShots: [],
  currentTurn: null,
  nextTurn: 0,
  winner: null,
  endedBy: null,
  turnLimitSecs: null,
  turnDeadline: null,
  revealDeadline: null,
  hostRevealed: false,
  guestRevealed: false,
  createdAt: 5_000_000,
  ...change,
});

test('a sunk fleet counts once the winner has opened their board', () => {
  const sunk = game({ winner: guest, endedBy: 'fleetSunk', hostRevealed: true });
  assert.equal(matchResult(sunk), undefined);
  const result = matchResult({ ...sunk, guestRevealed: true });
  assert.deepEqual(result?.players, [
    { agent: host, place: 2 },
    { agent: guest, place: 1 },
  ]);
  assert.equal(result?.startedAt, 5000);
});

test('a win by resignation counts once the winner has opened their board', () => {
  const resigned = game({ winner: host, endedBy: 'resigned', revealDeadline: 9_000_000 });
  assert.equal(matchResult(resigned), undefined);
  assert.ok(matchResult({ ...resigned, hostRevealed: true, revealDeadline: null }));
});

test('giving up before answering a shot counts at once, and a game without a winner never does', () => {
  assert.ok(matchResult(game({ winner: host, endedBy: 'resigned' })));
  assert.equal(matchResult(game({})), undefined);
  assert.equal(matchResult(game({ status: 'cancelled', endedBy: 'cancelled' })), undefined);
  assert.equal(matchResult(game({ endedBy: 'bothBrokeRules' })), undefined);
});
