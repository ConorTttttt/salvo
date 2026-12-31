/**
 * The computer's side of a practice game: which cell to fire at next.
 *
 * It knows only what a player across the table would know - its own shots and
 * the answers to them - so it cannot peek at the fleet it is hunting.
 */

import {
  FLEET,
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  type ShipType,
  type ShotRecord,
} from './types';

type Shots = ReadonlyArray<Pick<ShotRecord, 'coordinate' | 'hit' | 'ship'>>;

/** Every place where `type` can still be, as lists of cells, given the answers so far. */
function possiblePlaces(type: ShipType, shots: Shots): string[][] {
  const hits = shots.filter((s) => s.ship === type).map((s) => s.coordinate);
  const elsewhere = new Set(shots.filter((s) => s.ship !== type).map((s) => s.coordinate));
  const places: string[][] = [];
  for (let row = 0; row < GRID_SIZE; row++) {
    for (let col = 0; col < GRID_SIZE; col++) {
      for (const horizontal of [true, false]) {
        const cells = shipCells({ shipType: type, row, col, horizontal })?.map((c) =>
          formatCoordinate(c.row, c.col),
        );
        if (!cells || cells.some((c) => elsewhere.has(c))) continue;
        if (hits.every((h) => cells.includes(h))) places.push(cells);
      }
    }
  }
  return places;
}

function pick(cells: string[], random: () => number): string {
  return cells[Math.floor(random() * cells.length)];
}

/**
 * Finishes off a ship it has hit, trying the likeliest cell first. Otherwise it
 * searches at random, where a ship that is still afloat could be. It does not work
 * out the best search, so that a new player has a fair chance.
 */
export function computerShot(shots: Shots, random: () => number = Math.random): string {
  const fired = new Set(shots.map((s) => s.coordinate));
  const afloat = FLEET.filter(
    ({ type, size }) => shots.filter((s) => s.ship === type).length < size,
  );

  const damaged = afloat.find(({ type }) => shots.some((s) => s.ship === type));
  if (damaged) {
    const counts = new Map<string, number>();
    for (const cell of possiblePlaces(damaged.type, shots).flat()) {
      if (!fired.has(cell)) counts.set(cell, (counts.get(cell) ?? 0) + 1);
    }
    const most = Math.max(...counts.values());
    return pick([...counts].filter(([, n]) => n === most).map(([cell]) => cell), random);
  }

  const open = new Set(afloat.flatMap(({ type }) => possiblePlaces(type, shots).flat()));
  return pick([...open], random);
}
