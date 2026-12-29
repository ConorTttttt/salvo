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
}

/// The result of replaying a whole game against both revealed boards.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GameVerification {
    pub game_hash: ActionHash,
    pub host: PlayerVerification,
    pub guest: PlayerVerification,
    /// True only when both players revealed, both reveals match their
    /// commitments, and every answer matches the revealed boards.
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

    if find_reveal(&input.game_hash, &me)?.is_some() {
        return Err(err("you have already revealed your board for this game"));
    }

    let hash = create_entry(EntryTypes::BoardReveal(BoardReveal {
        game_hash: input.game_hash.clone(),
        ships: input.ships,
        salt: input.salt,
    }))?;

    create_link(
        input.game_hash.clone(),
        hash.clone(),
        LinkTypes::GameToReveal,
        (),
    )?;

    notify(
        &opponent,
        BattleshipSignal::BoardRevealed {
            game_hash: input.game_hash,
            revealer: me,
        },
    );

    Ok(hash)
}

/// Audit one player: does their reveal open their commitment, and did every
/// answer they gave match the board they revealed?
fn verify_player(
    game_hash: &ActionHash,
    agent: &AgentPubKey,
    shots: &[(Shot, ShotRecord)],
) -> ExternResult<PlayerVerification> {
    let commitment = find_commitment(game_hash, agent)?;
    let reveal = find_reveal(game_hash, agent)?;
    let mut discrepancies = Vec::new();

    let (commitment_matches, answers_match_board) = match (&commitment, &reveal) {
        (Some(commitment), Some(reveal)) => {
            // 1. The reveal must open the commitment.
            let recomputed = compute_board_hash(&reveal.ships, &reveal.salt);
            let matches = recomputed == commitment.board_hash;
            if !matches {
                discrepancies.push(
                    "revealed board does not hash to the published commitment: this player \
                     changed their fleet after committing"
                        .to_string(),
                );
            }

            // 2. Every answer this player gave must match the revealed board.
            //    They answered the shots fired *at* them, i.e. every shot the
            //    opponent took.
            let mut answers_ok = true;
            for (shot, record) in shots {
                if &shot.shooter == agent {
                    continue; // their own shots; the opponent answered these
                }
                let Some(claimed) = record.hit else {
                    continue; // never answered
                };
                let Some((row, col)) = parse_coordinate(&shot.coordinate) else {
                    continue; // validation rejects these; nothing to replay
                };
                let actual = ship_at(&reveal.ships, row, col);
                let truth = actual.is_some();
                if truth == claimed && actual != record.ship {
                    answers_ok = false;
                    discrepancies.push(format!(
                        "turn {}: named {:?} as the ship hit at {}, but the revealed board \
                         says {:?}",
                        shot.turn, record.ship, shot.coordinate, actual,
                    ));
                }
                if truth != claimed {
                    answers_ok = false;
                    discrepancies.push(format!(
                        "turn {}: answered {} for {}, but the revealed board says {}",
                        shot.turn,
                        if claimed { "hit" } else { "miss" },
                        shot.coordinate,
                        if truth { "hit" } else { "miss" },
                    ));
                }
            }

            (Some(matches), Some(answers_ok))
        }
        (Some(_), None) => {
            discrepancies.push("player has not revealed their board".to_string());
            (None, None)
        }
        (None, _) => {
            discrepancies.push("player never committed a board".to_string());
            (None, None)
        }
    };

    Ok(PlayerVerification {
        agent: agent.clone(),
        committed: commitment.is_some(),
        revealed: reveal.is_some(),
        commitment_matches,
        answers_match_board,
        discrepancies,
    })
}

/// Replay a whole game from the DHT and report whether it was played fairly.
///
/// Any peer holding the game hash can run this and reach the same verdict,
/// because every input is a signed entry the network already holds.
#[hdk_extern]
pub fn verify_game(game_hash: ActionHash) -> ExternResult<GameVerification> {
    let players = load_players(&game_hash)?;
    let shots = load_shots(&game_hash, &players)?;

    let host = verify_player(&game_hash, &players.host, &shots)?;
    let guest = verify_player(&game_hash, &players.guest, &shots)?;

    let ok = |p: &PlayerVerification| {
        p.commitment_matches == Some(true) && p.answers_match_board == Some(true)
    };
    let verified = ok(&host) && ok(&guest);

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
    let mut boards = Vec::new();

    for agent in [players.host, players.guest] {
        let Some(reveal) = find_reveal(&game_hash, &agent)? else {
            continue;
        };
        let commitment_matches = match find_commitment(&game_hash, &agent)? {
            Some(commitment) => {
                compute_board_hash(&reveal.ships, &reveal.salt) == commitment.board_hash
            }
            None => false,
        };
        boards.push(RevealedBoard {
            agent,
            ships: reveal.ships,
            salt: reveal.salt,
            commitment_matches,
        });
    }

    Ok(boards)
}
