//! The referee: one pure function that turns a game's signed records into a
//! verdict on what happened.
//!
//! `get_game_state` and `verify_game` both use [`replay`], so what a player
//! sees during the game and what the audit says afterwards cannot disagree.
//! It reads no clock and makes no host calls: two peers holding the same
//! records always reach the same verdict, whatever order they arrived in.
//!
//! Integrity validation has already proved that every record is from one of the
//! two players and that shots follow each other in turn order. What is left
//! needs more than one record at a time: contradictions, repeated shots,
//! answers that do not match the revealed board, and who won.
//!
//! A record may be missing because it has not synced yet. That is never treated
//! as a violation, only as a move that has not been made.

use battleship_integrity::*;
use hdk::prelude::*;

/// A signed record, reduced to what the rules look at.
#[derive(Clone, Debug)]
pub struct Fact<T> {
    pub author: AgentPubKey,
    pub at: Timestamp,
    pub hash: ActionHash,
    pub entry: T,
}

/// Every record of one game.
#[derive(Clone, Debug)]
pub struct Facts {
    pub host: AgentPubKey,
    pub guest: AgentPubKey,
    pub turn_limit_secs: Option<u32>,
    pub commitments: Vec<Fact<BoardCommitment>>,
    pub shots: Vec<Fact<Shot>>,
    pub results: Vec<Fact<ShotResult>>,
    pub reveals: Vec<Fact<BoardReveal>>,
    pub resignations: Vec<Fact<Resignation>>,
    pub claims: Vec<Fact<TimeoutClaim>>,
}

impl Facts {
    pub fn new(host: AgentPubKey, guest: AgentPubKey, turn_limit_secs: Option<u32>) -> Self {
        Self {
            host,
            guest,
            turn_limit_secs,
            commitments: vec![],
            shots: vec![],
            results: vec![],
            reveals: vec![],
            resignations: vec![],
            claims: vec![],
        }
    }

    /// The other player. `agent` must be one of the two.
    pub fn opponent(&self, agent: &AgentPubKey) -> AgentPubKey {
        if agent == &self.host {
            self.guest.clone()
        } else {
            self.host.clone()
        }
    }

    /// Which player fires on `turn`. Host takes the even turns starting at 0.
    pub fn shooter_for_turn(&self, turn: u32) -> AgentPubKey {
        if turn % 2 == 0 {
            self.host.clone()
        } else {
            self.guest.clone()
        }
    }
}

/// Why a game is over.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EndReason {
    /// All 17 cells of the loser's fleet were hit.
    FleetSunk,
    Resigned,
    /// The loser ran out of time to move.
    TurnTimeout,
    /// The winner never opened their board, so forfeited.
    RevealTimeout,
    /// The records prove the loser cheated.
    RuleBroken,
    /// The records prove both players cheated. Nobody wins.
    BothBrokeRules,
    /// Called off before both boards were sealed. Nobody wins.
    Cancelled,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ending {
    pub winner: Option<AgentPubKey>,
    pub reason: EndReason,
    pub at: Timestamp,
}

/// One turn: a shot, and its answer once there is one.
#[derive(Clone, Debug)]
pub struct Move {
    pub shot: Fact<Shot>,
    pub answer: Option<Fact<ShotResult>>,
}

/// What one player committed to, revealed, and provably did wrong.
#[derive(Clone, Debug, Default)]
pub struct Conduct {
    pub commitment: Option<Fact<BoardCommitment>>,
    pub reveal: Option<Fact<BoardReveal>>,
    /// `None` until the player has both committed and revealed.
    pub commitment_matches: Option<bool>,
    /// `None` until the player has both committed and revealed.
    pub answers_match_board: Option<bool>,
    /// Each one is proved by this player's own signatures.
    pub violations: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Replay {
    pub host: Conduct,
    pub guest: Conduct,
    /// In turn order, with no gaps.
    pub moves: Vec<Move>,
    pub ending: Option<Ending>,
    /// The record that started the current player's clock, if one is running.
    pub clock: Option<(ActionHash, Timestamp)>,
    /// The final hit, while the winner still owes a reveal.
    pub reveal_clock: Option<(ActionHash, Timestamp)>,
}

/// Oldest first; ties broken by hash so every peer agrees.
fn in_order<T>(mut facts: Vec<&Fact<T>>) -> Vec<&Fact<T>> {
    facts.sort_by(|a, b| (a.at, &a.hash).cmp(&(b.at, &b.hash)));
    facts
}

fn by<'a, T>(facts: &'a [Fact<T>], author: &AgentPubKey) -> Vec<&'a Fact<T>> {
    in_order(facts.iter().filter(|f| &f.author == author).collect())
}

