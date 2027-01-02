# Salvo

> **Alpha.** Expect bugs. Alpha builds find peers through Holochain's public test
> servers, which may be unavailable at times, and games will not carry over to 1.0.

A two-player naval battle game on Holochain. No server: the two players' conductors talk
to each other directly, and the complete signed history of the game lives on the
DHT so either side — or any peer holding the game hash — can prove afterwards
that it was played straight.

![A game of Salvo in progress](docs/screenshot.png)

To play, download an installer from
[Releases](https://github.com/ConorTttttt/salvo/releases) and follow the
[instructions](docs/release-notes.md).

## How fairness works

Neither player can see the other's ships, and neither can move them once the
shooting starts. That comes from a commit-reveal scheme:

1. **Commit.** Each player places their fleet locally, generates a 32-byte
   random salt, and publishes only `SHA-256(canonical fleet encoding || salt)`
   as a `BoardCommitment`. The layout never leaves their machine.
2. **Play.** Players alternate. A `Shot` names a coordinate; the defender
   answers with a `ShotResult` saying hit or miss and, for a hit, which ship.
   Each shot names the move it follows, so every peer rejects one fired out of
   turn.
   Both are signed entries on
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

### Who wins

One pure function, `replay` in the coordinator's `replay.rs`, turns a game's
signed records into a result. `get_game_state` and `verify_game` both use it, so
play and audit cannot disagree. A game ends when:

* **a fleet is sunk** - 17 *different* cells hit;
* **someone resigns** - or, if they have not yet fired or answered a shot,
  cancels, and nobody wins;
* **someone runs out of time** - see below;
* **the winner never reveals** - after sinking the fleet, or being resigned to by a
  player who had answered a shot. After 24 hours the loser may claim the game,
  because an unopened board could be hiding a false "miss". Revealing after all
  wins it back, however late, and the app does so by itself;
* **the records prove a player cheated** - they fired at a cell twice, sealed two
  boards, gave conflicting answers, revealed a board that does not match
  their commitment or their answers, or attached more than 400 records to the
  game, or one of more than 4 KB. That overrides the result.

### Time limits

The host sets a limit per move when inviting, from a minute to a week; the guest
sees it before accepting. The zome also accepts no limit, but the app does not
offer it: a losing player could stop answering, and the game would never have a
result. Your clock starts when the opponent's shot is fired, and covers both
answering it and firing back. On turn 0 it starts when the second board is
sealed.

Running out of time does not end the game by itself: the opponent has to publish
a `TimeoutClaim`, which their app does automatically 5 seconds after the
deadline while that game is open. A move timestamped before the claim defeats
it, even a late one. So does playing on: a claimant who has answered the move has
accepted it.

Deadlines use the timestamps the players sign, as there is no neutral clock, and a
modified client can write any date it likes. So the replay goes by what follows
what: a move never counts as earlier than the move it follows, no clock runs until
both boards are sealed, and a claim needs the whole limit to have passed. The app
also ignores an opponent's claim dated in the future, and a move dated further
ahead than the time limit (at least 5 minutes).

That leaves one way to cheat on time: *holding back* a move until the limit has
passed, then publishing it together with a claim. The opponent loses without ever
seeing the move. This works with every limit, a week as well as a minute; a longer
one only takes the cheat longer. Nobody can prove when a record was sent. A slow player can likewise date a late move before the claim. Neither
works once a fleet has been sunk, nor in a game without a limit. In short games, both computers
need to keep their clocks set automatically.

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
  `[A-J][0-9]`; a shot follows the turn before it; a timeout claim is not early; a fleet is exactly the five standard ships, in bounds and
  non-overlapping, with a 32-byte salt; a shot is authored by its shooter; a
  shot result is *not*, and names a ship exactly when it is a hit; game records
  are append-only. A lobby listing is the exception: its author may delete it.
* **Coordinator zome — history.** Anything that needs several records at once:
  contradictions, repeated shots, whether a reveal opens its commitment, and who
  won. Every honest peer replays the same records, so a modified coordinator
  only fools itself.

## Practice against the computer

`ui/src/practice.ts` stands in for the zome during one game, so the screens work as
they do against a person. It runs in the page: nothing is written to the DHT, and a
practice game never reaches Game Hub's match history. The computer (`computer.ts`)
sees only its own shots and the answers to them.

The lobby has a button for it. `npm run build:practice` also builds
`ui/dist-practice/index.html`, one file that needs no conductor and works in a
sandboxed frame without storage. Game Hub shows it to a player who waits for an
opponent. The same page opens from the normal UI with `?practice`, and `&theme=dark`
or `&theme=light`. It exchanges window messages of `type: 'salvo-practice'`:

| `event` | Direction | Meaning |
| --- | --- | --- |
| `ready`, `started` | to the parent | The page has loaded; the player locked in a board. |
| `finished` | to the parent | The game is over; `won` is true or false. |
| `exit` | to the parent | The player pressed "Leave practice". The parent closes the frame. |
| `match-found` | from the parent | Shows a banner, with `opponent` as the name if given. |
| `theme` | from the parent | `theme` is `light` or `dark`. |

## Build and test

Everything runs inside the holonix shell.

```sh
nix develop -c ./build-happ.sh          # zome wasms -> battleship.dna -> salvo.happ
nix develop -c cargo test -p battleship           # the rules alone, in milliseconds
nix develop -c cargo test -p battleship_tests -- --test-threads=1
```

The tests load the packed `battleship.dna`, so build before testing. They run
two real conductors; the full-game case plays all 33 turns and takes two to four
minutes.

```sh
cd ui && npm install && npm run typecheck && npm test && npm run dev
```

## API

| Function | Purpose |
| --- | --- |
| `create_game_invite({guest, turnLimitSecs})` | Host proposes a game. Returns the game hash. |
| `accept_invite(game_hash)` | Guest joins. |
| `commit_board({gameHash, boardHash})` | Publish the sealed board. |
| `fire_shot({gameHash, coordinate})` | Call a coordinate on your turn. |
| `respond_to_shot({shotHash, hit, ship})` | Answer a shot fired at you, naming the ship if hit. |
| `answer_shot_with_board({shotHash, ships})` | Answer honestly from a local fleet. |
| `resign_game(game_hash)` | Give up, or cancel a game you have not moved in. |
| `claim_timeout(game_hash)` | Win a game whose opponent ran out of time. |
| `reveal_board({gameHash, ships, salt})` | Open your commitment. |
| `get_game_state(game_hash)` | Full state, replayed from the DHT. |
| `get_my_games()` | Games this agent is in. |
| `get_pending_invites()` | Invites to you that you have not accepted: from the last 30 days, at most 3 per player and 20 in all. |
| `set_ready(bool)` | List yourself in the lobby for 30 minutes, or withdraw. |
| `get_ready_players()` | Who is currently listed. |
| `get_reveals(game_hash)` | Boards opened so far. |
| `verify_game(game_hash)` | Replay and audit the whole game. |
| `compute_commitment({ships, salt})` | Digest a board without publishing. |

Signals (`shotFired`, `shotResultReceived`, `gameOver`, `boardRevealed`) are
best-effort notifications, not the record. A client treats one as "something
changed, re-read `get_game_state`". One about a game is passed on only if it comes
from the opponent in that game, and an invite only if it comes from its host.

## Notes on the design as built

A few things differ from a first sketch of this app, each for a reason worth
recording:

* **`ShotResult` carries a `shooter` field.** The rule "a shot result must be
  authored by someone other than the shot's author" cannot be checked from
  `{shot_hash, hit}` alone without a DHT read, which validation may not do.
  Carrying the shooter in the entry makes the check deterministic; the
  coordinator separately verifies the claim against the real `Shot` author,
  where a read is allowed.
* **One link type per game, `GameToRecord`.** Every record of a game hangs off
  its hash, so the whole game is read with a single link query.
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
* **SHA-256 is computed in wasm.** Holochain 0.7 exposes no SHA-256 host
  function — `hdi::hash` offers only `hash_entry`/`hash_action`, which are
  Blake2b — so the zomes use the `sha2` crate.

## Version pinning

Built against holonix `main-0.7`, which ships holochain 0.7.3. The zomes use
`hdk =0.7.3` / `hdi =0.8.3`, the pairing that matches that conductor (`hdk`
0.7.3 depends on `hdi` =0.8.3).

`Cargo.lock` is seeded from holochain 0.7.3's own lockfile, so the test
conductor is built from the same dependency versions upstream tested. When
upgrading, start from the new release's lockfile rather than resolving from
scratch.

Holochain 0.7 cannot read 0.6 databases, and the DNA hash changed with the
upgrade. Players on 0.6 and 0.7 builds are on separate networks, and games
from a 0.6 install do not carry over.

`.cargo/config.toml` selects getrandom's custom backend for the wasm target.
Zome wasm runs in Holochain's wasmer host, which has no getrandom platform
backend; the HDK registers one that calls through to the host, and this flag is
what selects it. It is scoped to `wasm32-unknown-unknown` so native test builds
still use the real OS backend.

## License

Copyright (C) 2026 Conor

Licensed under the Cryptographic Autonomy License version 1.0. See
[LICENSE](LICENSE). SPDX-License-Identifier: CAL-1.0
