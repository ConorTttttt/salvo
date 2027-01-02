//! Game lifecycle: invites, board commitments, endings, and reading back the
//! full state of a game from the DHT.
//!
//! The rules themselves live in [`crate::replay`]; this module gathers the
//! records it judges, and refuses moves it would not accept.

use battleship_integrity::*;
use hdk::prelude::*;

use crate::lobby::withdraw_ready;
use crate::replay::*;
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
    /// The game is over; see `ended_by`. Players should now reveal.
    Reveal,
    /// The game is over and both players have revealed.
    Complete,
    /// Called off before it started. There is nothing to reveal.
    Cancelled,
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
    /// Why the game is over, or `None` while it is not.
    pub ended_by: Option<EndReason>,
    pub turn_limit_secs: Option<u32>,
    /// When `current_turn` runs out of time and may be claimed against.
    pub turn_deadline: Option<Timestamp>,
    /// When the winner forfeits if they still have not revealed.
    pub reveal_deadline: Option<Timestamp>,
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
pub struct CreateGameInviteInput {
    pub guest: AgentPubKey,
    /// Seconds each player has per move, or `None` for no limit.
    pub turn_limit_secs: Option<u32>,
}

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
/// found.
pub fn must_get_record(hash: &ActionHash, what: &str) -> ExternResult<Record> {
    get_record(hash)?.ok_or_else(|| err(format!("{what} {hash:?} was not found on the DHT")))
}

