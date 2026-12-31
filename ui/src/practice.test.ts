import test from 'node:test';
import assert from 'node:assert/strict';
import { computerShot } from './computer';
import { randomFleet } from './holochain-client';
import { PracticeGame } from './practice';
import { askedTheme, matchFound } from './practice-page';
import {
  GRID_SIZE,
  TOTAL_SHIP_CELLS,
  formatCoordinate,
  isHit,
  shipCells,
  type BattleshipSignal,
  type ShipPlacement,
  type ShotRecord,
} from './types';

const NOW = { answerMs: 0, fireMs: 0 };
const cellsOf = (fleet: ShipPlacement[]): string[] =>
  fleet.flatMap((s) => shipCells(s)!.map((c) => formatCoordinate(c.row, c.col)));
const waterOf = (fleet: ShipPlacement[]): string[] => {
  const ships = new Set(cellsOf(fleet));
  return Array.from({ length: GRID_SIZE ** 2 }, (_, i) =>
    formatCoordinate(Math.floor(i / GRID_SIZE), i % GRID_SIZE),
  ).filter((c) => !ships.has(c));
};

/** A game whose signals can be awaited one by one. */
function table(computerFleet = randomFleet()) {
  const heard: BattleshipSignal[] = [];
  let wake = () => {};
  const game = new PracticeGame(
    (signal) => {
      heard.push(signal);
      wake();
    },
    NOW,
    computerFleet,
  );
  const next = async (): Promise<BattleshipSignal> => {
    while (heard.length === 0) await new Promise<void>((resolve) => (wake = resolve));
    return heard.shift()!;
  };
  return { game, next, computerFleet };
}

test('the computer never repeats a shot and always sinks the fleet', () => {
  for (let round = 0; round < 50; round++) {
    const fleet = randomFleet();
    const shots: Pick<ShotRecord, 'coordinate' | 'hit' | 'ship'>[] = [];
    while (shots.filter((s) => s.hit).length < TOTAL_SHIP_CELLS) {
      const coordinate = computerShot(shots);
      assert.match(coordinate, /^[A-J][0-9]$/);
      assert.ok(!shots.some((s) => s.coordinate === coordinate), `${coordinate} twice`);
      const ship = fleet.find((s) => cellsOf([s]).includes(coordinate))?.shipType ?? null;
      shots.push({ coordinate, hit: ship !== null, ship });
    }
  }
});

test('after a hit the computer follows the line of the ship', () => {
  const shots = [
    { coordinate: 'E4', hit: true, ship: 'cruiser' as const },
    { coordinate: 'E5', hit: true, ship: 'cruiser' as const },
    { coordinate: 'E6', hit: false, ship: null },
  ];
  assert.equal(computerShot(shots), 'E3');
});

test('a turn goes: player fires, computer answers, computer fires, board answers', async () => {
  const { game, next, computerFleet } = table();
  const mine = randomFleet();
  assert.equal((await game.getGameState()).status, 'waitingForBoards');
  await game.commitBoard();
  assert.equal((await game.getGameState()).currentTurn, game.me);

  const target = cellsOf(computerFleet)[0];
  await game.fireShot(game.gameHash, target);
  assert.equal((await game.getGameState()).hostShots[0].hit, null);
  await assert.rejects(game.fireShot(game.gameHash, 'A0'), /not your turn/);

  const answer = await next();
  assert.ok(answer.type === 'shotResultReceived' && answer.hit);
  const shot = await next();
  assert.ok(shot.type === 'shotFired');
  await game.answerShotWithBoard(shot.shotHash, mine);

  const state = await game.getGameState();
  assert.equal(state.currentTurn, game.me);
  const { row, col } = { row: shot.coordinate.charCodeAt(0) - 65, col: Number(shot.coordinate[1]) };
  assert.equal(state.guestShots[0].hit, isHit(mine, row, col));
  await assert.rejects(game.fireShot(game.gameHash, target), /already fired/);
});

/** Plays until the end, with the player firing at `targets` in order. */
async function playOut(targets: string[], t = table()) {
  const mine = randomFleet();
  await t.game.commitBoard();
  for (const target of targets) {
    await t.game.fireShot(t.game.gameHash, target);
    await t.next();
    if ((await t.game.getGameState()).endedBy) break;
    assert.deepEqual(await t.game.getReveals(), [], 'the fleet stays hidden during play');
    const shot = await t.next();
    assert.ok(shot.type === 'shotFired');
    await t.game.answerShotWithBoard(shot.shotHash, mine);
    if ((await t.game.getGameState()).endedBy) break;
  }
  return t.game.getGameState();
}

test('sinking the whole fleet wins, and shows where it was', async () => {
  const t = table();
  const state = await playOut(cellsOf(t.computerFleet), t);
  assert.equal(state.status, 'complete');
  assert.equal(state.endedBy, 'fleetSunk');
  assert.equal(state.winner, t.game.me);
  assert.deepEqual((await t.game.getReveals())[0].ships, t.computerFleet);
});

test('a player who only misses loses', async () => {
  const t = table();
  const state = await playOut(waterOf(t.computerFleet), t);
  assert.equal(state.endedBy, 'fleetSunk');
  assert.notEqual(state.winner, t.game.me);
});

test('the computer goes quiet once the player resigns or leaves', async () => {
  const signals: BattleshipSignal[] = [];
  const game = new PracticeGame((s) => signals.push(s), NOW);
  await game.commitBoard();
  await game.fireShot(game.gameHash, 'A0');
  await game.resignGame();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(signals.length, 0);
  const state = await game.getGameState();
  assert.equal(state.endedBy, 'resigned');
  assert.notEqual(state.hostShots[0].hit, null);
});

test('only a marked message counts as a match', () => {
  const found = { type: 'salvo-practice', event: 'match-found' };
  assert.deepEqual(matchFound({ ...found, opponent: ' Freya ' }), { opponent: 'Freya' });
  assert.deepEqual(matchFound({ ...found, opponent: 5 }), { opponent: null });
  assert.equal(matchFound({ event: 'match-found' }), undefined);
  assert.equal(matchFound(null), undefined);
  assert.equal(askedTheme({ type: 'salvo-practice', event: 'theme', theme: 'light' }), 'light');
  assert.equal(askedTheme({ type: 'salvo-practice', event: 'theme', theme: 'x' }), undefined);
});
