//! Game lifecycle: invites, board commitments, and reading back the full
//! state of a game from the DHT.
//!
//! All the rules that need to look at history live in this zome rather than in
//! validation, because validation may not read the DHT. See the module docs on
//! `battleship_integrity::validate` for the split.

use battleship_integrity::*;
use hdk::prelude::*;

use crate::lobby::withdraw_ready;
use crate::signals::{notify, BattleshipSignal};

// ---------------------------------------------------------------------------
// Returned types
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GameStatus {
    /// One or both players have not sealed a board yet. No shots allowed.
    WaitingForBoards,
    /// Both boards are sealed; players are firing.
    InProgress,
    /// Someone has sunk the whole enemy fleet. Players should now reveal.
    Reveal,
    /// Both players have revealed. The game can be verified end to end.
    Complete,
}

/// One shot and, once the defender has answered, its outcome.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShotRecord {
    pub turn: u32,
    pub coordinate: String,
    /// `None` while the defender has not answered yet.
    pub hit: Option<bool>,
    /// The ship the defender says was hit; `None` for a miss or no answer.
    pub ship: Option<ShipType>,
    pub shot_hash: ActionHash,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GameState {
    pub game_hash: ActionHash,
    pub host: AgentPubKey,
    pub guest: AgentPubKey,
    pub status: GameStatus,
    pub host_committed: bool,
    pub guest_committed: bool,
    /// Shots fired by the host, in turn order.
    pub host_shots: Vec<ShotRecord>,
    /// Shots fired by the guest, in turn order.
    pub guest_shots: Vec<ShotRecord>,
    /// Whose turn it is, or `None` once the game is over or not yet started.
    pub current_turn: Option<AgentPubKey>,
    /// The next turn number to be played.
    pub next_turn: u32,
    pub winner: Option<AgentPubKey>,
    pub host_revealed: bool,
    pub guest_revealed: bool,
    /// When the `GameInvite` was authored — from the action header, for
    /// ordering a player's game history.
    pub created_at: Timestamp,
}

// ---------------------------------------------------------------------------
// Extern input types
// ---------------------------------------------------------------------------
//
// A `#[hdk_extern]` function takes exactly one argument, so the multi-argument
// calls in the API are expressed as single input structs.

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommitBoardInput {
    pub game_hash: ActionHash,
    pub board_hash: Vec<u8>,
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

pub fn my_pub_key() -> ExternResult<AgentPubKey> {
    Ok(agent_info()?.agent_initial_pubkey)
}

pub fn err(msg: impl Into<String>) -> WasmError {
    wasm_error!(WasmErrorInner::Guest(msg.into()))
}

/// Fetch a record from the DHT, failing with a readable message if it is not
/// found. Uses the network strategy: these records are usually authored by the
/// other player, so they will not be in the local store.
pub fn must_get_record(hash: &ActionHash, what: &str) -> ExternResult<Record> {
    get(hash.clone(), GetOptions::network())?
        .ok_or_else(|| err(format!("{what} {hash:?} was not found on the DHT")))
}

/// Pull a typed app entry out of a record.
pub fn entry_from_record<T>(record: &Record, what: &str) -> ExternResult<T>
where
    T: TryFrom<SerializedBytes, Error = SerializedBytesError>,
{
    record
        .entry()
        .to_app_option::<T>()
        .map_err(|e| err(format!("could not deserialize {what}: {e:?}")))?
        .ok_or_else(|| err(format!("record is not a {what}")))
}

/// The two players of a game, plus the invite itself.
pub struct Players {
    pub host: AgentPubKey,
    pub guest: AgentPubKey,
    pub created_at: Timestamp,
}

/// Load a game's participants. The host is the author of the `GameInvite`
/// action; the guest is named in the entry.
pub fn load_players(game_hash: &ActionHash) -> ExternResult<Players> {
    let record = must_get_record(game_hash, "game")?;
    let invite: GameInvite = entry_from_record(&record, "GameInvite")?;
    Ok(Players {
        host: record.action().author().clone(),
        guest: invite.guest_agent,
        created_at: record.action().timestamp(),
    })
}

/// The opponent of `me` in this game, or an error if `me` is not a player.
pub fn opponent_of(players: &Players, me: &AgentPubKey) -> ExternResult<AgentPubKey> {
    if me == &players.host {
        Ok(players.guest.clone())
    } else if me == &players.guest {
        Ok(players.host.clone())
    } else {
        Err(err("you are not a player in this game"))
    }
}

/// Links out of a base, fetched from the network so the other player's
/// contributions are visible.
pub fn links_from(base: &ActionHash, link_type: LinkTypes) -> ExternResult<Vec<Link>> {
    get_links(
        LinkQuery::try_new(base.clone(), link_type)?,
        GetStrategy::Network,
    )
}

/// Link targets as action hashes, skipping any target that is not one.
pub fn link_targets(links: Vec<Link>) -> Vec<ActionHash> {
    links
        .into_iter()
        .filter_map(|l| l.target.into_action_hash())
        .collect()
}

// ---------------------------------------------------------------------------
// Externs
// ---------------------------------------------------------------------------

/// Propose a game to `guest`. The returned `ActionHash` is the game's identity
/// for every other call.
#[hdk_extern]
pub fn create_game_invite(guest: AgentPubKey) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    if guest == me {
        return Err(err("you cannot invite yourself to a game"));
    }

    let game_hash = create_entry(EntryTypes::GameInvite(GameInvite {
        guest_agent: guest.clone(),
        grid_size: GRID_SIZE,
    }))?;

    // File the game under the host's key so it shows up in `get_my_games`.
    create_link(me.clone(), game_hash.clone(), LinkTypes::AgentToGame, ())?;
    // And under the guest's, so `get_pending_invites` finds it even if they
    // are offline now.
    create_link(guest.clone(), game_hash.clone(), LinkTypes::InviteToAgent, ())?;
    withdraw_ready()?;

    // Nudge the guest's UI. Fire-and-forget: the link above is the record.
    notify(
        &guest,
        BattleshipSignal::Invited {
            game_hash: game_hash.clone(),
            host: me,
        },
    );

    Ok(game_hash)
}

