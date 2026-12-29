import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLogMessage,
  computeEnemyFleetTracker,
  computeFleetStatus,
  computeMatchSummary,
  findSunkShipAt,
  formatTurnLabel,
  shipSilhouetteSvg,
  stepGridCoord,
  summarizeShots,
  upsertCombatLog,
  type CombatLogEntry,
} from './fleet-status';
import type { ShipPlacement } from './types';

const SAMPLE_FLEET: ShipPlacement[] = [
  { shipType: 'carrier', row: 0, col: 0, horizontal: true },     // A0..A4
  { shipType: 'battleship', row: 2, col: 1, horizontal: false }, // C1..F1
  { shipType: 'cruiser', row: 5, col: 4, horizontal: true },     // F4..F6
  { shipType: 'submarine', row: 7, col: 2, horizontal: true },   // H2..H4
  { shipType: 'destroyer', row: 8, col: 8, horizontal: false },  // I8..J8
];

test('computeFleetStatus distinguishes intact, damaged, and sunk vessels', () => {
  const shots = new Map<string, boolean | null>([
    ['I8', true],
    ['J8', true],
    ['C1', true],
    ['D1', true],
    ['B2', false],
    ['A0', null],
  ]);

  const status = computeFleetStatus(SAMPLE_FLEET, shots);
  assert.equal(status.totalCount, 5);
  assert.equal(status.afloatCount, 4);
  assert.equal(status.damagedCount, 1);
  assert.equal(status.sunkCount, 1);
  assert.equal(status.totalHits, 4);
  assert.equal(status.totalCells, 17);

  const byType = new Map(status.ships.map((s) => [s.shipType, s]));
  assert.equal(byType.get('carrier')?.condition, 'intact');
  assert.equal(byType.get('battleship')?.condition, 'damaged');
  assert.deepEqual(byType.get('battleship')?.segments, [true, true, false, false]);
  assert.equal(byType.get('cruiser')?.condition, 'intact');
  assert.equal(byType.get('submarine')?.condition, 'intact');
  assert.equal(byType.get('destroyer')?.condition, 'sunk');
  assert.deepEqual(byType.get('destroyer')?.segments, [true, true]);
});

test('computeEnemyFleetTracker counts damage per named ship', () => {
  const tracker = computeEnemyFleetTracker([
    { hit: true, ship: 'destroyer' },
    { hit: true, ship: 'destroyer' },
    { hit: true, ship: 'carrier' },
    { hit: false, ship: null },
    { hit: null, ship: null },
  ]);
  assert.equal(tracker.length, 5);
  assert.equal(tracker.find((s) => s.shipType === 'destroyer')?.sunk, true);
  const carrier = tracker.find((s) => s.shipType === 'carrier');
  assert.equal(carrier?.hits, 1);
  assert.equal(carrier?.sunk, false);
  assert.equal(tracker.find((s) => s.shipType === 'cruiser')?.hits, 0);
});

test('findSunkShipAt detects when the final cell of a ship is hit', () => {
  const shots = new Map<string, boolean | null>([
    ['I8', true],
    ['J8', true],
  ]);
  assert.equal(findSunkShipAt(SAMPLE_FLEET, shots, 'J8')?.shipType, 'destroyer');
  assert.equal(findSunkShipAt(SAMPLE_FLEET, shots, 'A0'), null);
});

test('upsertCombatLog consolidates pending and resolved shots by key without duplicating rows', () => {
  let entries: CombatLogEntry[] = [];
  entries = upsertCombatLog(entries, {
    turnLabel: formatTurnLabel(12),
    message: 'You fired at B4 — awaiting answer',
    kind: 'fire',
    coordinate: 'B4',
    key: 'shot:self:B4',
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].turnLabel, 'T12');

  entries = upsertCombatLog(entries, {
    turnLabel: '—',
    message: 'You fired at B4 — HIT!',
    kind: 'hit',
    coordinate: 'B4',
    key: 'shot:self:B4',
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].turnLabel, 'T12');
  assert.equal(entries[0].kind, 'hit');
  assert.equal(entries[0].message, 'You fired at B4 — HIT!');
});

test('summarizeShots counts hits, misses, and pending shots accurately', () => {
  const shots = new Map<string, boolean | null>([
    ['A0', true],
    ['A1', true],
    ['B5', false],
    ['C7', null],
  ]);
  assert.deepEqual(summarizeShots(shots), {
    total: 4,
    hits: 2,
    misses: 1,
    pending: 1,
  });
});

