//! Ways a modified app could try to take a win it did not earn, by lying about
//! its own clock, holding records back, or attaching ones that do not count.
//!
//!   cargo test -p battleship --test stolen_wins
//!
//! Times are seconds on the honest player's clock. A cheat may date their own
//! records however they like, so `at` is given for every record.

use battleship::replay::{replay, EndReason, Fact, Facts};
use battleship_integrity::*;
use hdk::prelude::*;

const HOST: u8 = 1;
const GUEST: u8 = 2;
const LIMIT: i64 = 60;
const DAY: i64 = REVEAL_LIMIT_SECS as i64;

fn agent(n: u8) -> AgentPubKey {
    AgentPubKey::from_raw_36(vec![n; 36])
}
fn hash(n: u32) -> ActionHash {
    let mut raw = vec![0u8; 36];
    raw[..4].copy_from_slice(&n.to_be_bytes());
    ActionHash::from_raw_36(raw)
}
/// Rows A, C, E, G and I, from the left.
fn fleet() -> Vec<ShipPlacement> {
    FLEET
        .iter()
        .enumerate()
        .map(|(i, t)| ShipPlacement { ship_type: *t, row: 2 * i as u8, col: 0, horizontal: true })
        .collect()
}

struct Table {
    facts: Facts,
    next_hash: u32,
}

impl Table {
    fn new(limit: Option<i64>) -> Self {
        Self {
            facts: Facts::new(agent(HOST), agent(GUEST), limit.map(|l| l as u32)),
            next_hash: 1,
        }
    }
    fn fact<T>(&mut self, who: u8, at: i64, entry: T) -> Fact<T> {
        self.next_hash += 1;
        Fact {
            author: agent(who),
            at: Timestamp::from_micros(at * 1_000_000),
            hash: hash(self.next_hash),
            entry,
        }
    }
    fn commit(&mut self, who: u8, at: i64) -> ActionHash {
        let board_hash = compute_board_hash(&fleet(), &[who; SALT_LEN]);
        let f = self.fact(who, at, BoardCommitment { game_hash: hash(0), board_hash });
        self.facts.commitments.push(f.clone());
        f.hash
    }
    fn fire(&mut self, turn: u32, coordinate: &str, at: i64) -> ActionHash {
        let who = if turn % 2 == 0 { HOST } else { GUEST };
        let f = self.fact(
            who,
            at,
            Shot {
                game_hash: hash(0),
                turn,
                coordinate: coordinate.into(),
                shooter: agent(who),
                previous: hash(0),
            },
        );
        self.facts.shots.push(f.clone());
        f.hash
    }
    /// Answered honestly: both players use the same layout.
    fn answer(&mut self, shot: &ActionHash, at: i64) -> ActionHash {
        let s = self.facts.shots.iter().find(|s| &s.hash == shot).unwrap().clone();
        let who = if s.author == agent(HOST) { GUEST } else { HOST };
        let (row, col) = parse_coordinate(&s.entry.coordinate).unwrap();
        let ship = ship_at(&fleet(), row, col);
        let f = self.fact(
            who,
            at,
            ShotResult { shot_hash: shot.clone(), hit: ship.is_some(), ship, shooter: s.author },
        );
        self.facts.results.push(f.clone());
        f.hash
    }
    fn claim(&mut self, who: u8, since: &ActionHash, at: i64) {
        let f = self.fact(who, at, TimeoutClaim { game_hash: hash(0), since: since.clone() });
        self.facts.claims.push(f);
    }
    fn resign(&mut self, who: u8, at: i64) {
        let f = self.fact(who, at, Resignation { game_hash: hash(0) });
        self.facts.resignations.push(f);
    }
    fn reveal(&mut self, who: u8, at: i64) {
        let f = self.fact(
            who,
            at,
            BoardReveal { game_hash: hash(0), ships: fleet(), salt: vec![who; SALT_LEN] },
        );
        self.facts.reveals.push(f);
    }
    /// Host hits every cell and guest only misses, one second per record. Stops
    /// before the last answer. `guest_at` turns the true time of each of the
    /// guest's records into the time they are dated. Returns the guest's shots,
    /// the unanswered shot, and the time.
    fn play_to_last_shot(
        &mut self,
        mut now: i64,
        guest_at: impl Fn(i64) -> i64,
    ) -> (Vec<ActionHash>, ActionHash, i64) {
        let cells: Vec<_> = fleet().iter().flat_map(|s| s.cells().unwrap()).collect();
        let mut guest_shots = vec![];
        for (i, (row, col)) in cells.iter().enumerate() {
            let turn = 2 * i as u32;
            now += 1;
            let shot = self.fire(turn, &format_coordinate(*row, *col), now);
            if i + 1 == cells.len() {
                return (guest_shots, shot, now);
            }
            now += 1;
            self.answer(&shot, guest_at(now));
            now += 1;
            let miss = format_coordinate(1 + 2 * (i as u8 / 10), i as u8 % 10);
            let back = self.fire(turn + 1, &miss, guest_at(now));
            now += 1;
            self.answer(&back, now);
            guest_shots.push(back);
        }
        unreachable!()
    }
    fn outcome(&self) -> Option<(Option<AgentPubKey>, EndReason)> {
        replay(&self.facts).ending.map(|e| (e.winner, e.reason))
    }
}

