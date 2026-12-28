/**
 * Theme module — dark-first, light-equal, sticky per device.
 * See holochain-ui-design-brief.md §2.3.
 */

export type Theme = 'light' | 'dark';

const KEY = 'battleship:theme';

function initial(): Theme {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    /* private mode */
  }
  return typeof matchMedia === 'function' &&
    matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';
}

let current: Theme = initial();

function apply(t: Theme): void {
  document.documentElement.dataset.theme = t;
}

/** Call once before first render so there is no flash of the wrong theme. */
export function initTheme(): void {
  apply(current);
}

export function getTheme(): Theme {
  return current;
}

export function toggleTheme(): Theme {
  current = current === 'dark' ? 'light' : 'dark';
  apply(current);
  try {
    localStorage.setItem(KEY, current);
  } catch {
    /* ignore */
  }
  return current;
}
