/** Time limits and endings, as words. Pure, so it can be tested without a DOM. */

import type { EndReason, GameState } from './types';

/**
 * Offered when inviting, in seconds. "No limit" is not on offer, because a losing
 * player could then stop answering and the game would never have a result. An
 * older version can still send such an invite.
 */
export const TURN_LIMITS: ReadonlyArray<number> = [
  60, 120, 300, 900, 3600, 86400, 604800,
];
export const DEFAULT_TURN_LIMIT = 86400;
export const LONGEST_TURN_LIMIT = 604800;

/**
 * How long after the deadline to claim. The zome waits 5 seconds, so that a
 * move played at the last moment can arrive; one more avoids a refused call.
 */
export const CLAIM_AFTER_MS = 6000;

/** "2 minutes per turn" */
export function formatLimit(secs: number | null): string {
  if (secs === null) return 'No time limit';
  const [n, unit] =
    secs % 86400 === 0
      ? [secs / 86400, 'day']
      : secs % 3600 === 0
        ? [secs / 3600, 'hour']
        : secs % 60 === 0
          ? [secs / 60, 'minute']
          : [secs, 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'} per turn`;
}

/** "0:09", "4:30", "23h 59m", "6d 23h" */
export function formatRemaining(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  if (secs >= 2 * 86400) {
    return `${Math.floor(secs / 86400)}d ${Math.floor((secs % 86400) / 3600)}h`;
  }
  if (secs >= 3600) {
    return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
  }
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
}

export interface ClockView {
  text: string;
  urgent: boolean;
  /** The opponent is out of time to move: claim now. */
  claimTurn: boolean;
  /** The winner is out of time to reveal: offer to claim. */
  claimReveal: boolean;
}

/** What the clock says to one player, or null if no clock is running. */
export function clockView(
  state: Pick<GameState, 'turnDeadline' | 'revealDeadline'>,
  myTurn: boolean,
  iWon: boolean,
  nowMs: number,
): ClockView | null {
  const micros = state.turnDeadline ?? state.revealDeadline;
  if (micros === null) return null;
  const left = micros / 1000 - nowMs;
  const lapsed = left <= -CLAIM_AFTER_MS;

  if (state.turnDeadline !== null) {
    return {
      text: myTurn
        ? left > 0
          ? `Your time ${formatRemaining(left)}`
          : 'Out of time — move now'
        : left > 0
          ? `Their time ${formatRemaining(left)}`
          : 'Their time is up',
      urgent: myTurn && left < 15_000,
      claimTurn: !myTurn && lapsed,
      claimReveal: false,
    };
  }
  return {
    text: iWon
      ? `Reveal within ${formatRemaining(left)}`
      : left > 0
        ? `Winner must reveal within ${formatRemaining(left)}`
        : 'Winner did not reveal in time',
    urgent: iWon,
    claimTurn: false,
    claimReveal: !iWon && lapsed,
  };
}

/** How a finished game ended, from one player's side. */
export function endingText(reason: EndReason, iWon: boolean): string {
  switch (reason) {
    case 'fleetSunk':
      return iWon ? 'Victory' : 'Defeat';
    case 'resigned':
      return iWon ? 'Victory — opponent resigned' : 'Defeat — you resigned';
    case 'turnTimeout':
      return iWon ? 'Victory — opponent ran out of time' : 'Defeat — you ran out of time';
    case 'revealTimeout':
      return iWon
        ? 'Victory — opponent never revealed their board'
        : 'Defeat — your board was not revealed in time';
    case 'ruleBroken':
      return iWon ? 'Victory — opponent broke the rules' : 'Defeat — you broke the rules';
    case 'bothBrokeRules':
      return 'No winner — both players broke the rules';
    case 'cancelled':
      return 'Game cancelled';
  }
}
