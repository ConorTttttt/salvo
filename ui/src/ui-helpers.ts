/**
 * DOM factories for the house-style agent/hash affordances.
 * See holochain-ui-design-brief.md §5.1–5.2, §4.2.
 */

import { encodeHashToBase64, type AgentPubKey } from '@holochain/client';
import { identiconSvg } from './identicon';
import { toast } from './toast';

/** `head` chars + `…` + last 4, base64, monospace. */
export function shortHash(hash: Uint8Array, head = 6): string {
  const b64 = encodeHashToBase64(hash);
  return `${b64.slice(0, head)}…${b64.slice(-4)}`;
}

function identiconEl(seed: Uint8Array, size: number): HTMLElement {
  const span = document.createElement('span');
  span.className = 'identicon';
  span.style.width = `${size}px`;
  span.style.height = `${size}px`;
  span.innerHTML = identiconSvg(seed, size);
  return span;
}

/**
 * identicon + short label, one control. `self` renders the label as "you".
 * Clicking copies the full base64 key and toasts.
 */
export function agentBadge(
  key: AgentPubKey,
  opts: { self?: boolean; size?: number; name?: string | null } = {},
): HTMLButtonElement {
  const { self = false, size = 20, name = null } = opts;
  const b64 = encodeHashToBase64(key);
  const btn = document.createElement('button');
  btn.className = 'agent';
  btn.type = 'button';
  btn.title = self ? 'Copy your key' : `${b64}\n(click to copy)`;
  btn.appendChild(identiconEl(key, size));
  const label = document.createElement('span');
  const display = self ? 'you' : (name ?? shortHash(key, 6));
  label.className = name && !self ? '' : 'mono';
  label.textContent = display;
  btn.appendChild(label);
  btn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(b64);
    toast('agent key copied', 'success');
  });
  return btn;
}

/** A clickable chip: mono short value + copy glyph; click copies the full value. */
export function copyChip(full: string, label?: string): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'chip mono';
  btn.type = 'button';
  btn.title = 'Copy';
  btn.textContent = label ?? `${full.slice(0, 10)}…${full.slice(-4)}`;
  const glyph = document.createElement('span');
  glyph.textContent = '⧉';
  glyph.setAttribute('aria-hidden', 'true');
  btn.appendChild(glyph);
  btn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(full);
    toast('copied', 'success');
  });
  return btn;
}

/** A status pill element. */
export function pill(
  text: string,
  tone?: 'ok' | 'warn' | 'danger' | 'accent' | 'cyan',
): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = tone ? `pill ${tone}` : 'pill';
  el.textContent = text;
  return el;
}

const UNITS: Array<[string, number]> = [
  ['d', 86400],
  ['h', 3600],
  ['m', 60],
  ['s', 1],
];

/** Compact relative time, e.g. "3m ago", "just now". */
export function relativeTime(from: number, now = Date.now()): string {
  const secs = Math.max(0, Math.round((now - from) / 1000));
  if (secs < 5) return 'just now';
  for (const [suffix, size] of UNITS) {
    if (secs >= size) return `${Math.floor(secs / size)}${suffix} ago`;
  }
  return 'just now';
}


/**
 * A ★ toggle that saves/removes an agent as a local friend. Prompts for a
 * nickname on add. Calls `onChange` after either so the caller can re-render.
 */
export function friendStar(
  key: AgentPubKey,
  deps: {
    isFriend: (k: AgentPubKey) => boolean;
    setFriend: (k: AgentPubKey, name: string) => void;
    removeFriend: (k: AgentPubKey) => void;
    friendName: (k: AgentPubKey) => string | null;
  },
  onChange: () => void,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'ghost tiny star';
  btn.type = 'button';
  const paint = () => {
    const on = deps.isFriend(key);
    btn.textContent = on ? '★' : '☆';
    btn.title = on ? `Saved as "${deps.friendName(key)}" — click to remove` : 'Save as friend';
    btn.classList.toggle('on', on);
  };
  btn.addEventListener('click', () => {
    if (deps.isFriend(key)) {
      deps.removeFriend(key);
    } else {
      const name = prompt('Name this friend:', deps.friendName(key) ?? '');
      if (name === null) return;
      deps.setFriend(key, name);
    }
    paint();
    onChange();
  });
  paint();
  return btn;
}