/// Game records can never change, so a copy we already hold is as good as the
/// network's. Only ask the network for ones we do not.
pub fn get_record(hash: &ActionHash) -> ExternResult<Option<Record>> {
    match get(hash.clone(), GetOptions::local())? {
        Some(record) => Ok(Some(record)),
        None => get(hash.clone(), GetOptions::network()),
    }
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
    pub turn_limit_secs: Option<u32>,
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
        turn_limit_secs: invite.turn_limit_secs,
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

/// File a record in its game's collection.
pub fn link_to_game(game_hash: &ActionHash, record: &ActionHash) -> ExternResult<()> {
    create_link(
        game_hash.clone(),
        record.clone(),
        LinkTypes::GameToRecord,
        (),
    )?;
    Ok(())
}

/// Every record of a game that has reached us and is not dated in the future.
///
/// A record that is linked but not here yet is skipped: the replay treats it as
/// a move not made yet, and a later read will find it.
pub fn load_facts(game_hash: &ActionHash, players: &Players) -> ExternResult<Facts> {
    let mut facts = Facts::new(
        players.host.clone(),
        players.guest.clone(),
        players.turn_limit_secs,
    );
    let is_player = |agent: &AgentPubKey| agent == &players.host || agent == &players.guest;

    // Anyone can create a link, so ask for the players' own and nothing else.
    let agents = [&players.host, &players.guest];
    let queries = agents
        .iter()
        .map(|agent| {
            let query = LinkQuery::try_new(game_hash.clone(), LinkTypes::GameToRecord)?
                .author((*agent).clone());
            Ok(GetLinksInput::from_query(query, GetStrategy::Network))
        })
        .collect::<ExternResult<Vec<_>>>()?;
    let mut seen = HashSet::new();
    let mut records = Vec::new();
    for (agent, mut links) in agents
        .into_iter()
        .zip(HDK.with(|h| h.borrow().get_links(queries))?)
    {
        links.retain(|l| &l.author == agent);
        links.sort_by(|a, b| {
            (a.timestamp, &a.create_link_hash).cmp(&(b.timestamp, &b.create_link_hash))
        });
        if links.len() > MAX_RECORDS_PER_PLAYER {
            // Flooding forfeits the game, so which ones are kept decides nothing.
            facts.flooders.push(agent.clone());
            links.truncate(MAX_RECORDS_PER_PLAYER);
        }
        // A few at a time, so as to stop at the first that is padded with junk. That
        // forfeits the game too, so the rest of this player's records decide nothing.
        for some in link_targets(links).chunks(RECORDS_AT_ONCE) {
            let found = get_records(some)?;
            let padded = found.iter().any(|(_, record)| is_padded(record));
            // Either player may have linked the same record.
            records.extend(
                found
                    .into_iter()
                    .filter(|(hash, record)| !is_padded(record) && seen.insert(hash.clone())),
            );
            if padded {
                facts.flooders.push(agent.clone());
                break;
            }
        }
    }

    for (hash, record) in records {
        let author = record.action().author().clone();
        if !is_player(&author) {
            continue;
        }
        let Some(entry) = game_entry(&record)? else {
            continue;
        };
        let at = record.action().timestamp();

        // A link can point anywhere, so count an entry only if it names this
        // game. (A shot result names a shot; the replay matches those up.)
        macro_rules! file {
            ($list:ident, $entry:expr) => {
                facts.$list.push(Fact { author, at, hash, entry: $entry })
            };
        }
        match entry {
            EntryTypes::BoardCommitment(e) if &e.game_hash == game_hash => file!(commitments, e),
            EntryTypes::Shot(e) if &e.game_hash == game_hash => file!(shots, e),
            EntryTypes::ShotResult(e) => file!(results, e),
            EntryTypes::BoardReveal(e) if &e.game_hash == game_hash => file!(reveals, e),
            EntryTypes::Resignation(e) if &e.game_hash == game_hash => file!(resignations, e),
            EntryTypes::TimeoutClaim(e) if &e.game_hash == game_hash => file!(claims, e),
            _ => {}
        }
    }
    Ok(facts.as_of(&my_pub_key()?, sys_time()?))
}

/// How many records of a game to hold in memory before looking at their size.
const RECORDS_AT_ONCE: usize = 8;

fn is_padded(record: &Record) -> bool {
    match record.entry().as_option() {
        Some(Entry::App(bytes)) => bytes.bytes().len() > MAX_RECORD_BYTES,
        _ => false,
    }
}

/// Like [`get_record`] for many at once: those that can be found.
fn get_records(hashes: &[ActionHash]) -> ExternResult<Vec<(ActionHash, Record)>> {
    let fetch = |hashes: &[ActionHash], options: GetOptions| {
        let inputs = hashes
            .iter()
            .map(|hash| GetInput::new(hash.clone().into(), options.clone()))
            .collect();
        HDK.with(|h| h.borrow().get(inputs))
    };
    let mut found = Vec::new();
    let mut keep = |hashes: Vec<ActionHash>, records: Vec<Option<Record>>| {
        let mut missing = Vec::new();
        for (hash, record) in hashes.into_iter().zip(records) {
            match record {
                Some(record) => found.push((hash, record)),
                None => missing.push(hash),
            }
        }
        missing
    };

    let records = fetch(hashes, GetOptions::local())?;
    let missing = keep(hashes.to_vec(), records);
    if !missing.is_empty() {
        // One failed request fails them all, and a player can link to records that
        // do not exist. So count a failure as "not here yet": those that did
        // arrive have been stored, and the next read will find them.
        let records = fetch(&missing, GetOptions::network()).unwrap_or_default();
        keep(missing, records);
    }
    Ok(found)
}

/// Decode an entry by its declared type. Guessing from the fields would not do:
/// a `Resignation` is a `game_hash`, which every other entry has as well.
fn game_entry(record: &Record) -> ExternResult<Option<EntryTypes>> {
    let Some(EntryType::App(def)) = record.action().entry_type() else {
        return Ok(None);
    };
    let Some(entry) = record.entry().as_option() else {
        return Ok(None);
    };
    EntryTypes::deserialize_from_type(def.zome_index, def.entry_index, entry)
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
pub fn create_game_invite(input: CreateGameInviteInput) -> ExternResult<ActionHash> {
    let CreateGameInviteInput {
        guest,
        turn_limit_secs,
    } = input;
    let me = my_pub_key()?;
    if guest == me {
        return Err(err("you cannot invite yourself to a game"));
    }

    let game_hash = create_entry(EntryTypes::GameInvite(GameInvite {
        guest_agent: guest.clone(),
        grid_size: GRID_SIZE,
        turn_limit_secs,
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
            turn_limit_secs,
        },
    );

    Ok(game_hash)
}

/// Accept an invite addressed to you.
///
/// There is no separate acceptance entry: accepting means filing the game
/// under your own agent key, which is what makes it appear in your game list
/// and marks you as having joined. Returns the hash of that link's action.
/// Accepting twice is harmless.
#[hdk_extern]
pub fn accept_invite(invite_hash: ActionHash) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&invite_hash)?;

    if players.guest != me {
        return Err(err("this invite was addressed to a different agent"));
    }

    for link in get_links(
        LinkQuery::try_new(me.clone(), LinkTypes::AgentToGame)?,
        GetStrategy::Local,
    )? {
        if link.target.clone().into_action_hash().as_ref() == Some(&invite_hash) {
            return Ok(link.create_link_hash);
        }
    }
    if get_game_state(invite_hash.clone())?.ended_by.is_some() {
        return Err(err("this game was cancelled"));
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

    let replay = replay(&load_facts(&input.game_hash, &players)?);
    let mine = if me == players.host { &replay.host } else { &replay.guest };
    if mine.commitment.is_some() {
        return Err(err("you have already committed a board for this game"));
    }
    if replay.ending.is_some() {
        return Err(err("this game is already over"));
    }

    let hash = create_entry(EntryTypes::BoardCommitment(BoardCommitment {
        game_hash: input.game_hash.clone(),
        board_hash: input.board_hash,
    }))?;

    link_to_game(&input.game_hash, &hash)?;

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

/// Assemble everything known about a game from the DHT.
#[hdk_extern]
pub fn get_game_state(game_hash: ActionHash) -> ExternResult<GameState> {
    let players = load_players(&game_hash)?;
    let facts = load_facts(&game_hash, &players)?;
    let replay = replay(&facts);

    let records = |shooter: &AgentPubKey| -> Vec<ShotRecord> {
        replay
            .moves
            .iter()
            .filter(|m| &m.shot.author == shooter)
            .map(|m| ShotRecord {
                turn: m.shot.entry.turn,
                coordinate: m.shot.entry.coordinate.clone(),
                hit: m.answer.as_ref().map(|a| a.entry.hit),
                ship: m.answer.as_ref().and_then(|a| a.entry.ship),
                shot_hash: m.shot.hash.clone(),
            })
            .collect()
    };

    let host_committed = replay.host.commitment.is_some();
    let guest_committed = replay.guest.commitment.is_some();
    let host_revealed = replay.host.reveal.is_some();
    let guest_revealed = replay.guest.reveal.is_some();
    let status = match &replay.ending {
        Some(e) if e.reason == EndReason::Cancelled => GameStatus::Cancelled,
        Some(_) if host_revealed && guest_revealed => GameStatus::Complete,
        Some(_) => GameStatus::Reveal,
        None if host_committed && guest_committed => GameStatus::InProgress,
        None => GameStatus::WaitingForBoards,
    };

    let next_turn = replay.moves.len() as u32;
    Ok(GameState {
        host_shots: records(&players.host),
        guest_shots: records(&players.guest),
        current_turn: (status == GameStatus::InProgress)
            .then(|| facts.shooter_for_turn(next_turn)),
        turn_deadline: match (players.turn_limit_secs, &replay.clock) {
            (Some(limit), Some((_, since))) => Some(after(*since, limit)),
            _ => None,
        },
        reveal_deadline: replay
            .reveal_clock
            .as_ref()
            .map(|(_, since)| after(*since, REVEAL_LIMIT_SECS)),
        winner: replay.ending.as_ref().and_then(|e| e.winner.clone()),
        ended_by: replay.ending.as_ref().map(|e| e.reason),
        turn_limit_secs: players.turn_limit_secs,
        game_hash,
        host: players.host,
        guest: players.guest,
        status,
        host_committed,
        guest_committed,
        next_turn,
        host_revealed,
        guest_revealed,
        created_at: players.created_at,
    })
}

// ---------------------------------------------------------------------------
// Ending a game early
// ---------------------------------------------------------------------------

/// Extra time before a claim is made, so that a move played in the last moments
/// can reach us. The replay would throw out a claim that missed one anyway.
pub const CLAIM_GRACE_SECS: u32 = 5;

/// Give up. Until you have fired or answered a shot this cancels the game, with
/// no winner; after that the opponent wins. A guest can use it to decline.
#[hdk_extern]
pub fn resign_game(game_hash: ActionHash) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&game_hash)?;
    let opponent = opponent_of(&players, &me)?;
    if replay(&load_facts(&game_hash, &players)?).ending.is_some() {
        return Err(err("this game is already over"));
    }

    let hash = create_entry(EntryTypes::Resignation(Resignation {
        game_hash: game_hash.clone(),
    }))?;
    link_to_game(&game_hash, &hash)?;
    notify(&opponent, BattleshipSignal::GameOver { game_hash });
    Ok(hash)
}

/// Win a game whose opponent has run out of time, either to move or, having
/// won, to reveal their board. Refused while they still have time.
#[hdk_extern]
pub fn claim_timeout(game_hash: ActionHash) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&game_hash)?;
    let opponent = opponent_of(&players, &me)?;
    let facts = load_facts(&game_hash, &players)?;
    let replay = replay(&facts);

    let (since, deadline) = if let Some((last_hit, at)) = replay.reveal_clock {
        if replay.ending.and_then(|e| e.winner).as_ref() == Some(&me) {
            return Err(err("you won: reveal your board to confirm it"));
        }
        (last_hit, after(at, REVEAL_LIMIT_SECS))
    } else if let Some((since, at)) = replay.clock {
        let Some(limit) = players.turn_limit_secs else {
            return Err(err("this game has no turn limit"));
        };
        if facts.shooter_for_turn(replay.moves.len() as u32) == me {
            return Err(err("it is your own turn"));
        }
        (since, after(at, limit))
    } else {
        return Err(err("nobody is on the clock in this game"));
    };
    if sys_time()? < after(deadline, CLAIM_GRACE_SECS) {
        return Err(err("your opponent still has time left"));
    }

    let hash = create_entry(EntryTypes::TimeoutClaim(TimeoutClaim {
        game_hash: game_hash.clone(),
        since,
    }))?;
    link_to_game(&game_hash, &hash)?;
    notify(&opponent, BattleshipSignal::GameOver { game_hash });
    Ok(hash)
}
