/**
 * Theme module — dark-first, light-equal, sticky per device.
 * See holochain-ui-design-brief.md §2.3.
 */

export type Theme = 'light' | 'dark';

const KEY = 'battleship:theme';

/** The theme the player chose with the button, if any. */
function picked(): Theme | null {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    /* private mode */
  }
  return null;
}

function initial(): Theme {
  const stored = picked();
  if (stored) return stored;
  const asked = new URLSearchParams(location.search).get('theme');
  if (asked === 'light' || asked === 'dark') return asked;
  return typeof matchMedia === 'function' &&
    matchMedia('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';
}

let current: Theme = initial();

/**
 * In Game Hub, take the light or dark setting of the host and follow its
 * changes, until the player picks a theme with the button in the game.
 */
export function followHostTheme(onChange: () => void): void {
  const root = document.documentElement;
  const update = (): void => {
    const host = root.dataset.weaveColorScheme;
    if (picked() || (host !== 'light' && host !== 'dark') || host === current) return;
    current = host;
    apply(current);
    onChange();
  };
  update();
  new MutationObserver(update).observe(root, {
    attributeFilter: ['data-weave-color-scheme'],
  });
}

function apply(t: Theme): void {
  document.documentElement.dataset.theme = t;
}

/** Take the theme of the page around this one, without remembering it as the player's choice. */
export function useTheme(t: Theme): void {
  current = t;
  apply(t);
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
