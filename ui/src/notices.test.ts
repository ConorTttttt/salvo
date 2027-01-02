import test from 'node:test';
import assert from 'node:assert/strict';
import { InviteInbox } from './notices';
import type { PendingInvite } from './types';

const invite = (n: number, host = 100): PendingInvite => ({
  gameHash: new Uint8Array(39).fill(n),
  host: new Uint8Array(39).fill(host),
  createdAt: n,
  turnLimitSecs: null,
});

test('a new invite is reported once', () => {
  const box = new InviteInbox();
  assert.equal(box.setFromDht([invite(1), invite(2)]).length, 2);
  assert.equal(box.setFromDht([invite(1), invite(2)]).length, 0);
  assert.deepEqual(box.list().map((i) => i.createdAt), [2, 1]);
});

test('accepted and dismissed invites do not come back', () => {
  const box = new InviteInbox();
  box.setFromDht([invite(1), invite(2)]);
  box.accepted(invite(1).gameHash);
  box.dismiss(invite(2).gameHash);
  assert.deepEqual(box.setFromDht([invite(1), invite(2)]), []);
  assert.deepEqual(box.list(), []);
});

test('one player is announced at most once a minute', () => {
  const box = new InviteInbox();
  assert.deepEqual(box.toAnnounce([invite(1), invite(2)], 0), [invite(1)]);
  assert.deepEqual(box.toAnnounce([invite(3), invite(4, 101)], 59_000), [invite(4, 101)]);
  assert.deepEqual(box.toAnnounce([invite(5)], 60_000), [invite(5)]);
});
