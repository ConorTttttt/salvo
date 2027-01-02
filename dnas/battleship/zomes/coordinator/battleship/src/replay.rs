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
//!
//! ## Dates
//!
//! Players date their own records, so a modified app can write any date it
//! likes. The rules therefore lean on what follows what, not on dates alone:
//!
//! * a move counts as made no earlier than the move it follows;
//! * there are no moves, and so no clock, until both boards are sealed;
//! * a claim counts only once the full limit has passed since that move;
//! * a claimant who has answered the reply, or resigned, has no claim;
//! * a reveal beats a claim that there was none, whatever either is dated;
//! * a game can be cancelled only by a player who has not moved in it.
//!
//! What this cannot settle is when a record was *sent*. A cheat can still hold
//! back a move in a timed game, and there is no neutral clock to show it.

use battleship_integrity::*;
use hdk::prelude::*;

/// The most records one player may attach to a game. An honest player needs one
/// board, 100 shots, 100 answers, a reveal, and at most a claim per turn.
pub const MAX_RECORDS_PER_PLAYER: usize = 400;

/// The largest record a player may attach. A real one takes a few hundred bytes, but
/// validation ignores fields it does not know, so they can carry megabytes of junk.
pub const MAX_RECORD_BYTES: usize = 4096;

/// How far ahead of our clock an opponent's record may be dated, at least.
pub const CLOCK_SKEW_SECS: u32 = 5 * 60;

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
    /// Players who attached more than [`MAX_RECORDS_PER_PLAYER`] records, or one larger
    /// than [`MAX_RECORD_BYTES`].
    pub flooders: Vec<AgentPubKey>,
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
            flooders: vec![],
        }
    }

    /// Drop what `me` should not act on yet, because it is dated in the future.
    ///
    /// Otherwise an opponent could claim the game before our time is up, simply
    /// by dating the claim later: our app would stop playing, and the claim
    /// would come true. Until then, a move of ours still beats it. Moves get some
    /// leeway for a clock that is off, but not without end, or a move dated next
    /// year would stop our own claims until then.
    ///
    /// Everyone still reaches the same verdict, once those dates have passed.
    pub fn as_of(mut self, me: &AgentPubKey, now: Timestamp) -> Self {
        fn keep<T>(facts: &mut Vec<Fact<T>>, me: &AgentPubKey, until: Timestamp) {
            facts.retain(|f| &f.author == me || f.at <= until);
        }
        let leeway = self
            .turn_limit_secs
            .unwrap_or(REVEAL_LIMIT_SECS)
            .max(CLOCK_SKEW_SECS);
        let soon = after(now, leeway);
        keep(&mut self.commitments, me, soon);
        keep(&mut self.shots, me, soon);
        keep(&mut self.results, me, soon);
        keep(&mut self.reveals, me, soon);
        keep(&mut self.resignations, me, soon);
        keep(&mut self.claims, me, now);
        self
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

pub fn after(since: Timestamp, secs: u32) -> Timestamp {
    Timestamp::from_micros(since.as_micros().saturating_add(i64::from(secs) * 1_000_000))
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
    /// Called off by a player who had not moved yet. Nobody wins.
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
    /// When the shot counts as fired: never before the move it follows,
    /// whatever date it carries.
    pub fired_at: Timestamp,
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
    /// The loser's last answer and when the game ended, while the winner still owes
    /// a reveal.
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

    // The first shot can be fired once the later of the two boards is sealed.
    let opening = match (&host.commitment, &guest.commitment) {
        (Some(h), Some(g)) => {
            let later = if (h.at, &h.hash) > (g.at, &g.hash) { h } else { g };
            Some((later.hash.clone(), later.at))
        }
        _ => None,
    };
    let (moves, sunk) = match &opening {
        Some((_, opened_at)) => play(facts, *opened_at, &mut host, &mut guest),
        None => (vec![], None),
    };
    audit_answers(&facts.host, &mut host, &moves);
    audit_answers(&facts.guest, &mut guest, &moves);

    let mut ending = [
        sunk.clone().map(|(ending, _)| ending),
        resignation(facts, &moves),
        opening.as_ref().and_then(|(_, opened_at)| turn_timeout(facts, &moves, *opened_at)),
    ]
    .into_iter()
    .flatten()
    // Whatever happened first ended the game.
    .min_by_key(|e| e.at);

    // A winner who will not open their board forfeits, until they do open it.
    let mut reveal_clock = None;
    if let Some((e, winner)) = ending.as_ref().and_then(|e| Some((e, e.winner.as_ref()?))) {
        let loser = facts.opponent(winner);
        // The loser's own last answer, which is what validation lets a claim name.
        let last_answer = match e.reason {
            EndReason::FleetSunk => sunk.as_ref().map(|(_, last_hit)| last_hit),
            // They may have given up because their hits were denied.
            EndReason::Resigned => moves
                .iter()
                .rev()
                .filter_map(|m| m.answer.as_ref())
                .find(|a| a.author == loser)
                .map(|a| &a.hash),
            _ => None,
        };
        if let Some(last_answer) = last_answer {
            let revealed = if winner == &facts.host { &host.reveal } else { &guest.reveal };
            if revealed.is_none() {
                let deadline = after(e.at, REVEAL_LIMIT_SECS);
                let claim = by(&facts.claims, &loser)
                    .into_iter()
                    .find(|c| &c.entry.since == last_answer && c.at >= deadline);
                if let Some(claim) = claim {
                    ending = Some(Ending {
                        winner: Some(loser),
                        reason: EndReason::RevealTimeout,
                        at: claim.at,
                    });
                } else {
                    reveal_clock = Some((last_answer.clone(), e.at));
                }
            }
        }
    }

    // Proof of cheating overrides the result, unless the cheat lost anyway or
    // the game never started. Flooding counts even then: the records left out
    // might be the ones that show it did start.
    let started =
        opening.is_some() && ending.as_ref().is_none_or(|e| e.reason != EndReason::Cancelled);
    if started || !facts.flooders.is_empty() {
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
        (None, Some(last)) => Some((last.shot.hash.clone(), last.fired_at)),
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
    if facts.flooders.contains(agent) {
        c.violations.push(format!(
            "attached more than {MAX_RECORDS_PER_PLAYER} records to the game, or one of \
             more than {MAX_RECORD_BYTES} bytes"
        ));
    }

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

/// Walk the turns in order, from when both boards were sealed. Also returns the
/// ending, and the hash of the last answer, if a fleet was sunk.
fn play(
    facts: &Facts,
    opened_at: Timestamp,
    host: &mut Conduct,
    guest: &mut Conduct,
) -> (Vec<Move>, Option<(Ending, ActionHash)>) {
    let mut moves: Vec<Move> = Vec::new();
    // Cells fired at and hits scored, by turn parity: [host, guest].
    let mut fired: [HashSet<&str>; 2] = Default::default();
    let mut hits = [0u32; 2];
    // When the latest move counts as made. Never runs backwards.
    let mut now = opened_at;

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
        now = now.max(shot.at);
        moves.push(Move {
            shot: shot.clone(),
            fired_at: now,
            answer: answer.clone(),
        });

        let Some(answer) = answer else {
            break;
        };
        now = now.max(answer.at);
        if answer.entry.hit && fresh {
            hits[side] += 1;
            if hits[side] >= TOTAL_SHIP_CELLS {
                let ending = Ending {
                    winner: Some(shooter),
                    reason: EndReason::FleetSunk,
                    at: now,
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

/// Giving up loses the game, or cancels it if that player had not moved in it.
///
/// Not decided by whether both boards were sealed at the time, as that would
/// rest on dates alone: an opponent could date their board before a cancellation
/// to turn it into a win, or a loser could date a "cancellation" before the game.
fn resignation(facts: &Facts, moves: &[Move]) -> Option<Ending> {
    let first = in_order(facts.resignations.iter().collect()).into_iter().next()?;
    let has_moved = moves.iter().any(|m| {
        m.shot.author == first.author
            || m.answer.as_ref().is_some_and(|a| a.author == first.author)
    });
    Some(Ending {
        winner: has_moved.then(|| facts.opponent(&first.author)),
        reason: if has_moved {
            EndReason::Resigned
        } else {
            EndReason::Cancelled
        },
        at: first.at,
    })
}

/// The earliest claim made while the opponent really did owe a move, and had
/// done so for the whole limit.
///
/// A move made after the deadline but before the claim still counts: running
/// out of time only loses the game once it is claimed. A claimant who then
/// answered that move has accepted it, so a losing player cannot dig up a slow
/// move from earlier in the game.
fn turn_timeout(
    facts: &Facts,
    moves: &[Move],
    opened_at: Timestamp,
) -> Option<Ending> {
    let limit = facts.turn_limit_secs?;
    in_order(facts.claims.iter().collect())
        .into_iter()
        .find(|claim| {
            let since = &claim.entry.since;
            // When the clock started, and the move that would have stopped it.
            let board = facts.commitments.iter().find(|c| &c.hash == since);
            let (started, next) = if let Some(board) = board {
                // Not only the board that opened the game: a player may seal the same
                // one twice, and link the older copy later to change which that is.
                if claim.author != facts.guest || board.at < opened_at {
                    return false;
                }
                (opened_at, moves.first())
            } else {
                let Some(i) = moves
                    .iter()
                    .position(|m| &m.shot.hash == since && m.shot.author == claim.author)
                else {
                    return false;
                };
                (moves[i].fired_at, moves.get(i + 1))
            };
            let still_owed =
                next.is_none_or(|m| m.answer.is_none() && m.fired_at >= claim.at);
            let resigned = facts.resignations.iter().any(|r| r.author == claim.author);
            still_owed && !resigned && claim.at >= after(started, limit)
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
        fn wait(&mut self, secs: u32) {
            self.now += i64::from(secs);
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
        t.turn(0, "A0");
        t.resign(HOST);
        assert_eq!(t.outcome(), won(GUEST, EndReason::Resigned));

        // Sealing a board is not a move yet, and nor is being fired at.
        let mut t = Table::started();
        t.fire(0, "A0");
        t.resign(GUEST);
        assert_eq!(t.outcome(), Some((None, EndReason::Cancelled)));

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
        t.wait(60);
        t.claim(HOST, &shot);
        assert_eq!(t.outcome(), won(HOST, EndReason::TurnTimeout));

        // Answering is only half a move: the guest still has to fire.
        let mut t = Table::started();
        let shot = t.fire(0, "A0");
        t.answer(0, &shot, Some(ShipType::Carrier));
        t.wait(60);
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
        t.wait(90);
        t.fire(1, "B0");
        t.claim(HOST, &shot);
        assert_eq!(t.outcome(), None, "late, but not claimed in time");
    }

    #[test]
    fn guest_can_claim_a_first_turn_never_taken() {
        let mut t = Table::new();
        let early = t.commit(HOST, &fleet(), 1);
        let later = t.commit(GUEST, &fleet(), 2);
        t.wait(60);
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
        t.wait(REVEAL_LIMIT_SECS);
        t.claim(GUEST, &last);
        assert_eq!(t.outcome(), won(GUEST, EndReason::RevealTimeout));
        // Opening the board after all proves the win, however late.
        t.reveal(HOST, fleet(), 1);
        assert_eq!(t.outcome(), won(HOST, EndReason::FleetSunk));

        let mut t = Table::started();
        let last = t.host_sinks_fleet();
        t.reveal(HOST, fleet(), 1);
        t.wait(REVEAL_LIMIT_SECS);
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
    #[test]
    fn revealing_a_different_board_late_does_not_help() {
        let mut t = Table::started();
        let last = t.host_sinks_fleet();
        t.wait(REVEAL_LIMIT_SECS);
        t.claim(GUEST, &last);
        let mut moved = fleet();
        moved[0].row = 1;
        t.reveal(HOST, moved, 1);
        t.reveal(GUEST, fleet(), 2);
        assert_eq!(t.outcome(), won(GUEST, EndReason::RuleBroken));
    }

    #[test]
    fn claims_from_the_future_wait_their_turn() {
        let mut t = Table::started();
        let shot = t.fire(0, "A0");
        let fired = Timestamp::from_micros(t.now * 1_000_000);
        t.wait(60);
        t.claim(HOST, &shot);
        let seen_by = |who: u8, secs: u32| {
            let facts = t.facts.clone().as_of(&agent(who), after(fired, secs));
            replay(&facts).ending.map(|e| e.reason)
        };
        assert_eq!(seen_by(GUEST, 5), None, "the guest still has time");
        assert_eq!(seen_by(GUEST, 61), Some(EndReason::TurnTimeout));
        assert_eq!(seen_by(HOST, 5), Some(EndReason::TurnTimeout), "own records always count");
    }

    #[test]
    fn a_move_dated_next_year_does_not_stop_the_clock() {
        let mut t = Table::started();
        t.turn(0, "A0");
        let shot = t.fire(1, "B0");
        t.answer(1, &shot, None);
        let now = Timestamp::from_micros(t.now * 1_000_000);
        let clock = |facts: &Facts| {
            replay(&facts.clone().as_of(&agent(GUEST), now)).clock.unwrap().0
        };
        assert_eq!(clock(&t.facts), shot);
        t.wait(CLOCK_SKEW_SECS / 2);
        let skewed = t.fire(2, "A1");
        assert_eq!(clock(&t.facts), skewed, "a clock that is a little off is fine");
        t.facts.shots.last_mut().unwrap().at = after(now, 365 * 24 * 60 * 60);
        assert_eq!(clock(&t.facts), shot);
    }

    #[test]
    fn flooding_a_game_forfeits_it() {
        let mut t = Table::started();
        t.host_sinks_fleet();
        t.facts.flooders.push(agent(HOST));
        assert_eq!(t.outcome(), won(GUEST, EndReason::RuleBroken));

        // Not even if the flood pushed out the flooder's own board.
        t.facts.commitments.retain(|c| c.author != agent(HOST));
        t.resign(HOST);
        assert_eq!(t.outcome(), won(GUEST, EndReason::RuleBroken));
    }
}
