# Desktop packaging (Kangaroo)

> **Just want to play/test?** Don't build the desktop app — use the dev loop:
> `cd ui && npm install && npm run dev` in one terminal, and
> `cd ui && nix develop .. -c npm run app` in another (that's `hc-spin -n 2`
> against `workdir/battleship.happ`, pointed at the vite dev server). Two
> Electron windows, two agents, minutes to stand up. Come here only for an
> installable `.AppImage` / `.dmg` / `.exe`.

The desktop build wraps `battleship.webhapp` with **Holochain Kangaroo**
(`github.com/holochain/kangaroo-electron`, branch `main-0.7` — targets
Holochain 0.7.x, matching this repo). Kangaroo bundles a conductor + lair
keystore + the webhapp and serves the UI in a single Electron window.

Kangaroo is a template you *fork*, not a dependency. This directory holds only
the piece to drop into that fork:

| File | Goes to |
| --- | --- |
| `kangaroo.config.ts` | replaces the fork's `kangaroo.config.ts` |

Battleship is a real two-player game — there is no computer opponent — so
unlike some Kangaroo apps there is no bot to wire into the Electron main
process. One install is one player.

## 1. Build the webhapp

```bash
nix develop -c ./pack-webhapp.sh
# -> workdir/battleship.webhapp
```

## 2. Set up the fork

```bash
git clone -b main-0.7 https://github.com/holochain/kangaroo-electron battleship-kangaroo
cd battleship-kangaroo
cp ../electron/kangaroo.config.ts .
cp ../workdir/battleship.webhapp pouch/
yarn setup
yarn dev                 # run locally
# yarn build:linux | build:mac-arm64 | build:mac-x64 | build:windows
```

## 3. Play two players

Each install is one Holochain agent. To play:

- **Two machines** — install on both, they find each other through the
  bootstrap and relay servers set as `bootstrapUrl` / `relayUrl` in
  `kangaroo.config.ts`. Both installs must use the same ones.
- **One machine, for testing** — run the fork twice with separate data dirs:
  `yarn dev` once, then `yarn dev -- --user-data-dir=/tmp/bship-2` (or just use
  the `hc-spin` dev loop above, which is simpler).

In-app: one player invites the other by agent key (or from the Friends list);
the invite arrives as a toast — "‹name› invited you → join". Place fleets, lock
in, fire.

## Networking note

Holochain 0.7 connects peers over iroh. `bootstrapUrl` is how peers discover
each other and `relayUrl` helps them connect through NAT; there is no signal
server any more. The config ships with Holochain's public test servers. For a
real release run your own `kitsune2-bootstrap-srv` (one process serves both
roles, from `github.com/holochain/kitsune2`), point both URLs at it and rebuild.
