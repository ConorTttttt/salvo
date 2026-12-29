//! Integrity rules - the rules every peer enforces.
//!
//! ## Why this file is the only enforcement that counts
//!
//! The integrity zome is hashed into the DNA; the coordinator zome is not. Two
//! peers running different coordinators are still on the same network, so an
//! attacker can install a modified coordinator that authors any entry this file
//! permits. Every rule that lives *only* in the coordinator is therefore
//! advisory - a convenience for honest clients, not a defence.
//!
//! ## What validation may read
//!
//! Validation runs on every peer holding a copy of the data and must reach the
//! same verdict everywhere, so `get()` and `get_links()` are unavailable - they
//! do not exist in `hdi` at all. DHT reads are *not* forbidden though: the
//! `must_get_*` family is the sanctioned way to reach them. An unresolved
//! dependency makes the callback defer with `UnresolvedDependencies` rather
//! than return a verdict, so every validator eventually agrees.
//!
//! ## The split, as it actually falls out
//!
//! * **Here, entry rules:** shape (digest length, coordinate grammar, fleet
//!   legality) **and** the backward-pointing relational facts - that a record
//!   names a real game (`must_get_valid_record` on `game_hash`), was authored
//!   by one of that game's two players, and, for a `ShotResult`, that its
//!   `shooter` field is the real author of the `Shot` it answers. These derefs
//!   point at records created earlier in the game, so they resolve on the
//!   first validation pass.
//!
//! * **Here, link rules: shape only.** Base and target are the right *kind* of
//!   hash; an `AgentToGame` link is authored by the agent it is based on. That
//!   is all. "The link's target is an entry belonging to the game named by its
//!   base" would need a `must_get_*` that points *sideways* at an entry from
//!   the same authoring batch - which the link authority often has not received
//!   yet - so every such link would park on `UnresolvedDependencies`. It is
//!   also unnecessary here: see the next point.
//!
//! * **Coordinator, but load-bearing anyway:** collection membership - "this
//!   linked record actually belongs to this game" - is filtered in the shared
//!   readers `load_shots` / `find_commitment` / `find_reveal`. Those are called
//!   by both `get_game_state` and `verify_game`, so a record linked into the
//!   wrong game's collection is ignored by every honest client *and* by the
//!   audit. A modified coordinator that skips the filter only corrupts its own
//!   local view.
//!
//! * **Coordinator, genuinely advisory:** whose turn it is, whether both
//!   boards are sealed, whether the game is over. These need the whole
//!   collection and a modified peer can lie about them mid-game; `verify_game`
//!   is what settles the record at the end.

use hdi::prelude::*;

use crate::entry_types::*;
use crate::link_types::LinkTypes;

/// Reject with a message. (`UnresolvedDependencies` is not returned explicitly
/// anywhere here - the `must_get_*` calls raise it themselves when a dependency
/// has not arrived, and the callback re-runs once it has.)
fn invalid(msg: impl Into<String>) -> ExternResult<ValidateCallbackResult> {
    Ok(ValidateCallbackResult::Invalid(msg.into()))
}

/// Read an app entry out of a record, or `None` if it is not that type.
fn app_entry<T>(record: &Record) -> Option<T>
where
    T: TryFrom<SerializedBytes, Error = SerializedBytesError>,
{
    record.entry().to_app_option::<T>().ok().flatten()
}

/// `game_hash` must name a real `GameInvite`, and `author` must be one of its
/// two players.
///
/// Without this, a peer running a modified coordinator could author a
/// `BoardCommitment`, `Shot` or `BoardReveal` into a game it is not playing.
/// `must_get_valid_record` defers rather than fails when the game has not
/// reached this validator yet, which is what keeps the check deterministic.
fn validate_player_in_game(
    game_hash: &ActionHash,
    author: &AgentPubKey,
) -> ExternResult<ValidateCallbackResult> {
    let record = must_get_valid_record(game_hash.clone())?;
    let host = record.action().author().clone();
    let Some(invite) = app_entry::<GameInvite>(&record) else {
        return invalid("game_hash must name a GameInvite");
    };
    if author != &host && author != &invite.guest_agent {
        return invalid("only the two players named by a game may publish records in it");
    }
    Ok(ValidateCallbackResult::Valid)
}

pub fn validate_game_invite(invite: &GameInvite, author: &AgentPubKey) -> ExternResult<ValidateCallbackResult> {
    if invite.grid_size != GRID_SIZE {
        return invalid(format!(
            "grid_size must be {GRID_SIZE}, found {}",
            invite.grid_size
        ));
    }
    // A game needs two distinct players.
    if &invite.guest_agent == author {
        return invalid("a player cannot invite themselves");
    }
    Ok(ValidateCallbackResult::Valid)
}