pub fn replay(facts: &Facts) -> Replay {
    let mut host = conduct(facts, &facts.host);
    let mut guest = conduct(facts, &facts.guest);
    let (moves, sunk) = play(facts, &mut host, &mut guest);
    audit_answers(&facts.host, &mut host, &moves);
    audit_answers(&facts.guest, &mut guest, &moves);

    // The first shot can be fired once the later of the two boards is sealed.
    let opening = match (&host.commitment, &guest.commitment) {
        (Some(h), Some(g)) => {
            let later = if (h.at, &h.hash) > (g.at, &g.hash) { h } else { g };
            Some((later.hash.clone(), later.at))
        }
        _ => None,
    };

    let mut ending = [
        sunk.clone().map(|(ending, _)| ending),
        resignation(facts, opening.as_ref().map(|(_, at)| *at)),
        turn_timeout(facts, &moves, opening.as_ref().map(|(hash, _)| hash)),
    ]
    .into_iter()
    .flatten()
    // Whatever happened first ended the game.
    .min_by_key(|e| e.at);

    // A winner who will not open their board forfeits.
    let mut reveal_clock = None;
    if let (Some(e), Some((_, last_hit))) = (&ending, &sunk) {
        if let (EndReason::FleetSunk, Some(winner)) = (e.reason, &e.winner) {
            let loser = facts.opponent(winner);
            let revealed = if winner == &facts.host { &host.reveal } else { &guest.reveal };
            let claim = by(&facts.claims, &loser).into_iter().find(|c| {
                &c.entry.since == last_hit && revealed.as_ref().is_none_or(|r| r.at >= c.at)
            });
            if let Some(claim) = claim {
                ending = Some(Ending {
                    winner: Some(loser),
                    reason: EndReason::RevealTimeout,
                    at: claim.at,
                });
            } else if revealed.is_none() {
                reveal_clock = Some((last_hit.clone(), e.at));
            }
        }
    }

    // Proof of cheating overrides the result, unless the cheat lost anyway or
    // the game never started.
    if opening.is_some() && ending.as_ref().is_none_or(|e| e.reason != EndReason::Cancelled) {
        let at = ending.as_ref().map_or(Timestamp::from_micros(0), |e| e.at);
        let verdict = match (host.violations.is_empty(), guest.violations.is_empty()) {
            (true, true) => None,
            (false, false) => Some((None, EndReason::BothBrokeRules)),
            (false, true) => Some((Some(facts.guest.clone()), EndReason::RuleBroken)),
            (true, false) => Some((Some(facts.host.clone()), EndReason::RuleBroken)),
        };
        if let Some((winner, reason)) = verdict {
            let lost_anyway =
                winner.is_some() && ending.as_ref().is_some_and(|e| e.winner == winner);
            if !lost_anyway {
                ending = Some(Ending { winner, reason, at });
                reveal_clock = None;
            }
        }
    }

    let clock = match (&ending, moves.last()) {
        (Some(_), _) => None,
        (None, Some(last)) => Some((last.shot.hash.clone(), last.shot.at)),
        (None, None) => opening,
    };

    Replay {
        host,
        guest,
        moves,
        ending,
        clock,
        reveal_clock,
    }
}

