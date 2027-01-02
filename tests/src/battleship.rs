//! Sweettest suite for the Battleship hApp.
//!
//! These run two real conductors against the packed `battleship.dna`, so they
//! exercise the same wasm the app ships. Build it first:
//!
//! ```sh
//! nix develop -c ./build-happ.sh
//! nix develop -c cargo test -p battleship_tests
//! ```
//!
//! Cross-agent reads only work once both conductors have integrated each
//! other's ops, so every write is followed by `await_consistency` before the
//! other agent reads it. `await_consistency` is the 60-second variant in
//! holochain 0.7; use `await_consistency_s` if a case needs longer.

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use battleship::{
        BattleshipSignal, MAX_RECORDS_PER_PLAYER,
        AnswerShotInput, CommitBoardInput, CreateGameInviteInput, EndReason, FireShotInput, GameState, GameStatus, GameVerification,
        PendingInvite, ReadyPlayer, RespondToShotInput, RevealBoardInput,
    };
    use battleship_integrity::{
        compute_board_hash, format_coordinate, BoardCommitment, ShipPlacement, ShipType, Shot,
        TimeoutClaim, MIN_TURN_LIMIT_SECS, SALT_LEN,
    };
    use holo_hash::{ActionHash, AgentPubKey};
    use holochain::sweettest::{
        await_consistency, await_consistency_s, SweetCell, SweetConductorBatch, SweetDnaFile,
    };
    use holochain_types::prelude::DnaFile;
    use holochain_types::signal::Signal;
    use serde::Serialize;

    const ZOME: &str = "battleship";

    /// What `raw_signal` in tests/raw_zome takes.
    #[derive(Serialize, Debug, Clone)]
    #[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
    enum ForgedSignal {
        Invited {
            game_hash: ActionHash,
            host: AgentPubKey,
            turn_limit_secs: Option<u32>,
        },
        GameOver {
            game_hash: ActionHash,
        },
        BoardRevealed {
            game_hash: ActionHash,
            revealer: AgentPubKey,
        },
    }

    // -----------------------------------------------------------------------
    // Fixtures
    // -----------------------------------------------------------------------

    fn ship(ship_type: ShipType, row: u8, col: u8, horizontal: bool) -> ShipPlacement {
        ShipPlacement {
            ship_type,
            row,
            col,
            horizontal,
        }
    }

    /// A legal fleet packed against the left edge, on even rows.
    fn left_fleet() -> Vec<ShipPlacement> {
        vec![
            ship(ShipType::Carrier, 0, 0, true),    // A0-A4
            ship(ShipType::Battleship, 2, 0, true), // C0-C3
            ship(ShipType::Cruiser, 4, 0, true),    // E0-E2
            ship(ShipType::Submarine, 6, 0, true),  // G0-G2
            ship(ShipType::Destroyer, 8, 0, true),  // I0-I1
        ]
    }

    /// A legal fleet packed against the right edge, on even rows.
    fn right_fleet() -> Vec<ShipPlacement> {
        vec![
            ship(ShipType::Carrier, 0, 5, true),    // A5-A9
            ship(ShipType::Battleship, 2, 5, true), // C5-C8
            ship(ShipType::Cruiser, 4, 5, true),    // E5-E7
            ship(ShipType::Submarine, 6, 5, true),  // G5-G7
            ship(ShipType::Destroyer, 8, 5, true),  // I5-I6
        ]
    }

    /// Every cell of a fleet, as coordinate strings. Firing all of these sinks
    /// the whole fleet.
    fn all_cells(fleet: &[ShipPlacement]) -> Vec<String> {
        let mut coords = Vec::new();
        for s in fleet {
            for (row, col) in s.cells().expect("fixture fleet is in bounds") {
                coords.push(format_coordinate(row, col));
            }
        }
        coords
    }

    fn salt(byte: u8) -> Vec<u8> {
        vec![byte; SALT_LEN]
    }

    /// Path to the packed DNA built by `build-happ.sh`.
    fn dna_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../dnas/battleship/workdir/battleship.dna")
    }

    /// The same DNA with a cheating client's zome added.
    fn raw_dna_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("raw_dna/raw.dna")
    }

    async fn load_dna(path: PathBuf) -> DnaFile {
        assert!(
            path.exists(),
            "{} not found - run `nix develop -c ./build-happ.sh` first",
            path.display()
        );
        SweetDnaFile::from_bundle(&path)
            .await
            .expect("failed to load battleship.dna")
    }

    /// Two conductors sharing one DNA, wired up so they can actually see each
    /// other's data.
    struct Game {
        conductors: SweetConductorBatch,
        alice: SweetCell,
        bob: SweetCell,
    }

    impl Game {
        async fn setup() -> Self {
            Self::setup_with(dna_path()).await
        }

        async fn setup_with(path: PathBuf) -> Self {
            let dna = load_dna(path).await;
            let mut conductors = SweetConductorBatch::standard(2).await;

            let cells = conductors
                .setup_app("battleship", [&dna])
                .await
                .unwrap()
                .cells_flattened();

            let alice = cells[0].clone();
            let bob = cells[1].clone();

            // Two nodes is far below the number at which sharding helps, and
            // partial arcs would make reads flaky. Have both hold everything
            // and introduce them to each other.
            for i in 0..2 {
                conductors[i].declare_full_storage_arcs(dna.dna_hash()).await;
            }
            conductors.exchange_peer_info().await;

            Self {
                conductors,
                alice,
                bob,
            }
        }

        fn alice_key(&self) -> AgentPubKey {
            self.alice.agent_pubkey().clone()
        }

        fn bob_key(&self) -> AgentPubKey {
            self.bob.agent_pubkey().clone()
        }

        /// Call a zome function as Alice (conductor 0) or Bob (conductor 1).
        async fn call<I, O>(&self, who: usize, f: &str, payload: I) -> O
        where
            I: serde::Serialize + std::fmt::Debug,
            O: serde::de::DeserializeOwned + std::fmt::Debug,
        {
            let cell = if who == 0 { &self.alice } else { &self.bob };
            self.conductors[who].call(&cell.zome(ZOME), f, payload).await
        }

        /// Same, but surfacing the error instead of panicking, for the cases
        /// that are meant to be refused.
        async fn try_call<I, O>(&self, who: usize, f: &str, payload: I) -> Result<O, String>
        where
            I: serde::Serialize + std::fmt::Debug,
            O: serde::de::DeserializeOwned + std::fmt::Debug,
        {
            let cell = if who == 0 { &self.alice } else { &self.bob };
            self.conductors[who]
                .call_fallible(&cell.zome(ZOME), f, payload)
                .await
                .map_err(|e| format!("{e:?}"))
        }

        async fn sync(&self) {
            await_consistency([&self.alice, &self.bob])
                .await
                .expect("conductors failed to reach consistency");
        }

        /// Alice invites Bob, Bob accepts, both seal the given boards.
        async fn start(&self, alice_fleet: &[ShipPlacement], bob_fleet: &[ShipPlacement]) -> ActionHash {
            self.start_timed(alice_fleet, bob_fleet, None).await
        }

        async fn invite(&self, turn_limit_secs: Option<u32>) -> ActionHash {
            let input = CreateGameInviteInput {
                guest: self.bob_key(),
                turn_limit_secs,
            };
            self.call(0, "create_game_invite", input).await
        }

        async fn state(&self, who: usize, game_hash: &ActionHash) -> GameState {
            self.call(who, "get_game_state", game_hash.clone()).await
        }

        /// Publish with the cheating client's zome.
        async fn raw<I>(&self, who: usize, f: &str, payload: I) -> Result<ActionHash, String>
        where
            I: serde::Serialize + std::fmt::Debug,
        {
            let cell = if who == 0 { &self.alice } else { &self.bob };
            self.conductors[who]
                .call_fallible(&cell.zome("raw"), f, payload)
                .await
                .map_err(|e| format!("{e:?}"))
        }

        async fn start_timed(
            &self,
            alice_fleet: &[ShipPlacement],
            bob_fleet: &[ShipPlacement],
            turn_limit_secs: Option<u32>,
        ) -> ActionHash {
            let game_hash = self.invite(turn_limit_secs).await;
            self.sync().await;

            let _: ActionHash = self.call(1, "accept_invite", game_hash.clone()).await;
            self.sync().await;

            let _: ActionHash = self
                .call(
                    0,
                    "commit_board",
                    CommitBoardInput {
                        game_hash: game_hash.clone(),
                        board_hash: compute_board_hash(alice_fleet, &salt(1)),
                    },
                )
                .await;
            let _: ActionHash = self
                .call(
                    1,
                    "commit_board",
                    CommitBoardInput {
                        game_hash: game_hash.clone(),
                        board_hash: compute_board_hash(bob_fleet, &salt(2)),
                    },
                )
                .await;
            self.sync().await;

            game_hash
        }

        /// One player fires; the other answers honestly from their own board.
        async fn play_turn(
            &self,
            shooter: usize,
            game_hash: &ActionHash,
            coordinate: &str,
            defender_fleet: &[ShipPlacement],
        ) {
            let defender = 1 - shooter;

            let shot_hash: ActionHash = self
                .call(
                    shooter,
                    "fire_shot",
                    FireShotInput {
                        game_hash: game_hash.clone(),
                        coordinate: coordinate.to_string(),
                    },
                )
                .await;
            self.sync().await;

            let _: ActionHash = self
                .call(
                    defender,
                    "answer_shot_with_board",
                    AnswerShotInput {
                        shot_hash,
                        ships: defender_fleet.to_vec(),
                    },
                )
                .await;
            self.sync().await;
        }
    }

    // -----------------------------------------------------------------------
    // 1. Full game, played to a win and verified
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn full_game_happy_path() {
        let game = Game::setup().await;
        let alice_fleet = right_fleet();
        let bob_fleet = left_fleet();

        let game_hash = game.start(&alice_fleet, &bob_fleet).await;

        let state: GameState = game.call(0, "get_game_state", game_hash.clone()).await;
        assert_eq!(state.status, GameStatus::InProgress);
        assert_eq!(state.current_turn, Some(game.alice_key()));

        // Alice knows exactly where Bob's fleet is and sinks all 17 cells.
        // Bob fires into row B and row D, which Alice's fleet never occupies,
        // so every one of his shots is an honest miss.
        let alice_targets = all_cells(&bob_fleet);
        let bob_targets: Vec<String> = (0..10)
            .map(|c| format!("B{c}"))
            .chain((0..10).map(|c| format!("D{c}")))
            .collect();

        for (i, target) in alice_targets.iter().enumerate() {
            game.play_turn(0, &game_hash, target, &bob_fleet).await;

            // Alice's last hit ends the game, so Bob does not get a 17th shot.
            let state: GameState = game.call(0, "get_game_state", game_hash.clone()).await;
            if state.winner.is_some() {
                break;
            }
            game.play_turn(1, &game_hash, &bob_targets[i], &alice_fleet)
                .await;
        }

        let state: GameState = game.call(1, "get_game_state", game_hash.clone()).await;
        assert_eq!(
            state.winner,
            Some(game.alice_key()),
            "Alice sank all 17 cells and should have won"
        );
        assert_eq!(state.status, GameStatus::Reveal);
        assert_eq!(state.host_shots.len(), 17);
        assert!(
            state.host_shots.iter().all(|s| s.hit == Some(true)),
            "every one of Alice's shots targeted a ship cell"
        );
        assert!(
            state.guest_shots.iter().all(|s| s.hit == Some(false)),
            "every one of Bob's shots was into empty water"
        );

        // Both open their commitments.
        let _: ActionHash = game
            .call(
                0,
                "reveal_board",
                RevealBoardInput {
                    game_hash: game_hash.clone(),
                    ships: alice_fleet.clone(),
                    salt: salt(1),
                },
            )
            .await;
        let _: ActionHash = game
            .call(
                1,
                "reveal_board",
                RevealBoardInput {
                    game_hash: game_hash.clone(),
                    ships: bob_fleet.clone(),
                    salt: salt(2),
                },
            )
            .await;
        game.sync().await;

        let state: GameState = game.call(0, "get_game_state", game_hash.clone()).await;
        assert_eq!(state.status, GameStatus::Complete);

        // Either player - or any peer - reaches the same verdict.
        for who in 0..2 {
            let v: GameVerification = game.call(who, "verify_game", game_hash.clone()).await;
            assert!(
                v.verified,
                "game should verify clean from conductor {who}, got {:?} / {:?}",
                v.host.discrepancies, v.guest.discrepancies
            );
            assert_eq!(v.host.commitment_matches, Some(true));
            assert_eq!(v.guest.commitment_matches, Some(true));
            assert_eq!(v.host.answers_match_board, Some(true));
            assert_eq!(v.guest.answers_match_board, Some(true));
        }
    }

    // -----------------------------------------------------------------------
    // 2. Invalid shot coordinate
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn invalid_shot_coordinate_is_rejected() {
        let game = Game::setup().await;
        let game_hash = game.start(&right_fleet(), &left_fleet()).await;

        // "Z9" is off the board, "A10" is too long, "" is empty. All are
        // outside the [A-J][0-9] grammar the integrity zome enforces.
        for bad in ["Z9", "A10", "", "AA", "4B", "a4"] {
            let result: Result<ActionHash, String> = game
                .try_call(
                    0,
                    "fire_shot",
                    FireShotInput {
                        game_hash: game_hash.clone(),
                        coordinate: bad.to_string(),
                    },
                )
                .await;
            assert!(
                result.is_err(),
                "coordinate {bad:?} should have been rejected, got {result:?}"
            );
        }

        // A well-formed coordinate still works, so the rejections above are
        // about the grammar and not about the game being unplayable.
        let _: ActionHash = game
            .call(
                0,
                "fire_shot",
                FireShotInput {
                    game_hash,
                    coordinate: "A0".to_string(),
                },
            )
            .await;
    }

    // -----------------------------------------------------------------------
    // 3. Shooting out of turn
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn wrong_turn_shot_is_rejected() {
        let game = Game::setup().await;
        let alice_fleet = right_fleet();
        let bob_fleet = left_fleet();
        let game_hash = game.start(&alice_fleet, &bob_fleet).await;

        // Turn 0 belongs to the host. Bob is the guest.
        let result: Result<ActionHash, String> = game
            .try_call(
                1,
                "fire_shot",
                FireShotInput {
                    game_hash: game_hash.clone(),
                    coordinate: "A5".to_string(),
                },
            )
            .await;
        assert!(
            result.is_err(),
            "the guest must not be able to fire on turn 0, got {result:?}"
        );

        // Alice takes turn 0 properly.
        game.play_turn(0, &game_hash, "A0", &bob_fleet).await;

        // Now turn 1 is Bob's, and Alice is the one who may not fire.
        let result: Result<ActionHash, String> = game
            .try_call(
                0,
                "fire_shot",
                FireShotInput {
                    game_hash: game_hash.clone(),
                    coordinate: "A1".to_string(),
                },
            )
            .await;
        assert!(
            result.is_err(),
            "the host must not be able to fire twice in a row, got {result:?}"
        );

        // And Bob can.
        game.play_turn(1, &game_hash, "B0", &alice_fleet).await;

        let state: GameState = game.call(0, "get_game_state", game_hash).await;
        assert_eq!(state.next_turn, 2);
        assert_eq!(state.current_turn, Some(game.alice_key()));
    }

    // -----------------------------------------------------------------------
    // 4. A reveal that does not open the commitment
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn cheating_reveal_is_detected() {
        let game = Game::setup().await;
        let alice_fleet = right_fleet();
        let bob_fleet = left_fleet();
        let game_hash = game.start(&alice_fleet, &bob_fleet).await;

        game.play_turn(0, &game_hash, "A0", &bob_fleet).await;
        game.play_turn(1, &game_hash, "B0", &alice_fleet).await;

        // Alice committed `right_fleet`, then reveals a different, otherwise
        // perfectly legal fleet. Integrity validation cannot catch this - it
        // never sees the commitment - so the reveal is published and the
        // mismatch becomes a permanent, signed record against her.
        let mut swapped = right_fleet();
        swapped[0] = ship(ShipType::Carrier, 1, 0, true);

        let _: ActionHash = game
            .call(
                0,
                "reveal_board",
                RevealBoardInput {
                    game_hash: game_hash.clone(),
                    ships: swapped,
                    salt: salt(1),
                },
            )
            .await;
        let _: ActionHash = game
            .call(
                1,
                "reveal_board",
                RevealBoardInput {
                    game_hash: game_hash.clone(),
                    ships: bob_fleet.clone(),
                    salt: salt(2),
                },
            )
            .await;
        game.sync().await;

        // Bob runs the audit and sees it.
        let v: GameVerification = game.call(1, "verify_game", game_hash.clone()).await;
        assert!(!v.verified, "a mismatched reveal must not verify");
        assert_eq!(
            v.host.commitment_matches,
            Some(false),
            "Alice's reveal does not hash to her commitment"
        );
        assert!(
            v.host
                .discrepancies
                .iter()
                .any(|d| d.contains("does not hash to the published commitment")),
            "the audit should say why: {:?}",
            v.host.discrepancies
        );

        assert!(v.host.broke_rules && !v.guest.broke_rules);
        let state = game.state(1, &game_hash).await;
        assert_eq!(state.winner, Some(game.bob_key()));
        assert_eq!(state.ended_by, Some(EndReason::RuleBroken));

        // Bob, who played straight, comes out clean.
        assert_eq!(v.guest.commitment_matches, Some(true));
        assert_eq!(v.guest.answers_match_board, Some(true));

        // Using the same salt with a different fleet also changes the digest,
        // which is the property the whole scheme rests on.
        assert_ne!(
            compute_board_hash(&alice_fleet, &salt(1)),
            compute_board_hash(&left_fleet(), &salt(1))
        );
    }

    // -----------------------------------------------------------------------
    // 5. Illegal fleets in a reveal
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn invalid_ship_placement_in_reveal_is_rejected() {
        let game = Game::setup().await;
        let game_hash = game.start(&right_fleet(), &left_fleet()).await;

        // Overlapping: Carrier occupies A0-A4, Battleship starts inside it.
        let mut overlapping = left_fleet();
        overlapping[1] = ship(ShipType::Battleship, 0, 3, true);

        // Wrong count: four ships instead of five.
        let mut too_few = left_fleet();
        too_few.pop();

        // Duplicate ship type, which also means the sizes are not [5,4,3,3,2].
        let mut duplicated = left_fleet();
        duplicated[1] = ship(ShipType::Carrier, 2, 0, true);

        // Off the grid: a Carrier starting at column 6 needs columns 6-10.
        let mut out_of_bounds = left_fleet();
        out_of_bounds[0] = ship(ShipType::Carrier, 0, 6, true);

        for (name, fleet) in [
            ("overlapping ships", overlapping),
            ("too few ships", too_few),
            ("duplicate ship type", duplicated),
            ("ship off the grid", out_of_bounds),
        ] {
            let result: Result<ActionHash, String> = game
                .try_call(
                    1,
                    "reveal_board",
                    RevealBoardInput {
                        game_hash: game_hash.clone(),
                        ships: fleet,
                        salt: salt(2),
                    },
                )
                .await;
            assert!(
                result.is_err(),
                "{name} should be rejected by integrity validation, got {result:?}"
            );
        }

        // A salt of the wrong length is refused too.
        let result: Result<ActionHash, String> = game
            .try_call(
                1,
                "reveal_board",
                RevealBoardInput {
                    game_hash: game_hash.clone(),
                    ships: left_fleet(),
                    salt: vec![7; 8],
                },
            )
            .await;
        assert!(result.is_err(), "a short salt should be rejected, got {result:?}");

        // The honest reveal still goes through.
        let _: ActionHash = game
            .call(
                1,
                "reveal_board",
                RevealBoardInput {
                    game_hash,
                    ships: left_fleet(),
                    salt: salt(2),
                },
            )
            .await;
    }
    // -----------------------------------------------------------------------
    // 6. Naming the ship that was hit
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn hit_ship_is_named_and_audited() {
        let game = Game::setup().await;
        let bob_fleet = left_fleet();
        let game_hash = game.start(&right_fleet(), &bob_fleet).await;

        // An honest answer names the ship, and the shooter can see it.
        game.play_turn(0, &game_hash, "A0", &bob_fleet).await;
        let state: GameState = game.call(0, "get_game_state", game_hash.clone()).await;
        assert_eq!(state.host_shots[0].ship, Some(ShipType::Carrier));

        // A miss names none.
        game.play_turn(1, &game_hash, "B0", &right_fleet()).await;
        let state: GameState = game.call(1, "get_game_state", game_hash.clone()).await;
        assert_eq!(state.guest_shots[0].hit, Some(false));
        assert_eq!(state.guest_shots[0].ship, None);

        // C0 is Bob's battleship.
        let shot_hash: ActionHash = game
            .call(
                0,
                "fire_shot",
                FireShotInput {
                    game_hash: game_hash.clone(),
                    coordinate: "C0".to_string(),
                },
            )
            .await;
        game.sync().await;

        // He may not report a hit without saying what was hit.
        let result: Result<ActionHash, String> = game
            .try_call(
                1,
                "respond_to_shot",
                RespondToShotInput { shot_hash: shot_hash.clone(), hit: true, ship: None },
            )
            .await;
        assert!(result.is_err(), "a hit must name a ship, got {result:?}");

        // He can lie about which, but the audit catches it.
        let _: ActionHash = game
            .call(
                1,
                "respond_to_shot",
                RespondToShotInput { shot_hash, hit: true, ship: Some(ShipType::Destroyer) },
            )
            .await;
        let _: ActionHash = game
            .call(
                1,
                "reveal_board",
                RevealBoardInput {
                    game_hash: game_hash.clone(),
                    ships: bob_fleet,
                    salt: salt(2),
                },
            )
            .await;
        game.sync().await;

        let v: GameVerification = game.call(0, "verify_game", game_hash).await;
        assert_eq!(v.guest.commitment_matches, Some(true));
        assert_eq!(v.guest.answers_match_board, Some(false));
        assert_eq!(v.guest.discrepancies.len(), 1, "{:?}", v.guest.discrepancies);
        assert!(v.guest.discrepancies[0].contains("C0"));
    }

    // -----------------------------------------------------------------------
    // 7. Lobby listings and pending invites
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn lobby_listing_and_pending_invite() {
        let game = Game::setup().await;

        // Bob advertises; Alice sees him. Repeating it does not list him twice.
        let _: () = game.call(1, "set_ready", true).await;
        let _: () = game.call(1, "set_ready", true).await;
        game.sync().await;
        let ready: Vec<ReadyPlayer> = game.call(0, "get_ready_players", ()).await;
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].agent, game.bob_key());

        // He can withdraw, and list himself again.
        let _: () = game.call(1, "set_ready", false).await;
        game.sync().await;
        let ready: Vec<ReadyPlayer> = game.call(0, "get_ready_players", ()).await;
        assert!(ready.is_empty(), "withdrawn listing still shown: {ready:?}");
        let _: () = game.call(1, "set_ready", true).await;
        game.sync().await;

        // Alice's invite is waiting for Bob on the DHT, with no signal involved.
        let game_hash = game.invite(Some(300)).await;
        game.sync().await;
        let pending: Vec<PendingInvite> = game.call(1, "get_pending_invites", ()).await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].game_hash, game_hash);
        assert_eq!(pending[0].host, game.alice_key());
        assert_eq!(pending[0].turn_limit_secs, Some(300));
        let hers: Vec<PendingInvite> = game.call(0, "get_pending_invites", ()).await;
        assert!(hers.is_empty(), "the host has nothing to accept: {hers:?}");

        // Accepting clears both the invite and his listing.
        let _: ActionHash = game.call(1, "accept_invite", game_hash).await;
        game.sync().await;
        let pending: Vec<PendingInvite> = game.call(1, "get_pending_invites", ()).await;
        assert!(pending.is_empty());
        let ready: Vec<ReadyPlayer> = game.call(0, "get_ready_players", ()).await;
        assert!(ready.is_empty(), "a player in a game is still listed: {ready:?}");
    }

    // -----------------------------------------------------------------------
    // 8. Running out of time
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn slow_player_can_be_timed_out() {
        let game = Game::setup().await;
        let limit = MIN_TURN_LIMIT_SECS;

        for bad in [0, limit - 1, u32::MAX] {
            let input = CreateGameInviteInput {
                guest: game.bob_key(),
                turn_limit_secs: Some(bad),
            };
            let result: Result<ActionHash, String> =
                game.try_call(0, "create_game_invite", input).await;
            assert!(result.is_err(), "a limit of {bad}s should be refused");
        }

        let game_hash = game
            .start_timed(&right_fleet(), &left_fleet(), Some(limit))
            .await;
        let state = game.state(0, &game_hash).await;
        assert!(state.turn_deadline.is_some(), "the host's clock is running");

        game.play_turn(0, &game_hash, "A0", &left_fleet()).await;
        let fired_at = std::time::Instant::now();

        // It is Bob's move, and he has only just been given it.
        for who in 0..2 {
            let early: Result<ActionHash, String> =
                game.try_call(who, "claim_timeout", game_hash.clone()).await;
            assert!(early.is_err(), "claimed too early by {who}: {early:?}");
        }

        let wait = std::time::Duration::from_secs(u64::from(limit) + 6);
        tokio::time::sleep(wait.saturating_sub(fired_at.elapsed())).await;

        // Bob cannot claim his own delay. Alice can.
        let own: Result<ActionHash, String> =
            game.try_call(1, "claim_timeout", game_hash.clone()).await;
        assert!(own.is_err());
        let _: ActionHash = game.call(0, "claim_timeout", game_hash.clone()).await;
        game.sync().await;

        for who in 0..2 {
            let state = game.state(who, &game_hash).await;
            assert_eq!(state.winner, Some(game.alice_key()));
            assert_eq!(state.ended_by, Some(EndReason::TurnTimeout));
            assert_eq!(state.status, GameStatus::Reveal);
        }
        let late: Result<ActionHash, String> = game
            .try_call(
                1,
                "fire_shot",
                FireShotInput {
                    game_hash,
                    coordinate: "B0".into(),
                },
            )
            .await;
        assert!(late.is_err(), "the game is over");
    }

    // -----------------------------------------------------------------------
    // 9. Resigning, cancelling and declining
    // -----------------------------------------------------------------------

    #[tokio::test(flavor = "multi_thread")]
    async fn resigning_and_cancelling() {
        let game = Game::setup().await;

        // The host calls off an invite; the guest no longer sees it.
        let cancelled = game.invite(None).await;
        let _: ActionHash = game.call(0, "resign_game", cancelled.clone()).await;
        game.sync().await;
        let pending: Vec<PendingInvite> = game.call(1, "get_pending_invites", ()).await;
        assert!(pending.is_empty(), "cancelled invite still pending: {pending:?}");
        let state = game.state(1, &cancelled).await;
        assert_eq!(state.status, GameStatus::Cancelled);
        assert_eq!(state.winner, None);
        let result: Result<ActionHash, String> =
            game.try_call(1, "accept_invite", cancelled).await;
        assert!(result.is_err());

        // Until a player has moved, giving up only cancels, even with both boards
        // sealed.
        let unplayed = game.start(&right_fleet(), &left_fleet()).await;
        let _: ActionHash = game.call(1, "resign_game", unplayed.clone()).await;
        game.sync().await;
        let state = game.state(0, &unplayed).await;
        assert_eq!(state.ended_by, Some(EndReason::Cancelled));

        // After that, resigning is losing.
        let game_hash = game.start(&right_fleet(), &left_fleet()).await;
        game.play_turn(0, &game_hash, "A0", &left_fleet()).await;
        let no_limit: Result<ActionHash, String> =
            game.try_call(1, "claim_timeout", game_hash.clone()).await;
        assert!(no_limit.is_err(), "there is no limit to run out of");
        let _: ActionHash = game.call(1, "resign_game", game_hash.clone()).await;
        game.sync().await;
        let state = game.state(0, &game_hash).await;
        assert_eq!(state.winner, Some(game.alice_key()));
        assert_eq!(state.ended_by, Some(EndReason::Resigned));
        let again: Result<ActionHash, String> =
            game.try_call(0, "resign_game", game_hash.clone()).await;
        assert!(again.is_err(), "it is already over");

        // The winner still has to show that they did not deny any hits.
        assert!(state.reveal_deadline.is_some());
        let early: Result<ActionHash, String> =
            game.try_call(1, "claim_timeout", game_hash.clone()).await;
        assert!(early.unwrap_err().contains("still has time left"));
        let reveal = RevealBoardInput {
            game_hash: game_hash.clone(),
            ships: right_fleet(),
            salt: salt(1),
        };
        let _: ActionHash = game.call(0, "reveal_board", reveal).await;
        game.sync().await;
        let state = game.state(1, &game_hash).await;
        assert_eq!(state.reveal_deadline, None);
        assert_eq!(state.winner, Some(game.alice_key()));
    }

    // -----------------------------------------------------------------------
    // 10. A modified client
    // -----------------------------------------------------------------------

    /// Everything here goes around the coordinator's own checks.
    #[tokio::test(flavor = "multi_thread")]
    async fn modified_client_cannot_cheat() {
        let game = Game::setup_with(raw_dna_path()).await;
        let limit = 60;
        let game_hash = game
            .start_timed(&right_fleet(), &left_fleet(), Some(limit))
            .await;

        let shot = |who: usize, turn: u32, coordinate: &str, previous: &ActionHash| Shot {
            game_hash: game_hash.clone(),
            turn,
            coordinate: coordinate.into(),
            shooter: if who == 0 { game.alice_key() } else { game.bob_key() },
            previous: previous.clone(),
        };
        let assert_invalid = |what: &str, why: &str, result: Result<ActionHash, String>| {
            let e = result.expect_err(what);
            assert!(e.contains(why), "{what}: refused for the wrong reason: {e}");
        };

        // The opening shot has to follow the guest's board.
        let r = game.raw(0, "raw_shot", shot(0, 0, "A0", &game_hash)).await;
        assert_invalid("unanchored first shot", "must follow the guest", r);

        // Turn 0, played properly.
        let first: ActionHash = game
            .call(
                0,
                "fire_shot",
                FireShotInput {
                    game_hash: game_hash.clone(),
                    coordinate: "A0".into(),
                },
            )
            .await;
        game.sync().await;
        let _: ActionHash = game
            .call(
                1,
                "answer_shot_with_board",
                AnswerShotInput {
                    shot_hash: first.clone(),
                    ships: left_fleet(),
                },
            )
            .await;
        game.sync().await;

        // Alice may not take Bob's turn, or skip over it.
        let r = game.raw(0, "raw_shot", shot(0, 1, "A1", &first)).await;
        assert_invalid("taking the other player's turn", "belongs to the other player", r);
        let r = game.raw(0, "raw_shot", shot(0, 2, "A1", &first)).await;
        assert_invalid("skipping a turn", "must follow the answer", r);

        // Nor claim on time before it is up.
        let r = game
            .raw(
                0,
                "raw_claim",
                TimeoutClaim {
                    game_hash: game_hash.clone(),
                    since: first.clone(),
                },
            )
            .await;
        assert_invalid("early claim", "has not run out", r);

        // Bob plays on. The app refuses a repeat shot...
        game.play_turn(1, &game_hash, "B0", &right_fleet()).await;
        let repeat: Result<ActionHash, String> = game
            .try_call(
                0,
                "fire_shot",
                FireShotInput {
                    game_hash: game_hash.clone(),
                    coordinate: "A0".into(),
                },
            )
            .await;
        assert_invalid("repeat shot", "already fired", repeat);

        // ...and a second board contradicts the first, which loses the game.
        assert_eq!(game.state(0, &game_hash).await.ended_by, None);
        game.raw(
            0,
            "raw_commitment",
            BoardCommitment {
                game_hash: game_hash.clone(),
                board_hash: compute_board_hash(&left_fleet(), &salt(9)),
            },
        )
        .await
        .expect("no single record is wrong, so validation accepts it");
        game.sync().await;
        let state = game.state(1, &game_hash).await;
        assert_eq!(state.winner, Some(game.bob_key()));
        assert_eq!(state.ended_by, Some(EndReason::RuleBroken));
        let v: GameVerification = game.call(1, "verify_game", game_hash.clone()).await;
        assert!(v.host.broke_rules && !v.guest.broke_rules && !v.verified);
    }
    /// A host who never seals a board cannot start the guest's clock.
    #[tokio::test(flavor = "multi_thread")]
    async fn unsealed_host_cannot_win_on_time() {
        let game = Game::setup_with(raw_dna_path()).await;
        let limit = MIN_TURN_LIMIT_SECS;
        let game_hash = game.invite(Some(limit)).await;
        game.sync().await;
        let _: ActionHash = game.call(1, "accept_invite", game_hash.clone()).await;
        let seal = CommitBoardInput {
            game_hash: game_hash.clone(),
            board_hash: compute_board_hash(&left_fleet(), &salt(2)),
        };
        let guest_board: ActionHash = game.call(1, "commit_board", seal).await;
        game.sync().await;

        let shot = Shot {
            game_hash: game_hash.clone(),
            turn: 0,
            coordinate: "A0".into(),
            shooter: game.alice_key(),
            previous: guest_board,
        };
        let shot = game.raw(0, "raw_shot", shot).await.expect("validation allows it");
        game.sync().await;
        let answer = AnswerShotInput { shot_hash: shot.clone(), ships: left_fleet() };
        let r: Result<ActionHash, String> =
            game.try_call(1, "answer_shot_with_board", answer).await;
        assert!(r.unwrap_err().contains("both boards must be sealed"));

        tokio::time::sleep(std::time::Duration::from_secs(u64::from(limit) + 1)).await;
        let claim = TimeoutClaim { game_hash: game_hash.clone(), since: shot };
        game.raw(0, "raw_claim", claim).await.expect("validation allows it");
        game.sync().await;
        for who in 0..2 {
            let state = game.state(who, &game_hash).await;
            assert_eq!(state.ended_by, None);
            assert_eq!(state.status, GameStatus::WaitingForBoards);
        }
    }

    /// Thousands of junk records would slow every read, so they forfeit the game.
    #[tokio::test(flavor = "multi_thread")]
    async fn flooding_a_game_forfeits_it() {
        let game = Game::setup_with(raw_dna_path()).await;
        let game_hash = game.start(&right_fleet(), &left_fleet()).await;
        game.play_turn(0, &game_hash, "A0", &left_fleet()).await;

        let count = MAX_RECORDS_PER_PLAYER as u32;
        let _: () = game.conductors[0]
            .call(&game.alice.zome("raw"), "raw_flood", (game_hash.clone(), count))
            .await;
        // That many records take a while to spread.
        await_consistency_s(300, [&game.alice, &game.bob])
            .await
            .expect("conductors failed to reach consistency");
        for who in 0..2 {
            let state = game.state(who, &game_hash).await;
            assert_eq!(state.winner, Some(game.bob_key()));
            assert_eq!(state.ended_by, Some(EndReason::RuleBroken));
        }
    }

    /// Validation ignores fields it does not know, so a record can carry megabytes of
    /// junk, and every read of the game would load it all.
    #[tokio::test(flavor = "multi_thread")]
    async fn padding_a_game_forfeits_it() {
        let game = Game::setup_with(raw_dna_path()).await;
        let game_hash = game.start(&right_fleet(), &left_fleet()).await;
        game.play_turn(0, &game_hash, "A0", &left_fleet()).await;

        let board = BoardCommitment {
            game_hash: game_hash.clone(),
            board_hash: compute_board_hash(&right_fleet(), &salt(1)),
        };
        let _: () = game.conductors[0]
            .call(&game.alice.zome("raw"), "raw_padding", (board, 3u32, 1_000_000u32))
            .await;
        await_consistency_s(300, [&game.alice, &game.bob])
            .await
            .expect("conductors failed to reach consistency");
        for who in 0..2 {
            let state = game.state(who, &game_hash).await;
            assert_eq!(state.winner, Some(game.bob_key()));
            assert_eq!(state.ended_by, Some(EndReason::RuleBroken));
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn forged_signals_are_dropped() {
        let game = Game::setup_with(raw_dna_path()).await;
        let game_hash = game.start(&right_fleet(), &left_fleet()).await;
        // A game of Bob's that has nothing to do with Alice.
        let friend = AgentPubKey::from_raw_36(vec![7; 36]);
        let other_game: ActionHash = game
            .call(
                1,
                "create_game_invite",
                CreateGameInviteInput { guest: friend.clone(), turn_limit_secs: None },
            )
            .await;

        let mut signals = game.conductors[1].subscribe_to_app_signals("battleship".into());
        let send = |signal: ForgedSignal| {
            let input = (game.bob_key(), signal);
            async { game.conductors[0].call::<_, ()>(&game.alice.zome("raw"), "raw_signal", input).await }
        };
        // In a friend's name, in Bob's own name, and about someone else's game.
        send(ForgedSignal::Invited {
            game_hash: game_hash.clone(),
            host: friend.clone(),
            turn_limit_secs: None,
        })
        .await;
        send(ForgedSignal::BoardRevealed {
            game_hash: game_hash.clone(),
            revealer: game.bob_key(),
        })
        .await;
        send(ForgedSignal::GameOver { game_hash: other_game }).await;
        // The last one is genuine, so it is the only one to arrive.
        send(ForgedSignal::GameOver { game_hash: game_hash.clone() }).await;

        let wait = std::time::Duration::from_secs(20);
        let first = tokio::time::timeout(wait, signals.recv())
            .await
            .expect("the genuine signal arrives")
            .unwrap();
        let Signal::App { signal, .. } = first else {
            panic!("unexpected signal {first:?}");
        };
        match signal.into_inner().decode::<BattleshipSignal>().unwrap() {
            BattleshipSignal::GameOver { game_hash: heard } => assert_eq!(heard, game_hash),
            other => panic!("a forged signal got through: {other:?}"),
        }
        assert!(signals.try_recv().is_err(), "nothing else arrives");
    }
}