/// Accept an invite addressed to you.
///
/// There is no separate acceptance entry: accepting means filing the game
/// under your own agent key, which is what makes it appear in your game list
/// and marks you as having joined. Returns the hash of that link's action.
#[hdk_extern]
pub fn accept_invite(invite_hash: ActionHash) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&invite_hash)?;

    if players.guest != me {
        return Err(err("this invite was addressed to a different agent"));
    }

    let link = create_link(me, invite_hash, LinkTypes::AgentToGame, ())?;
    withdraw_ready()?;
    Ok(link)
}

/// Seal your board: publish `SHA-256(canonical fleet encoding || salt)`.
///
/// The layout itself stays private until `reveal_board`. Committing twice is
/// refused, because a second commitment would let a player pick whichever
/// board suits the shots that were actually fired.
#[hdk_extern]
pub fn commit_board(input: CommitBoardInput) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&input.game_hash)?;
    opponent_of(&players, &me)?;

    if input.board_hash.len() != BOARD_HASH_LEN {
        return Err(err(format!(
            "board_hash must be {BOARD_HASH_LEN} bytes (SHA-256), found {}",
            input.board_hash.len()
        )));
    }

    if find_commitment(&input.game_hash, &me)?.is_some() {
        return Err(err("you have already committed a board for this game"));
    }

    let hash = create_entry(EntryTypes::BoardCommitment(BoardCommitment {
        game_hash: input.game_hash.clone(),
        board_hash: input.board_hash,
    }))?;

    create_link(
        input.game_hash,
        hash.clone(),
        LinkTypes::GameToCommitment,
        (),
    )?;

    Ok(hash)
}

/// Games this agent is host or guest of.
#[hdk_extern]
pub fn get_my_games(_: ()) -> ExternResult<Vec<ActionHash>> {
    let me = my_pub_key()?;
    // Own links, so the local store is authoritative and sufficient.
    let links = get_links(
        LinkQuery::try_new(me, LinkTypes::AgentToGame)?,
        GetStrategy::Local,
    )?;
    Ok(link_targets(links))
}

/// The board commitment published by `agent` for this game, if any.
pub fn find_commitment(
    game_hash: &ActionHash,
    agent: &AgentPubKey,
) -> ExternResult<Option<BoardCommitment>> {
    for hash in link_targets(links_from(game_hash, LinkTypes::GameToCommitment)?) {
        let record = must_get_record(&hash, "board commitment")?;
        // Trust the action author, not the link author: anyone can create a
        // link, but only the committing player can author their own entry.
        if record.action().author() != agent {
            continue;
        }
        let commitment: BoardCommitment = entry_from_record(&record, "BoardCommitment")?;
        // A link can point anywhere. Integrity validation proves the entry
        // names a real game its author plays in, but not *which* game's
        // collection the link filed it under - so count it only if it names
        // this one. `verify_game` reads through the same helper, so the audit
        // applies the same filter.
        if &commitment.game_hash == game_hash {
            return Ok(Some(commitment));
        }
    }
    Ok(None)
}

