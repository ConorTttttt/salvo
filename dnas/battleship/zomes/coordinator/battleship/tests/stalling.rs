//! Games where the losing player stops answering, driven through the public
//! `replay` API.
//!
//!   cargo test -p battleship --test stalling

use battleship::replay::{replay, EndReason, Fact, Facts};
use battleship_integrity::*;
use hdk::prelude::*;

fn agent(n: u8) -> AgentPubKey {
    AgentPubKey::from_raw_36(vec![n; 36])
}
fn hash(n: u32) -> ActionHash {
    let mut raw = vec![0u8; 36];
    raw[..4].copy_from_slice(&n.to_be_bytes());
    ActionHash::from_raw_36(raw)
}

const HOST: u8 = 1;
const GUEST: u8 = 2;

/// Minimal clone of the in-crate test table, but only touching public items.
struct Table {
    facts: Facts,
    now: i64,
    next_hash: u32,
}
impl Table {
    fn new(limit: Option<u32>) -> Self {
        Self { facts: Facts::new(agent(HOST), agent(GUEST), limit), now: 0, next_hash: 1 }
    }
    fn fact<T>(&mut self, who: u8, entry: T) -> Fact<T> {
        self.now += 1;
        self.next_hash += 1;
        Fact { author: agent(who), at: Timestamp::from_micros(self.now * 1_000_000), hash: hash(self.next_hash), entry }
    }
    fn commit(&mut self, who: u8, ships: &[ShipPlacement], salt: u8) {
        let f = self.fact(who, BoardCommitment { game_hash: hash(0), board_hash: compute_board_hash(ships, &[salt; SALT_LEN]) });
        self.facts.commitments.push(f);
    }
    fn fire(&mut self, turn: u32, at: &str) -> ActionHash {
        let who = if turn % 2 == 0 { HOST } else { GUEST };
        let f = self.fact(who, Shot { game_hash: hash(0), turn, coordinate: at.into(), shooter: agent(who), previous: hash(0) });
        self.facts.shots.push(f.clone());
        f.hash
    }
    fn answer(&mut self, turn: u32, shot: &ActionHash, ship: Option<ShipType>) {
        let (shooter, defender) = if turn % 2 == 0 { (HOST, GUEST) } else { (GUEST, HOST) };
        let f = self.fact(defender, ShotResult { shot_hash: shot.clone(), hit: ship.is_some(), ship, shooter: agent(shooter) });
        self.facts.results.push(f);
    }
    fn outcome(&self) -> Option<(Option<AgentPubKey>, EndReason)> {
        replay(&self.facts).ending.map(|e| (e.winner, e.reason))
    }
}

fn fleet() -> Vec<ShipPlacement> {
    FLEET.iter().enumerate().map(|(i, t)| ShipPlacement { ship_type: *t, row: 2 * i as u8, col: 0, horizontal: true }).collect()
}

/// Why the app no longer offers "no time limit": a player who never answers the
/// shot that would sink their fleet leaves such a game without a result.
#[test]
fn stalling_defender_freezes_a_no_limit_game() {
    let mut t = Table::new(None); // host set "No time limit"
    t.commit(HOST, &fleet(), 1);
    t.commit(GUEST, &fleet(), 2);

    // Host fires at all 17 of the guest's cells; guest answers the first 16
    // honestly (all hits) but never answers the 17th.
    let cells: Vec<(u8, u8)> = fleet().iter().flat_map(|s| s.cells().unwrap()).collect();
    for (i, (row, col)) in cells.iter().enumerate() {
        let host_turn = 2 * i as u32;
        let shot = t.fire(host_turn, &format_coordinate(*row, *col));
        if i < cells.len() - 1 {
            t.answer(host_turn, &shot, ship_at(&fleet(), *row, *col)); // hit
            // guest fires a harmless, DISTINCT miss back (odd rows 1/3 never
            // hold host ships) so it becomes host's turn again.
            let mr = 1 + 2 * (i as u8 / 9); // row 1, then row 3
            let mc = i as u8 % 9;           // 0..8
            let g = t.fire(host_turn + 1, &format_coordinate(mr, mc));
            t.answer(host_turn + 1, &g, None);
        }
        // On the final (17th) cell the guest NEVER answers.
    }

    let r = replay(&t.facts);
    // The 17th hit was never conceded, so the fleet is not "sunk":
    assert_eq!(t.outcome(), None, "no ending: the win is blocked");
    // And with no turn limit there is no deadline, so claim_timeout() in the
    // coordinator returns 'this game has no turn limit' — the game is stuck.
    assert!(r.ending.is_none());
}

/// The baseline: once every shot is answered, the win is recorded. This does not
/// cover timeout claims.
#[test]
fn answering_the_last_shot_records_the_win() {
    let mut t = Table::new(Some(60));
    t.commit(HOST, &fleet(), 1);
    t.commit(GUEST, &fleet(), 2);
    let cells: Vec<(u8, u8)> = fleet().iter().flat_map(|s| s.cells().unwrap()).collect();
    for (i, (row, col)) in cells.iter().enumerate() {
        let host_turn = 2 * i as u32;
        let shot = t.fire(host_turn, &format_coordinate(*row, *col));
        t.answer(host_turn, &shot, ship_at(&fleet(), *row, *col));
        if i < cells.len() - 1 {
            let g = t.fire(host_turn + 1, &format_coordinate(1, i as u8 % 10));
            t.answer(host_turn + 1, &g, None);
        }
    }
    let (winner, reason) = t.outcome().expect("game should be over");
    assert_eq!(reason, EndReason::FleetSunk);
    assert_eq!(winner, Some(agent(HOST)), "host sank the fleet");
}

/// With a limit, the same stall loses the game.
#[test]
fn stalling_loses_a_timed_game() {
    let mut t = Table::new(Some(60));
    t.commit(HOST, &fleet(), 1);
    t.commit(GUEST, &fleet(), 2);
    let since = t.fire(0, "A0");
    t.now += 60;
    let claim = t.fact(HOST, TimeoutClaim { game_hash: hash(0), since });
    t.facts.claims.push(claim);
    assert_eq!(t.outcome(), Some((Some(agent(HOST)), EndReason::TurnTimeout)));
}
