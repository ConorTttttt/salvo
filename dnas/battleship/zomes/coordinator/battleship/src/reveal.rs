//! Opening the commitments and checking the game was played honestly.
//!
//! This is where the commit-reveal scheme pays off. During play a player's
//! answers cannot be checked - that is what keeps the board secret. Once both
//! boards are open, every answer can be replayed against them, and any lie
//! shows up as a mismatch that the liar's own signature is attached to.
//!
//! [`verify_game`] deliberately reads only the DHT: it takes nothing on trust
//! from the caller and can be run by either player, or by any peer holding the
//! game hash.

use battleship_integrity::*;
use hdk::prelude::*;

use crate::game::*;
use crate::replay::{replay, Conduct};
use crate::signals::{notify, BattleshipSignal};

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RevealBoardInput {
    pub game_hash: ActionHash,
    pub ships: Vec<ShipPlacement>,
    pub salt: Vec<u8>,
}

/// What the audit found about one player.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PlayerVerification {
    pub agent: AgentPubKey,
    pub committed: bool,
    pub revealed: bool,
    /// Whether `SHA-256(revealed fleet || salt)` equals the published
    /// commitment. `None` until the player has both committed and revealed.
    pub commitment_matches: Option<bool>,
    /// Whether every answer this player gave matches their revealed board.
    /// `None` until they have revealed.
    pub answers_match_board: Option<bool>,
    /// Human-readable description of each discrepancy found.
    pub discrepancies: Vec<String>,
    /// Whether this player's own signatures prove they cheated.
    pub broke_rules: bool,
}

/// The result of replaying a whole game against both revealed boards.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GameVerification {
    pub game_hash: ActionHash,
    pub host: PlayerVerification,
    pub guest: PlayerVerification,
    /// True only when both players revealed, both reveals match their
    /// commitments, every answer matches the revealed boards, and nobody fired
    /// twice at a cell or contradicted themselves.
    pub verified: bool,
}

/// Open your commitment by publishing the fleet and salt.
///
/// This does not refuse a layout that fails to match your own commitment. A
/// commit-reveal scheme derives its force from the record, not from a
/// gatekeeper: a mismatched reveal is a permanent, signed admission on your
/// own source chain, and [`verify_game`] is what surfaces it. Refusing to
/// publish here would only push a cheater towards a patched client while
/// leaving the honest player with nothing to point at.
#[hdk_extern]
pub fn reveal_board(input: RevealBoardInput) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&input.game_hash)?;
    let opponent = opponent_of(&players, &me)?;

    let replayed = replay(&load_facts(&input.game_hash, &players)?);
    let mine = if me == players.host { replayed.host } else { replayed.guest };
    if mine.reveal.is_some() {
        return Err(err("you have already revealed your board for this game"));
    }

    let hash = create_entry(EntryTypes::BoardReveal(BoardReveal {
        game_hash: input.game_hash.clone(),
        ships: input.ships,
        salt: input.salt,
    }))?;

    link_to_game(&input.game_hash, &hash)?;

    notify(
        &opponent,
        BattleshipSignal::BoardRevealed {
            game_hash: input.game_hash,
            revealer: me,
        },
    );

    Ok(hash)
}

/// The audit's findings on one player. The judging is done by the replay; this
/// only adds what is still outstanding.
fn verification(agent: AgentPubKey, conduct: Conduct) -> PlayerVerification {
    let broke_rules = !conduct.violations.is_empty();
    let mut discrepancies = conduct.violations;
    if conduct.commitment.is_none() {
        discrepancies.push("player never committed a board".to_string());
    } else if conduct.reveal.is_none() {
        discrepancies.push("player has not revealed their board".to_string());
    }
    PlayerVerification {
        agent,
        committed: conduct.commitment.is_some(),
        revealed: conduct.reveal.is_some(),
        commitment_matches: conduct.commitment_matches,
        answers_match_board: conduct.answers_match_board,
        discrepancies,
        broke_rules,
    }
}

/// Replay a whole game from the DHT and report whether it was played fairly.
///
/// Any peer holding the game hash can run this and reach the same verdict,
/// because every input is a signed entry the network already holds.
#[hdk_extern]
pub fn verify_game(game_hash: ActionHash) -> ExternResult<GameVerification> {
    let players = load_players(&game_hash)?;
    let replayed = replay(&load_facts(&game_hash, &players)?);
    let host = verification(players.host, replayed.host);
    let guest = verification(players.guest, replayed.guest);

    // Clean means nothing wrong and nothing outstanding, for both players.
    let verified = host.discrepancies.is_empty() && guest.discrepancies.is_empty();

    Ok(GameVerification {
        game_hash,
        host,
        guest,
        verified,
    })
}

/// Compute a board commitment without publishing it.
///
/// Handy for clients that would rather not reimplement the canonical encoding,
/// and used by the tests. The fleet is passed in and thrown away; nothing is
/// written to the source chain.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BoardHashInput {
    pub ships: Vec<ShipPlacement>,
    pub salt: Vec<u8>,
}

#[hdk_extern]
pub fn compute_commitment(input: BoardHashInput) -> ExternResult<Vec<u8>> {
    Ok(compute_board_hash(&input.ships, &input.salt))
}

/// A board that has been opened, with the check of whether it opens its own
/// commitment already applied.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RevealedBoard {
    pub agent: AgentPubKey,
    pub ships: Vec<ShipPlacement>,
    pub salt: Vec<u8>,
    /// True when `SHA-256(ships || salt)` equals this player's published
    /// commitment.
    pub commitment_matches: bool,
}

/// Every board revealed so far in this game.
///
/// This is what lets a client finally draw the opponent's fleet: before the
/// reveal the ships are genuinely not on the DHT, so there is nothing to
/// fetch and nothing to leak.
#[hdk_extern]
pub fn get_reveals(game_hash: ActionHash) -> ExternResult<Vec<RevealedBoard>> {
    let players = load_players(&game_hash)?;
    let replayed = replay(&load_facts(&game_hash, &players)?);
    let mut boards = Vec::new();
    for (agent, conduct) in [
        (players.host, replayed.host),
        (players.guest, replayed.guest),
    ] {
        if let Some(reveal) = conduct.reveal {
            boards.push(RevealedBoard {
                agent,
                ships: reveal.entry.ships,
                salt: reveal.entry.salt,
                commitment_matches: conduct.commitment_matches == Some(true),
            });
        }
    }

    Ok(boards)
}
