# Desktop packaging (Kangaroo)

> **Just want to play/test?** Don't build the desktop app — use the dev loop:
> `cd ui && npm install && npm run dev` in one terminal, and
> `cd ui && nix develop .. -c npm run app` in another (that's `hc-spin -n 2`
> against `workdir/salvo.happ`, pointed at the vite dev server). Two
> Electron windows, two agents, minutes to stand up. Come here only for an
> installable `.AppImage` / `.dmg` / `.exe`.

The desktop build wraps `salvo.webhapp` with **Holochain Kangaroo**
(`github.com/holochain/kangaroo-electron`, branch `main-0.7` — targets
Holochain 0.7.x, matching this repo). Kangaroo bundles a conductor + lair
keystore + the webhapp and serves the UI in a single Electron window.

`build.sh` fetches Kangaroo at a pinned commit into `electron/.kangaroo/`, adds
our `kangaroo.config.ts` and the webhapp, and builds an installer.

## 1. Build locally

```bash
nix develop -c ./pack-webhapp.sh              # -> workdir/salvo.webhapp
nix develop -c ./electron/build.sh linux      # -> electron/dist/
```

Other targets are `win`, `mac-arm64` and `mac-x64`; build each on its own OS.

## 2. Release

1. Set the version in `kangaroo.config.ts` and `ui/package.json`, and update
   `CHANGELOG.md` and `docs/release-notes.md`.
2. Tag the commit `v<version>` and push the tag. The `release` workflow builds one
   webhapp, wraps it for every OS, and attaches the installers to a draft
   pre-release.
3. Test the installers, then publish the draft on GitHub.

Players on different builds of the zomes cannot see each other, so all installers
of a release must come from the same workflow run.

## 3. Play two players

Each install is one Holochain agent. To play:

- **Two machines** — install on both, they find each other through the
  bootstrap and relay servers set as `bootstrapUrl` / `relayUrl` in
  `kangaroo.config.ts`. Both installs must use the same ones.
- **One machine, for testing** — start the installed app twice, the second time
  with `--profile second`, which gives it its own data and agent (or use the
  `hc-spin` dev loop above, which is simpler).

In-app: one player invites the other by agent key (or from the Friends list);
the invite arrives as a toast — "‹name› invited you → join". Place fleets, lock
in, fire.

## Networking note

Holochain 0.7 connects peers over iroh. `bootstrapUrl` is how peers discover
each other and `relayUrl` helps them connect through NAT; there is no signal
server any more. The config ships with Holochain's public test servers. For a
real release run your own `kitsune2-bootstrap-srv` (one process serves both
roles, from `github.com/holochain/kitsune2`), point both URLs at it and rebuild.