/// A player's commitment and reveal, and whether they contradicted themselves.
/// The first of each is binding.
fn conduct(facts: &Facts, agent: &AgentPubKey) -> Conduct {
    let mut c = Conduct::default();

    let commitments = by(&facts.commitments, agent);
    c.commitment = commitments.first().map(|f| (*f).clone());
    if commitments
        .iter()
        .any(|f| f.entry.board_hash != commitments[0].entry.board_hash)
    {
        c.violations
            .push("committed to more than one board".to_string());
    }

    let reveals = by(&facts.reveals, agent);
    c.reveal = reveals.first().map(|f| (*f).clone());
    if reveals.iter().any(|f| f.entry != reveals[0].entry) {
        c.violations
            .push("revealed more than one board".to_string());
    }

    if let (Some(commitment), Some(reveal)) = (&c.commitment, &c.reveal) {
        let matches = compute_board_hash(&reveal.entry.ships, &reveal.entry.salt)
            == commitment.entry.board_hash;
        c.commitment_matches = Some(matches);
        if !matches {
            c.violations.push(
                "revealed board does not hash to the published commitment: this player \
                 changed their fleet after committing"
                    .to_string(),
            );
        }
    }
    c
}

/// Walk the turns in order. Also returns the ending, and the hash of the last
/// answer, if a fleet was sunk.
fn play(
    facts: &Facts,
    host: &mut Conduct,
    guest: &mut Conduct,
) -> (Vec<Move>, Option<(Ending, ActionHash)>) {
    let mut moves: Vec<Move> = Vec::new();
    // Cells fired at and hits scored, by turn parity: [host, guest].
    let mut fired: [HashSet<&str>; 2] = Default::default();
    let mut hits = [0u32; 2];

    for turn in 0u32.. {
        let side = (turn % 2) as usize;
        let shooter = facts.shooter_for_turn(turn);
        let defender = facts.opponent(&shooter);
        let (shooter_conduct, defender_conduct) = if side == 0 {
            (&mut *host, &mut *guest)
        } else {
            (&mut *guest, &mut *host)
        };

        let mut shots = by(&facts.shots, &shooter);
        shots.retain(|s| s.entry.turn == turn);
        let Some(shot) = shots.first().copied() else {
            break;
        };
        if shots.iter().any(|s| s.hash != shot.hash) {
            shooter_conduct
                .violations
                .push(format!("turn {turn}: fired more than once"));
        }
        let fresh = fired[side].insert(&shot.entry.coordinate);
        if !fresh {
            shooter_conduct.violations.push(format!(
                "turn {turn}: fired at {} again",
                shot.entry.coordinate
            ));
        }

        let mut answers = by(&facts.results, &defender);
        answers.retain(|r| r.entry.shot_hash == shot.hash);
        if answers.iter().any(|r| r.entry != answers[0].entry) {
            defender_conduct.violations.push(format!(
                "turn {turn}: gave conflicting answers for {}",
                shot.entry.coordinate
            ));
        }
        let answer = answers.first().map(|r| (*r).clone());
        moves.push(Move {
            shot: shot.clone(),
            answer: answer.clone(),
        });

        let Some(answer) = answer else {
            break;
        };
        if answer.entry.hit && fresh {
            hits[side] += 1;
            if hits[side] >= TOTAL_SHIP_CELLS {
                let ending = Ending {
                    winner: Some(shooter),
                    reason: EndReason::FleetSunk,
                    at: answer.at,
                };
                return (moves, Some((ending, answer.hash)));
            }
        }
    }
    (moves, None)
}

/// Once a player has revealed, check every answer they gave.
fn audit_answers(agent: &AgentPubKey, conduct: &mut Conduct, moves: &[Move]) {
    let (Some(_), Some(reveal)) = (&conduct.commitment, &conduct.reveal) else {
        return;
    };
    let mut ok = true;
    for m in moves {
        let Some(answer) = m.answer.as_ref().filter(|a| &a.author == agent) else {
            continue;
        };
        let coordinate = &m.shot.entry.coordinate;
        let Some((row, col)) = parse_coordinate(coordinate) else {
            continue; // validation rejects these
        };
        let turn = m.shot.entry.turn;
        let actual = ship_at(&reveal.entry.ships, row, col);
        let word = |hit: bool| if hit { "hit" } else { "miss" };
        if answer.entry.hit != actual.is_some() {
            ok = false;
            conduct.violations.push(format!(
                "turn {turn}: answered {} for {coordinate}, but the revealed board says {}",
                word(answer.entry.hit),
                word(actual.is_some()),
            ));
        } else if answer.entry.ship != actual {
            ok = false;
            conduct.violations.push(format!(
                "turn {turn}: named {:?} as the ship hit at {coordinate}, but the revealed \
                 board says {actual:?}",
                answer.entry.ship,
            ));
        }
    }
    conduct.answers_match_board = Some(ok);
}

