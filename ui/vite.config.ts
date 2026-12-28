import { defineConfig } from 'vite';

// Relative base so the built assets resolve when Kangaroo serves them from the
// webhapp root (electron/). strictPort so `hc-spin --ui-port 5173` always finds
// the dev server on the port it expects.
export default defineConfig({
  base: './',
  server: { port: 5173, strictPort: true },
  build: { target: 'es2022', emptyOutDir: true },
});
