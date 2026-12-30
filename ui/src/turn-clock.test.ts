import test from 'node:test';
import assert from 'node:assert/strict';
import { clockView, formatLimit, formatRemaining } from './turn-clock';

const NOW = 1_700_000_000_000;
const inMs = (ms: number) => (NOW + ms) * 1000;

test('limits and countdowns read naturally', () => {
  assert.equal(formatLimit(60), '1 minute per turn');
  assert.equal(formatLimit(900), '15 minutes per turn');
  assert.equal(formatLimit(86400), '1 day per turn');
  assert.equal(formatLimit(45), '45 seconds per turn');
  assert.equal(formatLimit(null), 'No time limit');
  assert.equal(formatRemaining(9_000), '0:09');
  assert.equal(formatRemaining(270_000), '4:30');
  assert.equal(formatRemaining(86_340_000), '23h 59m');
  assert.equal(formatRemaining(7 * 86_400_000 - 1000), '6d 23h');
  assert.equal(formatRemaining(-5), '0:00');
});

test('only the waiting player claims, and only after the grace period', () => {
  const at = (ms: number, mine: boolean) =>
    clockView({ turnDeadline: inMs(ms), revealDeadline: null }, mine, false, NOW)!;
  assert.equal(at(1000, false).claimTurn, false);
  assert.equal(at(-3000, false).claimTurn, false);
  assert.equal(at(-6000, false).claimTurn, true);
  assert.equal(at(-6000, true).claimTurn, false);
  assert.equal(at(10_000, true).urgent, true);
});

test('only the loser can claim an overdue reveal', () => {
  const at = (won: boolean) =>
    clockView({ turnDeadline: null, revealDeadline: inMs(-7000) }, false, won, NOW)!;
  assert.equal(at(false).claimReveal, true);
  assert.equal(at(true).claimReveal, false);
  assert.equal(clockView({ turnDeadline: null, revealDeadline: null }, true, false, NOW), null);
});