fn won(who: u8, reason: EndReason) -> Option<(Option<AgentPubKey>, EndReason)> {
    Some((Some(agent(who)), reason))
}

// ---------------------------------------------------------------------------
// "You never revealed your board"
// ---------------------------------------------------------------------------

/// The loser keeps the answer that sinks their fleet for a day, then publishes
/// it together with the claim. The winner can only reveal after that.
#[test]
fn withheld_last_answer_does_not_beat_a_reveal() {
    let mut t = Table::new(None);
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let (_, last_shot, now) = t.play_to_last_shot(2, |at| at);
    let last = t.answer(&last_shot, now + 1);
    t.claim(GUEST, &last, now + 1 + DAY);
    t.reveal(HOST, now + 5 + DAY);
    assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
}

/// The loser's clock runs a day behind, so the claim is dated before a reveal
/// that was made at once.
#[test]
fn backdated_reveal_claim_does_not_beat_a_reveal() {
    let mut t = Table::new(None);
    t.commit(HOST, 1);
    t.commit(GUEST, 2 - DAY);
    let (_, last_shot, now) = t.play_to_last_shot(2, |at| at - 2 * DAY);
    let last = t.answer(&last_shot, now - 2 * DAY);
    t.claim(GUEST, &last, now);
    // Even before the winner's reveal arrives, no day has passed.
    assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
    t.reveal(HOST, now + 2);
    assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
}

/// The guest denies every hit until the host gives up. Nobody would ever see the
/// guest's board, and so the lie, unless a win by resignation has to be proved too.
#[test]
fn a_liar_who_is_resigned_to_must_still_open_their_board() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let mut answer = None;
    for (i, cell) in ["A0", "A1", "A2", "A3"].into_iter().enumerate() {
        let (turn, at) = (2 * i as u32, 10 * i as i64 + 3);
        let shot = t.fire(turn, cell, at);
        t.answer(&shot, at + 1);
        let denied = t.facts.results.last_mut().unwrap();
        (denied.entry.hit, denied.entry.ship) = (false, None);
        let back = t.fire(turn + 1, &format_coordinate(1, i as u8), at + 2);
        answer = Some(t.answer(&back, at + 3));
    }
    t.resign(HOST, 50);
    assert_eq!(t.outcome(), won(GUEST, EndReason::Resigned));
    let answer = answer.unwrap();
    t.claim(HOST, &answer, 49 + DAY);
    assert_eq!(t.outcome(), won(GUEST, EndReason::Resigned), "a day has not passed");
    t.claim(HOST, &answer, 50 + DAY);
    assert_eq!(t.outcome(), won(HOST, EndReason::RevealTimeout));
    // Opening the board shows the lie.
    t.reveal(GUEST, 60 + DAY);
    assert_eq!(t.outcome(), won(HOST, EndReason::RuleBroken));
}

/// Resigning and then claiming does not beat an honest winner, however late.
#[test]
fn an_honest_player_keeps_a_win_by_resignation() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let a = t.fire(0, "A0", 3);
    t.answer(&a, 4);
    let b = t.fire(1, "B0", 5);
    let answer = t.answer(&b, 6);
    t.resign(HOST, 7);
    t.claim(HOST, &answer, 7 + DAY);
    t.reveal(GUEST, 7 + 3 * DAY);
    assert_eq!(t.outcome(), won(GUEST, EndReason::Resigned));
}

// ---------------------------------------------------------------------------
// "You ran out of time"
// ---------------------------------------------------------------------------

/// The host never seals a board, so the guest's app never lets them reply.
#[test]
fn no_timeout_before_both_boards_are_sealed() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(GUEST, 1);
    let shot = t.fire(0, "A0", 2);
    t.claim(HOST, &shot, 2 + LIMIT);
    assert_eq!(t.outcome(), None);
    // Sealing one afterwards starts the clock then, not before.
    t.commit(HOST, 3 + LIMIT);
    assert_eq!(t.outcome(), None);
}

/// KNOWN HOLE, whatever the limit: the host keeps a move until the limit has passed,
/// then sends it together with a claim. The guest never had a chance to reply, but
/// the same records also come from a guest who was simply slow, and nothing in them
/// tells the two apart. If this test fails, the hole is closed: update the README.
#[test]
fn a_held_back_move_still_wins_on_time() {
    let week = i64::from(MAX_TURN_LIMIT_SECS);
    let mut t = Table::new(Some(week));
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let held_back = t.fire(0, "A0", 3);
    t.claim(HOST, &held_back, 3 + week);
    assert_eq!(t.outcome(), won(HOST, EndReason::TurnTimeout));
}

