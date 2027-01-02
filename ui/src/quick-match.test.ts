import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHashFromBase64, encodeHashToBase64 } from '@holochain/client';
import { QuickMatchPlayer, type QuickMatchDeps, type QuickMatchTask } from './quick-match';
import type { GameState, PendingInvite } from './types';

const hash = (n: number) => new Uint8Array(39).fill(n);
const OPPONENT = hash(1);
const STRANGER = hash(2);
const invite = (host: Uint8Array, gameHash: Uint8Array): PendingInvite => ({
  host,
  gameHash,
  createdAt: 0,
  turnLimitSecs: 120,
});

function player(task: QuickMatchTask | null, over: Partial<QuickMatchDeps> = {}) {
  const log: string[] = [];
  const world = {
    task,
    log,
    invites: [] as PendingInvite[],
    ended: false,
    saved: {} as Record<number, string>,
    asked: [] as number[],
  };
  let opened = 10;
  const deps: QuickMatchDeps = {
    ask: async (finished) => (world.asked.push(finished), world.task),
    open: async () => (log.push('open'), hash(opened++)),
    invites: async () => world.invites,
    join: async (h) => (log.push(`join ${h[0]}`), true),
    show: async (h) => void log.push(`show ${h[0]}`),
    state: async () => ({ endedBy: world.ended ? 'resigned' : null, status: 'inProgress' }) as GameState,
    load: () => ({ ...world.saved }),
    save: (games) => (world.saved = { ...games }),
    decode: decodeHashFromBase64,
    ...over,
  };
  return { world, make: () => new QuickMatchPlayer(deps) };
}

test('does nothing in an ordinary party', async () => {
  const { world, make } = player(null);
  await make().tick();
  assert.deepEqual(world.log, []);
});

test('the first player opens one game per round, also after a reload', async () => {
  const { world, make } = player({ round: 1, first: true, opponent: OPPONENT });
  const quick = make();
  await quick.tick();
  await quick.tick();
  await quick.tick();
  assert.deepEqual(world.log, ['open', 'show 10']);
  await make().tick();
  assert.deepEqual(world.log, ['open', 'show 10', 'show 10']);
});

test('the other player joins the game of the opponent, and no other', async () => {
  const { world, make } = player({ round: 1, first: false, opponent: OPPONENT });
  const quick = make();
  world.invites = [invite(STRANGER, hash(20))];
  await quick.tick();
  assert.deepEqual(world.log, []);
  world.invites.push(invite(OPPONENT, hash(21)));
  await quick.tick();
  await quick.tick();
  assert.deepEqual(world.log, ['join 21']);
});

test('does not join a game with another time limit than an arranged match has', async () => {
  const { world, make } = player({ round: 1, first: false, opponent: OPPONENT });
  const quick = make();
  world.invites = [
    { ...invite(OPPONENT, hash(21)), turnLimitSecs: 10 },
    { ...invite(OPPONENT, hash(22)), turnLimitSecs: null },
  ];
  await quick.tick();
  assert.deepEqual(world.log, [], 'nobody asked the player whether that is all right');
  world.invites.push(invite(OPPONENT, hash(23)));
  await quick.tick();
  assert.deepEqual(world.log, ['join 23']);
});

test('joins again if it did not work', async () => {
  let works = false;
  const { world, make } = player(
    { round: 1, first: false, opponent: OPPONENT },
    { join: async () => works },
  );
  world.invites = [invite(OPPONENT, hash(21))];
  const quick = make();
  await quick.tick();
  assert.deepEqual(world.saved, {});
  works = true;
  await quick.tick();
  assert.deepEqual(world.saved, { 1: encodeHashToBase64(hash(21)) });
});

test('tells the host when a round ended, and plays the next one that it names', async () => {
  const { world, make } = player({ round: 1, first: true, opponent: OPPONENT });
  const quick = make();
  await quick.tick();
  await quick.tick();
  world.ended = true;
  await quick.tick();
  await quick.tick();
  assert.deepEqual(world.asked, [0, 0, 0, 1]);
  world.ended = false;
  world.task = { round: 2, first: false, opponent: OPPONENT };
  world.invites = [invite(OPPONENT, hash(10)), invite(OPPONENT, hash(30))];
  await quick.tick();
  assert.equal(world.log.at(-1), 'join 30');
});

test('a slow step is not done twice', async () => {
  let finish = () => {};
  const { world, make } = player(
    { round: 1, first: true, opponent: OPPONENT },
    { open: () => (world.log.push('open'), new Promise((r) => (finish = () => r(hash(10))))) },
  );
  const quick = make();
  const slow = quick.tick();
  await quick.tick();
  finish();
  await slow;
  assert.deepEqual(world.log, ['open']);
});
