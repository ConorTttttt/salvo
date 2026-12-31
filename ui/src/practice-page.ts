/**
 * Salvo's page opened with `?practice`, or built by `npm run build:practice` into
 * one HTML file: a practice game and nothing else.
 *
 * It needs no conductor, no installed game and no party. Game Hub shows it in a
 * frame to a player who is waiting for an opponent, and may remove the frame at
 * any moment. The frame may be sandboxed, where there is no storage. The two pages talk through window messages marked `salvo-practice`.
 */

import type { Theme } from './theme';

const TYPE = 'salvo-practice';

export type PracticeEvent =
  | { event: 'ready' | 'started' | 'exit' }
  | { event: 'finished'; won: boolean };

export function isPracticePage(): boolean {
  return (
    'practice' in document.documentElement.dataset ||
    new URLSearchParams(location.search).has('practice')
  );
}

export function isEmbedded(): boolean {
  return window.parent !== window;
}

/** Tells the page around this one. It says nothing private, so any parent may hear it. */
export function tellParent(event: PracticeEvent): void {
  if (isEmbedded()) window.parent.postMessage({ type: TYPE, ...event }, '*');
}

/** The opponent's name if this message says that a match was found, else undefined. */
export function matchFound(data: unknown): { opponent: string | null } | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { type, event, opponent } = data as Record<string, unknown>;
  if (type !== TYPE || event !== 'match-found') return undefined;
  return { opponent: typeof opponent === 'string' && opponent.trim() ? opponent.trim() : null };
}

/** The theme that this message asks for, if any. */
export function askedTheme(data: unknown): Theme | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { type, event, theme } = data as Record<string, unknown>;
  if (type !== TYPE || event !== 'theme') return undefined;
  return theme === 'light' || theme === 'dark' ? theme : undefined;
}

export function listenToParent(on: {
  match(opponent: string | null): void;
  theme(theme: Theme): void;
}): void {
  window.addEventListener('message', (event) => {
    if (!isEmbedded() || event.source !== window.parent) return;
    const match = matchFound(event.data);
    if (match) on.match(match.opponent);
    const theme = askedTheme(event.data);
    if (theme) on.theme(theme);
  });
}
