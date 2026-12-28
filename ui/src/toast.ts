/**
 * Minimal toaster — bottom-right stack, auto-dismiss, optional action.
 * See holochain-ui-design-brief.md §4.6. Toasts report outcomes; the Log
 * panel is the persistent record.
 */

type Kind = 'info' | 'success' | 'error';

let root: HTMLElement | null = null;

function mount(): HTMLElement {
  if (root) return root;
  root = document.createElement('div');
  root.className = 'toaster';
  document.body.appendChild(root);
  return root;
}

/** Unwrap a Holochain `Guest("…")` / WasmError into the bare message. */
export function cleanError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const guest = raw.match(/Guest\((?:\\?"|")(.+?)(?:\\?"|")\)/);
  if (guest) return guest[1];
  const wasm = raw.match(/error:\s*Guest\((.+?)\)\s*}/);
  if (wasm) return wasm[1].replace(/^["']|["']$/g, '');
  return raw;
}

export function toast(
  message: string,
  kind: Kind = 'info',
  action?: { label: string; run: () => void },
): void {
  const host = mount();
  const node = document.createElement('div');
  node.className = `toast ${kind}`;

  if (action) {
    const btn = document.createElement('button');
    btn.className = 'ghost';
    btn.style.cssText =
      'padding:0;border:0;background:none;color:var(--accent-2);font:inherit;cursor:pointer;text-align:left';
    btn.textContent = `${message} →`;
    btn.addEventListener('click', () => {
      action.run();
      dismiss();
    });
    node.appendChild(btn);
  } else {
    node.textContent = message;
  }

  host.appendChild(node);
  const ttl = action ? 8000 : kind === 'error' ? 7000 : 4000;
  const timer = setTimeout(dismiss, ttl);

  function dismiss(): void {
    clearTimeout(timer);
    node.style.transition = 'opacity .15s ease';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 160);
  }
}