pub fn validate_board_commitment(
    commitment: &BoardCommitment,
    author: &AgentPubKey,
) -> ExternResult<ValidateCallbackResult> {
    if commitment.board_hash.len() != BOARD_HASH_LEN {
        return invalid(format!(
            "board_hash must be {BOARD_HASH_LEN} bytes (SHA-256), found {}",
            commitment.board_hash.len()
        ));
    }
    validate_player_in_game(&commitment.game_hash, author)
}

pub fn validate_shot(shot: &Shot, author: &AgentPubKey) -> ExternResult<ValidateCallbackResult> {
    // The coordinate grammar is [A-J][0-9]: one row letter, one column digit.
    if parse_coordinate(&shot.coordinate).is_none() {
        return invalid(format!(
            "coordinate {:?} is not a valid [A-J][0-9] cell",
            shot.coordinate
        ));
    }
    // Nobody may fire on someone else's behalf.
    if &shot.shooter != author {
        return invalid("shooter must be the author of the shot");
    }
    validate_player_in_game(&shot.game_hash, author)
}

pub fn validate_shot_result(result: &ShotResult, author: &AgentPubKey) -> ExternResult<ValidateCallbackResult> {
    // A hit names the ship it landed on, and a miss names none.
    if result.hit != result.ship.is_some() {
        return invalid("a shot result must name a ship if, and only if, it is a hit");
    }
    // `shooter` is a self-declared field, so checking `result.shooter != author`
    // on its own proves nothing: a shooter who names their opponent here becomes
    // eligible to answer their own shot, and can then report "hit" on all
    // seventeen cells regardless of the opponent's real board. Bind the claim to
    // the Shot record before trusting it.
    let record = must_get_valid_record(result.shot_hash.clone())?;
    let real_shooter = record.action().author().clone();
    let Some(shot) = app_entry::<Shot>(&record) else {
        return invalid("shot_hash must name a Shot");
    };
    if result.shooter != real_shooter {
        return invalid("shooter must be the agent who actually authored the shot");
    }
    // A player may not answer their own shot.
    if &result.shooter == author {
        return invalid("a shot result must be authored by the defending player, not the shooter");
    }
    // ...and the answer must come from the other player in that same game,
    // not from a bystander.
    validate_player_in_game(&shot.game_hash, author)
}

pub fn validate_board_reveal(
    reveal: &BoardReveal,
    author: &AgentPubKey,
) -> ExternResult<ValidateCallbackResult> {
    if reveal.salt.len() != SALT_LEN {
        return invalid(BoardError::BadSaltLength(reveal.salt.len()).to_string());
    }
    // Exactly five ships of the right sizes, in bounds, non-overlapping.
    if let Err(e) = validate_fleet(&reveal.ships) {
        return invalid(e.to_string());
    }
    validate_player_in_game(&reveal.game_hash, author)
}

/// Dispatch an app entry to its rule, given the action's author.
fn validate_entry(entry: &EntryTypes, author: &AgentPubKey) -> ExternResult<ValidateCallbackResult> {
    match entry {
        EntryTypes::GameInvite(e) => validate_game_invite(e, author),
        EntryTypes::BoardCommitment(e) => validate_board_commitment(e, author),
        EntryTypes::Shot(e) => validate_shot(e, author),
        EntryTypes::ShotResult(e) => validate_shot_result(e, author),
        EntryTypes::BoardReveal(e) => validate_board_reveal(e, author),
    }
}

/// Game records are an append-only audit trail. Rewriting or retracting a
/// shot after the fact would break the fairness proof, so neither is allowed.
fn no_updates_or_deletes(what: &str) -> ExternResult<ValidateCallbackResult> {
    invalid(format!("{what} are append-only and cannot be modified"))
}

pub fn validate_op(op: Op) -> ExternResult<ValidateCallbackResult> {
    match op.flattened::<EntryTypes, LinkTypes>()? {
        // CreateEntry carries the entry and its Create/Update action.
        FlatOp::CreateEntry(entry_op) => match entry_op {
            OpEntry::CreateEntry { app_entry, action } => validate_entry(&app_entry, action.author()),
            OpEntry::UpdateEntry { .. } => no_updates_or_deletes("game records"),
            _ => Ok(ValidateCallbackResult::Valid),
        },

        // CreateRecord sees the same creates again from the record authority's
        // side, plus the deletes. Re-checking the entry here keeps the rule
        // enforced no matter which authority a peer asks.
        FlatOp::CreateRecord(record_op) => match record_op {
            OpRecord::CreateEntry { app_entry, action } => {
                validate_entry(&app_entry, action.author())
            }
            OpRecord::UpdateEntry { .. } => no_updates_or_deletes("game records"),
            OpRecord::DeleteEntry { .. } => no_updates_or_deletes("game records"),
            OpRecord::DeleteLink { action } => {
                let original = must_get_action(action.data.link_add_address.clone())?;
                let original = original.action();
                let ActionData::CreateLink(link) = &original.data else {
                    return invalid("a link deletion must name a link creation");
                };
                match LinkTypes::from_type(link.zome_index, link.link_type)? {
                    Some(link_type) => {
                        validate_delete_link(link_type, original.author(), action.author())
                    }
                    None => Ok(ValidateCallbackResult::Valid),
                }
            }
            _ => Ok(ValidateCallbackResult::Valid),
        },

        FlatOp::Link(link_op) => match link_op {
            OpLink::DeleteLink {
                original_action,
                link_type,
                action,
            } => validate_delete_link(link_type, original_action.author(), action.author()),

            // Link creation: the shape of each link type.
            OpLink::CreateLink { link_type, action } => validate_create_link(
                action.data.base_address.clone(),
                action.data.target_address.clone(),
                link_type,
                action.author(),
            ),
        },

        // Everything else (agent activity, updates to non-app entries, ...)
        // has no app-specific rule.
        _ => Ok(ValidateCallbackResult::Valid),
    }
}

