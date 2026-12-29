import test from 'node:test';
import assert from 'node:assert/strict';
import { inGameHub, isOnline, sortMembers, type PartyMember } from './game-hub';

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
