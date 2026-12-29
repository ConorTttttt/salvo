import test from 'node:test';
import assert from 'node:assert/strict';
import { InviteInbox } from './notices';
import type { PendingInvite } from './types';

const invite = (n: number): PendingInvite => ({
  gameHash: new Uint8Array(39).fill(n),
  host: new Uint8Array(39).fill(100),
  createdAt: n,
  turnLimitSecs: null,
});

test('an invite heard by signal and then found on the DHT is one invite', () => {
  const box = new InviteInbox();
  assert.equal(box.addSignalled(invite(1)), true);
  assert.equal(box.addSignalled(invite(1)), false);
  assert.deepEqual(box.setFromDht([invite(1)]), []);
  assert.equal(box.list().length, 1);
});

test('an invite whose signal was lost is still reported, once', () => {
  const box = new InviteInbox();
  assert.equal(box.setFromDht([invite(1), invite(2)]).length, 2);
  assert.equal(box.setFromDht([invite(1), invite(2)]).length, 0);
  assert.deepEqual(box.list().map((i) => i.createdAt), [2, 1]);
});

test('a signalled invite survives a DHT read that does not have it yet', () => {
  const box = new InviteInbox();
  box.addSignalled(invite(1));
  box.setFromDht([]);
  assert.equal(box.list().length, 1);
});

test('accepted and dismissed invites do not come back', () => {
  const box = new InviteInbox();
  box.setFromDht([invite(1), invite(2)]);
  box.accepted(invite(1).gameHash);
  box.dismiss(invite(2).gameHash);
  assert.deepEqual(box.setFromDht([invite(1), invite(2)]), []);
  assert.deepEqual(box.list(), []);
});
