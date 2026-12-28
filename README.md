# Battleship hApp

Two-player Battleship on Holochain. No server: the two players' conductors talk
to each other directly, and the complete signed history of the game lives on the
DHT so either side — or any peer holding the game hash — can prove afterwards
that it was played straight.

## How fairness works

Neither player can see the other's ships, and neither can move them once the
shooting starts. That comes from a commit-reveal scheme:

1. **Commit.** Each player places their fleet locally, generates a 32-byte
   random salt, and publishes only `SHA-256(canonical fleet encoding || salt)`
   as a `BoardCommitment`. The layout never leaves their machine.
2. **Play.** Players alternate. A `Shot` names a coordinate; the defender
   answers with a `ShotResult` saying hit or miss. Both are signed entries on
   the author's source chain, so neither can be retracted or rewritten.
3. **Reveal.** At the end both publish a `BoardReveal` with the fleet and salt.
4. **Verify.** `verify_game` re-derives each commitment from each reveal and
   replays every answer against the revealed board. A player who moved a ship,
   or who lied about a hit, produces a mismatch that their own signature is
   attached to.

The scheme's force comes from the record, not from a gatekeeper. `reveal_board`
deliberately does **not** refuse a fleet that fails to match your own
commitment: refusing would only push a cheater toward a patched client while
leaving the honest player with nothing to point at. Publishing it makes the
cheat a permanent, signed admission.

### The commitment preimage

Rust and TypeScript both compute this digest, so the encoding is a fixed byte
layout rather than serialised JSON — betting a fairness proof on two JSON
encoders agreeing byte-for-byte is not a good trade:

```
for each of the 5 ships, sorted by ship-type tag:
    [tag: u8, row: u8, col: u8, horizontal: u8]
followed by the 32 salt bytes
```

Ships are sorted first, so committing the same board in a different order gives
the same digest. `board_preimage` in the integrity zome and `boardPreimage` in
`ui/src/holochain-client.ts` are the two implementations; they must stay in
step.

## Layout

```
dnas/battleship/zomes/
  integrity/battleship_integrity/    entry types, link types, validation
  coordinator/battleship/            game logic and externs
tests/src/battleship.rs              sweettest suite
ui/                                  vanilla TypeScript + canvas frontend
```

### What lives where, and why

Validation runs on every peer holding a copy of the data and may only use what
is inside the op it is handed. It must never call `get()` or `get_links()`: two
validators reading the DHT at different moments could reach different verdicts
and the network would never converge. So:

* **Integrity zome — shape.** Digest length is 32 bytes; a coordinate matches
  `[A-J][0-9]`; a fleet is exactly the five standard ships, in bounds and
  non-overlapping, with a 32-byte salt; a shot is authored by its shooter; a
  shot result is *not*; game records are append-only.
* **Coordinator zome — history.** Whose turn it is, whether both boards are
  sealed, whether a shot was already answered, whether a reveal opens its
  commitment, whether the game is over.

## Build and test

Everything runs inside the holonix shell.

```sh
nix develop -c ./build-happ.sh          # zome wasms -> battleship.dna -> battleship.happ
nix develop -c cargo test -p battleship_tests -- --test-threads=1
```

The tests load the packed `battleship.dna`, so build before testing. They run
two real conductors; the full-game case plays all 33 turns and takes about 100
seconds.

```sh
cd ui && npm install && npm run typecheck && npm start
```

## API

| Function | Purpose |
| --- | --- |
| `create_game_invite(guest)` | Host proposes a game. Returns the game hash. |
| `accept_invite(game_hash)` | Guest joins. |
| `commit_board({gameHash, boardHash})` | Publish the sealed board. |
| `fire_shot({gameHash, coordinate})` | Call a coordinate on your turn. |
| `respond_to_shot({shotHash, hit})` | Answer a shot fired at you. |
| `answer_shot_with_board({shotHash, ships})` | Answer honestly from a local fleet. |
| `reveal_board({gameHash, ships, salt})` | Open your commitment. |
| `get_game_state(game_hash)` | Full state, replayed from the DHT. |
| `get_my_games()` | Games this agent is in. |
| `get_reveals(game_hash)` | Boards opened so far. |
| `verify_game(game_hash)` | Replay and audit the whole game. |
| `compute_commitment({ships, salt})` | Digest a board without publishing. |

Signals (`shotFired`, `shotResultReceived`, `gameOver`, `boardRevealed`) are
best-effort notifications, not the record. A client treats one as "something
changed, re-read `get_game_state`".

## Notes on the design as built

A few things differ from a first sketch of this app, each for a reason worth
recording:

* **`ShotResult` carries a `shooter` field.** The rule "a shot result must be
  authored by someone other than the shot's author" cannot be checked from
  `{shot_hash, hit}` alone without a DHT read, which validation may not do.
  Carrying the shooter in the entry makes the check deterministic; the
  coordinator separately verifies the claim against the real `Shot` author,
  where a read is allowed.
* **Two extra link types.** `GameToCommitment` and `ShotToResult` are needed to
  find commitments for a game and to pair a shot with its answer. Without them
  `get_game_state` cannot be assembled.
* **`ShotRecord.hit` is `Option<bool>`.** A shot that has been fired but not yet
  answered is a real state the UI has to draw, and collapsing it to `false`
  would silently report an unanswered shot as a miss.
* **No separate acceptance entry.** Accepting an invite means creating your own
  `AgentToGame` link, which is both the marker that you joined and what puts
  the game in your list.
* **Extern inputs are structs.** `#[hdk_extern]` takes exactly one argument, so
  multi-argument calls are single input structs (`CommitBoardInput`, etc.).
* **Turn order requires the previous shot to be answered.** Parity alone stops
  a player firing twice, but without this a player could run ahead and leave
  gaps in the history the replay depends on.
* **SHA-256 is computed in wasm.** Holochain 0.6 exposes no SHA-256 host
  function — `hdi::hash` offers only `hash_entry`/`hash_action`, which are
  Blake2b — so the zomes use the `sha2` crate.

## Version pinning

Built against holonix `main-0.6`, which ships holochain 0.6.3. The zomes use
`hdk =0.6.3` / `hdi =0.7.3`, the pairing that matches that conductor (`hdk`
0.6.3 depends on `hdi` =0.7.3).

`Cargo.lock` is seeded from holochain 0.6.3's own lockfile. This is load-bearing:
holochain 0.6.3 is built against release-candidate versions of the RustCrypto
stack (`digest 0.11.0-rc.3`, `sha1`/`sha2 0.11.0-rc.2`, `crypto-common
0.2.0-rc.4`, `chacha20 0.10.0-rc.2`) and pre-release `curve25519-dalek`. A lock
resolved from scratch picks the final releases of those crates, which are
mutually incompatible with the rc-era ones, and the build fails deep inside
`curve25519-dalek` or `kitsune2`. Do not regenerate the lockfile from scratch.

`.cargo/config.toml` selects getrandom's custom backend for the wasm target.
Zome wasm runs in Holochain's wasmer host, which has no getrandom platform
backend; the HDK registers one that calls through to the host, and this flag is
what selects it. It is scoped to `wasm32-unknown-unknown` so native test builds
still use the real OS backend.