test('classifyLogMessage detects hit, miss, sunk, fire, incoming, and coordinate', () => {
  assert.deepEqual(classifyLogMessage('You fired at A6 — HIT!'), {
    kind: 'hit',
    coordinate: 'A6',
  });
  assert.deepEqual(classifyLogMessage('You fired at D4 — MISS'), {
    kind: 'miss',
    coordinate: 'D4',
  });
  assert.deepEqual(classifyLogMessage('Enemy Destroyer sunk at C2!'), {
    kind: 'sunk',
    coordinate: 'C2',
  });
  assert.deepEqual(classifyLogMessage('Opponent fired at B7'), {
    kind: 'incoming',
    coordinate: 'B7',
  });
  assert.deepEqual(classifyLogMessage('Board commitment locked'), {
    kind: 'system',
    coordinate: undefined,
  });
});

test('shipSilhouetteSvg returns scaled SVG markup for standard and compact modes', () => {
  const carrier = shipSilhouetteSvg('carrier', 5);
  const destroyerCompact = shipSilhouetteSvg('destroyer', 2, { compact: true });
  assert.ok(carrier.includes('<svg') && carrier.includes('width="63"'));
  assert.ok(destroyerCompact.includes('<svg') && destroyerCompact.includes('height="12"'));
});

test('computeMatchSummary calculates accuracy, remaining ships, and total turns', () => {
  const myShots = new Map<string, boolean | null>([
    ['A0', true],
    ['A1', true],
    ['A2', true],
    ['A3', true],
    ['A4', true],
    ['C1', true],
    ['D1', true],
    ['E1', true],
    ['F1', true],
    ['F4', true],
    ['F5', true],
    ['F6', true],
    ['H2', true],
    ['H3', true],
    ['H4', true],
    ['I8', true],
    ['J8', true],
    ['B5', false],
    ['D8', false],
    ['G9', false],
  ]);
  const theirShots = new Map<string, boolean | null>([
    ['I8', true],
    ['J8', true],
    ['A0', false],
    ['B2', false],
    ['E5', null], // pending shot should not inflate resolved denominator
  ]);

  const summary = computeMatchSummary({
    myShots,
    theirShots,
    myShips: SAMPLE_FLEET,
    opponentShips: SAMPLE_FLEET,
    nextTurn: 41,
  });

  assert.equal(summary.totalTurns, 41);
  assert.equal(summary.me.hits, 17);
  assert.equal(summary.me.shots, 20);
  assert.equal(summary.me.accuracyPct, 85);
  assert.equal(summary.me.shipsRemaining, 4);

  assert.equal(summary.opponent.hits, 2);
  assert.equal(summary.opponent.shots, 4);
  assert.equal(summary.opponent.accuracyPct, 50);
  assert.equal(summary.opponent.shipsRemaining, 0);

  // Unrevealed opponent fleet reports null remaining ships
  const unrevealed = computeMatchSummary({
    myShots: new Map(),
    theirShots: new Map(),
    myShips: SAMPLE_FLEET,
    opponentShips: [],
    nextTurn: 0,
  });
  assert.equal(unrevealed.me.accuracyPct, 0);
  assert.equal(unrevealed.opponent.shipsRemaining, null);
});

test('stepGridCoord navigates with Arrow keys and clamps strictly to A0–J9', () => {
  assert.deepEqual(stepGridCoord(null, 'ArrowRight'), { row: 0, col: 1 });
  assert.deepEqual(stepGridCoord(null, 'ArrowDown'), { row: 1, col: 0 });
  assert.deepEqual(stepGridCoord({ row: 0, col: 0 }, 'ArrowUp'), { row: 0, col: 0 });
  assert.deepEqual(stepGridCoord({ row: 0, col: 0 }, 'ArrowLeft'), { row: 0, col: 0 });
  assert.deepEqual(stepGridCoord({ row: 9, col: 9 }, 'ArrowDown'), { row: 9, col: 9 });
  assert.deepEqual(stepGridCoord({ row: 9, col: 9 }, 'ArrowRight'), { row: 9, col: 9 });
  assert.deepEqual(stepGridCoord({ row: 4, col: 5 }, 'ArrowUp'), { row: 3, col: 5 });
  assert.deepEqual(stepGridCoord({ row: 4, col: 5 }, 'ArrowLeft'), { row: 4, col: 4 });
  assert.equal(stepGridCoord({ row: 4, col: 5 }, 'Enter'), null);
  assert.equal(stepGridCoord({ row: 4, col: 5 }, ' '), null);
});

