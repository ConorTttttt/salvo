/**
 * Kangaroo config for the desktop build. Copy this into a checkout of
 * `holochain/kangaroo-electron` (branch `main-0.6`) — see ./README.md.
 */
import { defineConfig } from "./src/main/defineConfig";

export default defineConfig({
  appId: "org.battleship.salvo",
  productName: "Salvo",           // ← rename freely; this is just the window/app title
  version: "0.1.0",

  // The bundled hApp lives in `pouch/` inside the Kangaroo checkout; drop
  // `battleship.webhapp` (from `../pack-webhapp.sh`) there. Optionally set
  // `webhapp` to a URL for CI builds instead.
  webhapp: undefined,

  // Kangaroo defaults: bundle a conductor + lair, mdns networking for local
  // play. Leave bootstrap/signal at the Kangaroo defaults unless you run your
  // own servers.
  bootstrapUrl: undefined,
  signalUrl: undefined,

  // Single-window app: one Holochain agent per install. Two players = two
  // installs (or `yarn dev` twice with different --user-data-dir), or the
  // hc-spin dev loop in ../ui/README.md.
  windowWidth: 1180,
  windowHeight: 820,
});