/// Shot and claim are both dated a minute early, so that no reply can be in time.
#[test]
fn backdated_shot_does_not_shorten_the_opponents_time() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1 - 10 * LIMIT);
    t.commit(GUEST, 2);
    let first = t.fire(0, "A0", 3);
    t.answer(&first, 4);
    t.fire(1, "B0", 100); // the guest moves, honestly, at 100
    let theirs = t.facts.shots[1].hash.clone();
    t.answer(&theirs, 100 - LIMIT);
    let backdated = t.fire(2, "A1", 100 - LIMIT);
    t.claim(HOST, &backdated, 100);
    assert_eq!(t.outcome(), None, "the guest has had no time at all");
    t.answer(&backdated, 101);
    t.fire(3, "B1", 102);
    assert_eq!(t.outcome(), None);
}

/// Having lost, the guest claims that some earlier reply came too late.
#[test]
fn a_finished_game_is_not_reopened_by_an_old_claim() {
    // Dating everything a minute early makes each prompt reply look late.
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1);
    t.commit(GUEST, 2 - LIMIT);
    let early = |at| at - LIMIT - 1;
    let (shots, last_shot, now) = t.play_to_last_shot(2, early);
    t.answer(&last_shot, early(now + 1));
    assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
    for shot in &shots {
        let fired = t.facts.shots.iter().find(|s| &s.hash == shot).unwrap().at.as_micros();
        t.claim(GUEST, shot, fired / 1_000_000 + LIMIT);
    }
    assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
}

/// The host really was slow once, but the guest played on instead of claiming.
#[test]
fn playing_on_gives_up_the_claim() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let a = t.fire(0, "A0", 3);
    t.answer(&a, 4);
    let b = t.fire(1, "B0", 5);
    t.answer(&b, 100);
    let c = t.fire(2, "A1", 100);
    t.answer(&c, 101);
    t.claim(GUEST, &b, 5 + LIMIT);
    assert_eq!(t.outcome(), None);
}

/// Resign to make the opponent stop playing, then claim that they stopped.
#[test]
fn a_player_who_resigned_cannot_claim() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let a = t.fire(0, "A0", 3);
    t.claim(HOST, &a, 3 + LIMIT);
    t.resign(HOST, 4 + LIMIT);
    assert_eq!(t.outcome(), won(GUEST, EndReason::Resigned));
}

/// The host seals the same board many times over, which is harmless in itself, but
/// links only the newest. Linking an older one after each claim moved the start of
/// the clock to another record, so that the claim named the wrong one.
#[test]
fn sealing_the_same_board_again_does_not_undo_a_claim() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(GUEST, 1);
    let held_back = { t.commit(HOST, 2); t.facts.commitments.pop().unwrap() };
    let board = t.commit(HOST, 3);
    t.claim(GUEST, &board, 3 + LIMIT);
    assert_eq!(t.outcome(), won(GUEST, EndReason::TurnTimeout));
    t.facts.commitments.push(held_back);
    assert_eq!(t.outcome(), won(GUEST, EndReason::TurnTimeout));
}

/// A reply is late only once the whole limit has passed.
#[test]
fn a_claim_made_too_early_is_void() {
    let mut t = Table::new(Some(LIMIT));
    t.commit(HOST, 1);
    t.commit(GUEST, 2);
    let a = t.fire(0, "A0", 3);
    t.claim(HOST, &a, 2 + LIMIT);
    assert_eq!(t.outcome(), None);
    t.claim(HOST, &a, 3 + LIMIT);
    assert_eq!(t.outcome(), won(HOST, EndReason::TurnTimeout));
}

// ---------------------------------------------------------------------------
// Resigning and cancelling
// ---------------------------------------------------------------------------

/// A loser whose clock is behind "cancels" a game that they played to the end.
#[test]
fn a_played_game_cannot_be_cancelled() {
    let mut t = Table::new(None);
    t.commit(HOST, 100);
    t.commit(GUEST, 1);
    let (_, last_shot, _) = t.play_to_last_shot(100, |_| 1);
    t.answer(&last_shot, 1);
    t.resign(GUEST, 1);
    assert_eq!(t.outcome().unwrap().0, Some(agent(HOST)));
}

/// The host gives up waiting and cancels. The guest then seals a board dated
/// before that, to make it count as resigning.
#[test]
fn cancelling_is_not_turned_into_a_loss() {
    let mut t = Table::new(None);
    t.commit(HOST, 1);
    t.resign(HOST, 100);
    t.commit(GUEST, 50);
    assert_eq!(t.outcome(), Some((None, EndReason::Cancelled)));
}