/// Game links are part of the audit trail. A lobby listing is not, so its
/// author, and nobody else, may withdraw it.
fn validate_delete_link(
    link_type: LinkTypes,
    original_author: &AgentPubKey,
    author: &AgentPubKey,
) -> ExternResult<ValidateCallbackResult> {
    match link_type {
        LinkTypes::LobbyReady if original_author == author => Ok(ValidateCallbackResult::Valid),
        LinkTypes::LobbyReady => invalid("only its author may withdraw a lobby listing"),
        _ => no_updates_or_deletes("game links"),
    }
}

fn validate_create_link(
    base_address: AnyLinkableHash,
    target_address: AnyLinkableHash,
    link_type: LinkTypes,
    author: &AgentPubKey,
) -> ExternResult<ValidateCallbackResult> {
    // The one link type whose target is an agent rather than a game record.
    if let LinkTypes::LobbyReady = link_type {
        if base_address.into_entry_hash().is_none() {
            return invalid("LobbyReady must be based on the lobby anchor");
        }
        if target_address.into_agent_pub_key().as_ref() != Some(author) {
            return invalid("an agent may only list themselves in the lobby");
        }
        return Ok(ValidateCallbackResult::Valid);
    }

    if target_address.into_action_hash().is_none() {
        return invalid("link target must be an action hash");
    }

    match link_type {
        // The only link rule that constrains *who* may create the link: an
        // agent may only file a game under their own key, or one player could
        // stuff another player's game list.
        LinkTypes::AgentToGame => {
            let Some(base_agent) = base_address.into_agent_pub_key() else {
                return invalid("AgentToGame must be based on an agent public key");
            };
            if &base_agent != author {
                return invalid("an agent may only link games to their own public key");
            }
            Ok(ValidateCallbackResult::Valid)
        }

        // Anyone may invite anyone, so only the shape is checked here. Whether
        // the target really is an invite for this agent, written by the link's
        // author, is checked by the reader, `get_pending_invites`.
        LinkTypes::InviteToAgent => {
            if base_address.into_agent_pub_key().is_none() {
                return invalid("InviteToAgent must be based on an agent public key");
            }
            Ok(ValidateCallbackResult::Valid)
        }

        LinkTypes::LobbyReady => unreachable!("handled above"),

        // The game-scoped links are shape-checked only. "This link's target is
        // an entry that belongs to the game named by its base" is a
        // collection-membership rule, and it is enforced where the collection
        // is *read* - `load_shots`, `find_commitment`, `find_reveal`, all
        // shared by `get_game_state` and `verify_game` - not here.
        //
        // Deliberately not here, for two reasons. (1) Cost: `must_get_*` on the
        // link target points *sideways* - at an entry authored in the same
        // batch as the link, which each validating authority receives
        // independently and often after the link, so the link parks on
        // `UnresolvedDependencies` and re-runs on a later pass. Measured: it
        // added ~50% to the two-conductor sweettest suite. (Backward-pointing
        // `must_get_*`, like the GameInvite deref in `validate_player_in_game`,
        // is free - every validator already holds a record from earlier in the
        // game.) (2) It buys nothing a reader check does not: a link into the
        // wrong game's collection is ignored by every honest reader and by the
        // audit, so the worst it can do is corrupt the local view of whoever
        // authored the bad link.
        //
        // The entry-level rules (`validate_shot`, `validate_shot_result`, ...)
        // still bind each entry to a real game it may appear in, via
        // backward-pointing `must_get_valid_record` calls that resolve on the
        // first try. Those are load-bearing and stay.
        LinkTypes::GameToCommitment
        | LinkTypes::GameToShot
        | LinkTypes::ShotToResult
        | LinkTypes::GameToReveal => {
            if base_address.into_action_hash().is_none() {
                return invalid("link base must be an action hash");
            }
            Ok(ValidateCallbackResult::Valid)
        }
    }
}
