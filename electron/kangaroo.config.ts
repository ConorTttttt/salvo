/**
 * Kangaroo config for the desktop build. Copy this into a checkout of
 * `holochain/kangaroo-electron` (branch `main-0.7`) — see ./README.md.
 */
import { defineConfig } from "./src/main/defineConfig";

export default defineConfig({
  appId: "io.github.conortttttt.salvo",
  productName: "Salvo",
  // Kangaroo derives the data folder and the network from the breaking part of
  // the version. All 1.0.0-alpha.N builds share one of each, apart from the
  // final 1.0.0, so nothing from the alpha carries over. Never reuse 0.1.x: its
  // Holochain 0.6 databases cannot be opened by 0.7.
  version: "1.0.0-alpha.1",

  // The bundled hApp lives in `pouch/` inside the Kangaroo checkout; drop
  // `salvo.webhapp` (from `../pack-webhapp.sh`) there. Optionally set
  // `webhapp` to a URL and sha256 for CI builds instead.
  webhapp: undefined,

  // Upstream's public *test* servers, as shipped in the Kangaroo template.
  // Fine for the alpha; point both at your own kitsune2-bootstrap-srv for 1.0.
  bootstrapUrl: "https://dev-test-bootstrap2.holochain.org/",
  relayUrl: "https://dev-test-bootstrap2.holochain.org/",

  // Kangaroo template defaults, except autoUpdates: there is no release feed.
  passwordMode: "password-optional",
  macOSCodeSigning: false,
  windowsEVCodeSigning: false,
  fallbackToIndexHtml: true,
  autoUpdates: false,
  systray: true,

  // Conductor and keystore binaries, copied from the template. When moving to
  // a newer Holochain, take the matching block from upstream.
  bins: {
    holochainVersion: '0.7.3',
    holochain: {
      sha256: {
        'x86_64-unknown-linux-gnu':
          '1221b0c240ae305f64fa34cc75abbbeb07d2a91e54b031ceb29ec0c3ee63f30a',
        'aarch64-unknown-linux-gnu':
          'd299981fa009cc1c972544a95d707c9ebcb20dc36acb3382883e8fea8a2f949f',
        'x86_64-pc-windows-msvc.exe':
          'b47cb75c92a51e0d0187e5ce69991a60451ab7937ceaa78df27f28d8466a2f0f',
        'x86_64-apple-darwin': '9873668f5f505bae62270396eea7de9815be97806a2566f4d06a37a0fdaa2a4e',
        'aarch64-apple-darwin': '504348513c51dd2dfff0aaee16195ba68495215bd1ee795fd18f14a746b26158',
      },
    },
    lair: {
      sha256: {
        'x86_64-unknown-linux-gnu':
          '95ca0b37da11429488d210caead305cebbf076fdd5a8ef0479b79c99722bdca7',
        'aarch64-unknown-linux-gnu':
          '2dc8352547fe9f1721751f6f66aae583c7fc454cee28fd7b8b3f2194fa2d3a15',
        'x86_64-pc-windows-msvc.exe':
          '1d46631b30cd549d5648d9ac1781c8a1e48f2c93abed83134dfd743ff5551a61',
        'x86_64-apple-darwin': '90174d454c6d1ac33a0994983d9a5006b473c1d76400c6071eac5abc03842911',
        'aarch64-apple-darwin': '47cdf4ced9388ec877dfdf2df2eaf9dedd9e3fde7d4f703832f01f8bb256304c',
      },
    },
  },
});