fn resignation(facts: &Facts, opened_at: Option<Timestamp>) -> Option<Ending> {
    let first = in_order(facts.resignations.iter().collect()).into_iter().next()?;
    let started = opened_at.is_some_and(|at| at <= first.at);
    Some(Ending {
        winner: started.then(|| facts.opponent(&first.author)),
        reason: if started {
            EndReason::Resigned
        } else {
            EndReason::Cancelled
        },
        at: first.at,
    })
}

/// The earliest claim made while the opponent really did owe a move.
///
/// A move made after the deadline but before the claim still counts: running
/// out of time only loses the game once it is claimed. That also stops a
/// losing player from digging up a slow move from earlier in the game.
fn turn_timeout(
    facts: &Facts,
    moves: &[Move],
    opening: Option<&ActionHash>,
) -> Option<Ending> {
    in_order(facts.claims.iter().collect())
        .into_iter()
        .find(|claim| {
            let owed = if opening == Some(&claim.entry.since) {
                claim.author == facts.guest
            } else {
                moves
                    .iter()
                    .any(|m| m.shot.hash == claim.entry.since && m.shot.author == claim.author)
            };
            let next = match moves.iter().position(|m| m.shot.hash == claim.entry.since) {
                Some(i) => moves.get(i + 1),
                None => moves.first(),
            };
            owed && next.is_none_or(|m| m.shot.at >= claim.at)
        })
        .map(|claim| Ending {
            winner: Some(claim.author.clone()),
            reason: EndReason::TurnTimeout,
            at: claim.at,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(n: u8) -> AgentPubKey {
        AgentPubKey::from_raw_36(vec![n; 36])
    }
    fn hash(n: u32) -> ActionHash {
        let mut raw = vec![0; 36];
        raw[..4].copy_from_slice(&n.to_be_bytes());
        ActionHash::from_raw_36(raw)
    }

    /// Builds a game one record at a time, one second apart.
    struct Table {
        facts: Facts,
        now: i64,
        next_hash: u32,
    }

    const HOST: u8 = 1;
    const GUEST: u8 = 2;

    impl Table {
        fn new() -> Self {
            Self {
                facts: Facts::new(agent(HOST), agent(GUEST), Some(60)),
                now: 0,
                next_hash: 1,
            }
        }
        fn started() -> Self {
            let mut t = Self::new();
            t.commit(HOST, &fleet(), 1);
            t.commit(GUEST, &fleet(), 2);
            t
        }
        fn fact<T>(&mut self, who: u8, entry: T) -> Fact<T> {
            self.now += 1;
            self.next_hash += 1;
            Fact {
                author: agent(who),
                at: Timestamp::from_micros(self.now * 1_000_000),
                hash: hash(self.next_hash),
                entry,
            }
        }
        fn commit(&mut self, who: u8, ships: &[ShipPlacement], salt: u8) -> ActionHash {
            let f = self.fact(
                who,
                BoardCommitment {
                    game_hash: hash(0),
                    board_hash: compute_board_hash(ships, &[salt; SALT_LEN]),
                },
            );
            self.facts.commitments.push(f.clone());
            f.hash
        }
        fn reveal(&mut self, who: u8, ships: Vec<ShipPlacement>, salt: u8) {
            let f = self.fact(
                who,
                BoardReveal {
                    game_hash: hash(0),
                    ships,
                    salt: vec![salt; SALT_LEN],
                },
            );
            self.facts.reveals.push(f);
        }
        fn fire(&mut self, turn: u32, at: &str) -> ActionHash {
            let who = if turn % 2 == 0 { HOST } else { GUEST };
            let f = self.fact(
                who,
                Shot {
                    game_hash: hash(0),
                    turn,
                    coordinate: at.into(),
                    shooter: agent(who),
                    previous: hash(0),
                },
            );
            self.facts.shots.push(f.clone());
            f.hash
        }
        fn answer(&mut self, turn: u32, shot: &ActionHash, ship: Option<ShipType>) -> ActionHash {
            let (shooter, defender) = if turn % 2 == 0 { (HOST, GUEST) } else { (GUEST, HOST) };
            let f = self.fact(
                defender,
                ShotResult {
                    shot_hash: shot.clone(),
                    hit: ship.is_some(),
                    ship,
                    shooter: agent(shooter),
                },
            );
            self.facts.results.push(f.clone());
            f.hash
        }
        /// Fire and answer honestly from `fleet()`.
        fn turn(&mut self, turn: u32, at: &str) -> ActionHash {
            let shot = self.fire(turn, at);
            let (row, col) = parse_coordinate(at).unwrap();
            self.answer(turn, &shot, ship_at(&fleet(), row, col))
        }
        fn claim(&mut self, who: u8, since: &ActionHash) {
            let f = self.fact(
                who,
                TimeoutClaim {
                    game_hash: hash(0),
                    since: since.clone(),
                },
            );
            self.facts.claims.push(f);
        }
        fn resign(&mut self, who: u8) {
            let f = self.fact(who, Resignation { game_hash: hash(0) });
            self.facts.resignations.push(f);
        }
        /// Host sinks everything, guest only misses. Returns the last answer.
        fn host_sinks_fleet(&mut self) -> ActionHash {
            let cells: Vec<_> = fleet().iter().flat_map(|s| s.cells().unwrap()).collect();
            let mut last = hash(0);
            for (i, (row, col)) in cells.iter().enumerate() {
                let turn = 2 * i as u32;
                last = self.turn(turn, &format_coordinate(*row, *col));
                if i + 1 < cells.len() {
                    self.turn(turn + 1, &format_coordinate(1 + 2 * (i as u8 / 10), i as u8 % 10));
                }
            }
            last
        }
        fn outcome(&self) -> Option<(Option<AgentPubKey>, EndReason)> {
            replay(&self.facts).ending.map(|e| (e.winner, e.reason))
        }
    }

    /// Rows A, C, E, G and I, from the left.
    fn fleet() -> Vec<ShipPlacement> {
        FLEET
            .iter()
            .enumerate()
            .map(|(i, ship_type)| ShipPlacement {
                ship_type: *ship_type,
                row: 2 * i as u8,
                col: 0,
                horizontal: true,
            })
            .collect()
    }

    fn won(who: u8, reason: EndReason) -> Option<(Option<AgentPubKey>, EndReason)> {
        Some((Some(agent(who)), reason))
    }

    #[test]
    fn honest_game_is_clean_in_any_arrival_order() {
        let mut t = Table::started();
        t.host_sinks_fleet();
        assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
        assert!(replay(&t.facts).reveal_clock.is_some());
        t.reveal(HOST, fleet(), 1);
        t.reveal(GUEST, fleet(), 2);
        t.facts.shots.reverse();
        t.facts.results.reverse();
        let r = replay(&t.facts);
        assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
        assert_eq!(r.moves.len(), 33);
        assert!(r.reveal_clock.is_none());
        for c in [r.host, r.guest] {
            assert!(c.violations.is_empty(), "{:?}", c.violations);
            assert_eq!(c.answers_match_board, Some(true));
        }
    }

    #[test]
    fn firing_at_the_same_cell_twice_forfeits() {
        let mut t = Table::started();
        t.turn(0, "A0");
        t.turn(1, "B0");
        assert_eq!(t.outcome(), None);
        t.fire(2, "A0");
        assert_eq!(t.outcome(), won(GUEST, EndReason::RuleBroken));
    }

    #[test]
    fn both_players_may_fire_at_the_same_cell() {
        let mut t = Table::started();
        t.turn(0, "A0");
        t.turn(1, "A0");
        assert_eq!(t.outcome(), None);
    }

    #[test]
    fn contradicting_yourself_forfeits() {
        let mut t = Table::started();
        t.commit(GUEST, &fleet(), 9);
        assert_eq!(t.outcome(), won(HOST, EndReason::RuleBroken));

        let mut t = Table::started();
        t.fire(0, "A0");
        t.fire(0, "A1");
        assert_eq!(t.outcome(), won(GUEST, EndReason::RuleBroken));

        let mut t = Table::started();
        let shot = t.fire(0, "A0");
        t.answer(0, &shot, Some(ShipType::Carrier));
        t.answer(0, &shot, Some(ShipType::Carrier));
        assert_eq!(t.outcome(), None, "saying the same thing twice is harmless");
        t.answer(0, &shot, None);
        assert_eq!(t.outcome(), won(HOST, EndReason::RuleBroken));
    }

    #[test]
    fn a_winner_caught_lying_loses() {
        let mut t = Table::started();
        t.host_sinks_fleet();
        let mut moved = fleet();
        moved[0].row = 1;
        t.reveal(HOST, moved, 1);
        t.reveal(GUEST, fleet(), 2);
        assert_eq!(t.outcome(), won(GUEST, EndReason::RuleBroken));
    }

    #[test]
    fn a_loser_caught_lying_still_just_loses() {
        let mut t = Table::started();
        t.host_sinks_fleet();
        t.reveal(GUEST, fleet(), 7);
        assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
        t.reveal(HOST, fleet(), 8);
        assert_eq!(t.outcome(), Some((None, EndReason::BothBrokeRules)));
    }

    #[test]
    fn resigning_loses_once_started_and_cancels_before() {
        let mut t = Table::started();
        t.resign(HOST);
        assert_eq!(t.outcome(), won(GUEST, EndReason::Resigned));

        let mut t = Table::new();
        t.commit(HOST, &fleet(), 1);
        t.resign(HOST);
        assert_eq!(t.outcome(), Some((None, EndReason::Cancelled)));
        // A board sealed after that does not bring the game back.
        t.commit(GUEST, &fleet(), 2);
        assert_eq!(t.outcome(), Some((None, EndReason::Cancelled)));
    }

    #[test]
    fn unanswered_or_unreturned_shot_can_be_claimed() {
        let mut t = Table::started();
        let shot = t.fire(0, "A0");
        assert_eq!(replay(&t.facts).clock.unwrap().0, shot);
        t.claim(HOST, &shot);
        assert_eq!(t.outcome(), won(HOST, EndReason::TurnTimeout));

        // Answering is only half a move: the guest still has to fire.
        let mut t = Table::started();
        let shot = t.fire(0, "A0");
        t.answer(0, &shot, Some(ShipType::Carrier));
        t.claim(HOST, &shot);
        assert_eq!(t.outcome(), won(HOST, EndReason::TurnTimeout));
        // Moving after the claim does not undo it.
        t.fire(1, "B0");
        assert_eq!(t.outcome(), won(HOST, EndReason::TurnTimeout));
    }

    #[test]
    fn a_move_made_before_the_claim_defeats_it() {
        let mut t = Table::started();
        let shot = t.fire(0, "A0");
        t.answer(0, &shot, Some(ShipType::Carrier));
        t.fire(1, "B0");
        t.claim(HOST, &shot);
        assert_eq!(t.outcome(), None);
    }

    #[test]
    fn guest_can_claim_a_first_turn_never_taken() {
        let mut t = Table::new();
        let early = t.commit(HOST, &fleet(), 1);
        let later = t.commit(GUEST, &fleet(), 2);
        t.claim(GUEST, &early);
        assert_eq!(t.outcome(), None, "the clock starts at the later board");
        t.claim(HOST, &later);
        assert_eq!(t.outcome(), None, "the host cannot claim their own delay");
        t.claim(GUEST, &later);
        assert_eq!(t.outcome(), won(GUEST, EndReason::TurnTimeout));
    }

    #[test]
    fn winner_who_never_reveals_forfeits() {
        let mut t = Table::started();
        let last = t.host_sinks_fleet();
        t.claim(GUEST, &last);
        assert_eq!(t.outcome(), won(GUEST, EndReason::RevealTimeout));

        let mut t = Table::started();
        let last = t.host_sinks_fleet();
        t.reveal(HOST, fleet(), 1);
        t.claim(GUEST, &last);
        assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));
    }

    #[test]
    fn missing_records_are_not_violations() {
        let mut t = Table::started();
        t.turn(0, "A0");
        t.turn(1, "B0");
        t.turn(2, "A1");
        t.facts.shots.remove(1);
        let r = replay(&t.facts);
        assert_eq!(r.moves.len(), 1);
        assert_eq!(r.ending, None);
    }
}
