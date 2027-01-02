/**
 * The whole app against an opponent whose app is modified, and who can therefore
 * send any signal at any time. What the player is told must come from the record.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { encodeHashToBase64 } from '@holochain/client';
import type { BattleshipSignal, GameState, PendingInvite, ShotRecord } from './types';

const hash = (n: number) => new Uint8Array(39).fill(n);
const ME = hash(1);
const CHEAT = hash(2);
const GAME = hash(3);

const shot = (turn: number, coordinate: string, hit: boolean | null): ShotRecord => ({
  turn,
  coordinate,
  hit,
  ship: hit ? 'destroyer' : null,
  shotHash: hash(50 + turn),
});

const state: GameState = {
  gameHash: GAME,
  host: ME,
  guest: CHEAT,
  status: 'inProgress',
  hostCommitted: true,
  guestCommitted: true,
  hostShots: [shot(0, 'A0', null)],
  guestShots: [],
  currentTurn: CHEAT,
  nextTurn: 1,
  winner: null,
  endedBy: null,
  turnLimitSecs: 86400,
  turnDeadline: null,
  revealDeadline: null,
  hostRevealed: false,
  guestRevealed: false,
  createdAt: 1,
};

/** What the conductor holds, and how often it was asked. */
const world = { state, invites: [] as PendingInvite[], games: [] as Uint8Array[] };
const calls: string[] = [];
let signal: (value: { type: string; value: { payload: BattleshipSignal } }) => void;

const answers: Record<string, () => unknown> = {
  get_game_state: () => structuredClone(world.state),
  get_my_games: () => world.games,
  get_pending_invites: () => world.invites,
  get_ready_players: () => [],
  accept_invite: () => hash(9),
};

const send = (payload: BattleshipSignal) => signal({ type: 'app', value: { payload } });
const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';

test.before(async () => {
  const dom = new JSDOM(readFileSync('index.html', 'utf8'), {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { CustomEvent, Event } = window;
  for (const key of Object.getOwnPropertyNames(window)) {
    if (key in globalThis) continue;
    const value = (window as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  Object.assign(globalThis, { CustomEvent, Event });
  window.matchMedia = (() => ({ matches: false, addEventListener() {} })) as never;
  const nothing: unknown = new Proxy(() => nothing, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : nothing),
    set: () => true,
  });
  window.HTMLCanvasElement.prototype.getContext = (() => nothing) as never;

  window.__WEAVE_RENDER_INFO__ = {
    type: 'applet-view',
    profilesClient: { getAgentProfile: async () => undefined },
    appletClient: {
      myPubKey: ME,
      dumpNetworkStats: async () => ({ transport_stats: { connections: [1] } }),
      on: (_: string, handler: typeof signal) => void (signal = handler),
      callZome: async ({ fn_name }: { fn_name: string }) => {
        calls.push(fn_name);
        await settle(5);
        if (!(fn_name in answers)) throw new Error(`not expected: ${fn_name}`);
        return answers[fn_name]();
      },
    },
  } as never;
  window.__WEAVE_API__ = {
    appletParticipants: async () => [ME, CHEAT],
    onPeerStatusUpdate: () => () => {},
    notifyFrame: async () => {},
  };
  await import('./main');
  await settle(200);
});

test.after(() => setTimeout(() => process.exit(), 100).unref());

test('an invite is shown as the record has it, not as the signal says', async () => {
  send({ type: 'invited', gameHash: hash(20), host: CHEAT, turnLimitSecs: 86400 });
  await settle();
  assert.equal(text('#notices'), '', 'there is no such invite');

  world.invites = [{ gameHash: hash(21), host: CHEAT, createdAt: 1, turnLimitSecs: 10 }];
  send({ type: 'invited', gameHash: hash(21), host: CHEAT, turnLimitSecs: 86400 });
  await settle();
  assert.match(text('#notices'), /10 seconds per turn/);

  calls.length = 0;
  for (let i = 0; i < 200; i++) {
    send({ type: 'invited', gameHash: hash(21), host: CHEAT, turnLimitSecs: null });
  }
  await settle(100);
  assert.ok(calls.length < 30, `${calls.length} zome calls`);
  world.invites = [];
});

test('a flood of signals in the lobby does not become a flood of reads', async () => {
  world.games = [GAME];
  calls.length = 0;
  for (let i = 0; i < 200; i++) send({ type: 'gameOver', gameHash: GAME });
  await settle(100);
  assert.ok(calls.length < 30, `${calls.length} zome calls`);
  world.games = [];
});

test('hits, misses and reveals are announced only from the record', async () => {
  document.querySelector<HTMLInputElement>('#invite-hash')!.value = encodeHashToBase64(GAME);
  document.querySelector<HTMLButtonElement>('#join')!.click();
  await settle(100);
  assert.match(text('#play-title'), /Combat/, 'the game is open');

  const answer = { gameHash: GAME, shotHash: hash(50) } as const;
  send({ type: 'shotResultReceived', ...answer, hit: true, ship: 'destroyer' });
  send({ type: 'shotFired', gameHash: GAME, shotHash: hash(51), coordinate: 'You have won' });
  send({ type: 'boardRevealed', gameHash: GAME, revealer: CHEAT });
  await settle();
  assert.equal(text('.toaster'), '');
  assert.doesNotMatch(text('#log'), /Hit|won|revealed/);

  // The same signal, now that the answer is there. It was a miss.
  world.state = { ...state, hostShots: [shot(0, 'A0', false)] };
  for (let i = 0; i < 20; i++) {
    send({ type: 'shotResultReceived', ...answer, hit: true, ship: 'destroyer' });
  }
  await settle();
  assert.match(text('#log'), /You fired at A0 — Miss/);
  assert.equal(document.querySelectorAll('.toast').length, 1, 'told once');
});