/// The board reveal published by `agent` for this game, if any.
pub fn find_reveal(
    game_hash: &ActionHash,
    agent: &AgentPubKey,
) -> ExternResult<Option<BoardReveal>> {
    for hash in link_targets(links_from(game_hash, LinkTypes::GameToReveal)?) {
        let record = must_get_record(&hash, "board reveal")?;
        if record.action().author() != agent {
            continue;
        }
        let reveal: BoardReveal = entry_from_record(&record, "BoardReveal")?;
        // See `find_commitment`: ignore an entry linked in from another game.
        if &reveal.game_hash == game_hash {
            return Ok(Some(reveal));
        }
    }
    Ok(None)
}

/// Every shot in a game, in turn order, each paired with its answer if one has
/// been published.
///
/// This is the replay the whole game rests on: it is derived purely from
/// signed entries on the DHT, so any peer computes the same sequence.
pub fn load_shots(
    game_hash: &ActionHash,
    players: &Players,
) -> ExternResult<Vec<(Shot, ShotRecord)>> {
    let mut shots = Vec::new();

    for shot_hash in link_targets(links_from(game_hash, LinkTypes::GameToShot)?) {
        let record = must_get_record(&shot_hash, "shot")?;
        let shot: Shot = entry_from_record(&record, "Shot")?;
        // Ignore a shot linked in from another game (see `find_commitment`).
        if &shot.game_hash != game_hash {
            continue;
        }

        // A shot has at most one answer, from the player being shot at, and it
        // must answer *this* shot rather than be a result entry linked over
        // from elsewhere. Take the first that qualifies.
        let defender = if shot.shooter == players.host {
            &players.guest
        } else {
            &players.host
        };
        let mut hit = None;
        let mut ship = None;
        for result_hash in link_targets(links_from(&shot_hash, LinkTypes::ShotToResult)?) {
            let result_record = must_get_record(&result_hash, "shot result")?;
            let result: ShotResult = entry_from_record(&result_record, "ShotResult")?;
            if result_record.action().author() == defender && result.shot_hash == shot_hash {
                hit = Some(result.hit);
                ship = result.ship;
                break;
            }
        }

        let record = ShotRecord {
            turn: shot.turn,
            coordinate: shot.coordinate.clone(),
            hit,
            ship,
            shot_hash,
        };
        shots.push((shot, record));
    }

    // Link order is not guaranteed, and turn order is what makes the history
    // meaningful, so sort explicitly.
    shots.sort_by_key(|(shot, _)| shot.turn);
    Ok(shots)
}

/// Which player fires on `turn`. Host takes the even turns starting at 0.
pub fn shooter_for_turn(players: &Players, turn: u32) -> AgentPubKey {
    if turn % 2 == 0 {
        players.host.clone()
    } else {
        players.guest.clone()
    }
}

/// Assemble everything known about a game from the DHT.
#[hdk_extern]
pub fn get_game_state(game_hash: ActionHash) -> ExternResult<GameState> {
    let players = load_players(&game_hash)?;

    let host_committed = find_commitment(&game_hash, &players.host)?.is_some();
    let guest_committed = find_commitment(&game_hash, &players.guest)?.is_some();
    let host_revealed = find_reveal(&game_hash, &players.host)?.is_some();
    let guest_revealed = find_reveal(&game_hash, &players.guest)?.is_some();

    let shots = load_shots(&game_hash, &players)?;

    let mut host_shots = Vec::new();
    let mut guest_shots = Vec::new();
    for (shot, record) in &shots {
        if shot.shooter == players.host {
            host_shots.push(record.clone());
        } else {
            guest_shots.push(record.clone());
        }
    }

    // A fleet is 17 cells; sinking all of them wins.
    let hits_by = |records: &[ShotRecord]| -> u32 {
        records.iter().filter(|r| r.hit == Some(true)).count() as u32
    };
    let winner = if hits_by(&host_shots) >= TOTAL_SHIP_CELLS {
        Some(players.host.clone())
    } else if hits_by(&guest_shots) >= TOTAL_SHIP_CELLS {
        Some(players.guest.clone())
    } else {
        None
    };

    let next_turn = shots.len() as u32;

    let status = if winner.is_some() {
        if host_revealed && guest_revealed {
            GameStatus::Complete
        } else {
            GameStatus::Reveal
        }
    } else if host_committed && guest_committed {
        GameStatus::InProgress
    } else {
        GameStatus::WaitingForBoards
    };

    let current_turn = if status == GameStatus::InProgress {
        Some(shooter_for_turn(&players, next_turn))
    } else {
        None
    };

    Ok(GameState {
        game_hash,
        host: players.host,
        guest: players.guest,
        status,
        host_committed,
        guest_committed,
        host_shots,
        guest_shots,
        current_turn,
        next_turn,
        winner,
        host_revealed,
        guest_revealed,
        created_at: players.created_at,
    })
}
