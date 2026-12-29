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
//!   `shooter` field is the real author of the `Shot` it answers. A `Shot` also
//!   names the move it follows, so firing out of turn, or before answering the
//!   last shot, is rejected by every peer. A `TimeoutClaim` is checked against
//!   the timestamp of the record that started the clock. These derefs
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
//! * **Coordinator, but load-bearing anyway:** everything that needs the whole
//!   collection - which linked records belong to this game, whether a cell was
//!   fired at twice, whether a player contradicted themselves, whether a
//!   timeout claim beat the opponent's move, who won. All of it is decided by
//!   one pure function, `replay` in the coordinator, used by both
//!   `get_game_state` and `verify_game`. Every honest peer runs it over the
//!   same signed records, so a modified coordinator only fools itself.
//!
//! ## Timestamps
//!
//! Time limits compare action timestamps, which are set by their authors. A
//! modified client can lie about its own clock, within the bounds of its source
//! chain, where timestamps may not run backwards. There is no neutral clock in
//! a two-player peer-to-peer game to do better with.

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
    Ok(match game_for_player(game_hash, author)? {
        Ok(_) => ValidateCallbackResult::Valid,
        Err(reason) => ValidateCallbackResult::Invalid(reason),
    })
}

/// The host and invite of a game `author` plays in, or why it is not one.
fn game_for_player(
    game_hash: &ActionHash,
    author: &AgentPubKey,
) -> ExternResult<Result<(AgentPubKey, GameInvite), String>> {
    let record = must_get_valid_record(game_hash.clone())?;
    let host = record.action().author().clone();
    let Some(invite) = app_entry::<GameInvite>(&record) else {
        return Ok(Err("game_hash must name a GameInvite".into()));
    };
    if author != &host && author != &invite.guest_agent {
        return Ok(Err(
            "only the two players named by a game may publish records in it".into(),
        ));
    }
    Ok(Ok((host, invite)))
}

pub fn validate_game_invite(invite: &GameInvite, author: &AgentPubKey) -> ExternResult<ValidateCallbackResult> {
    if invite.grid_size != GRID_SIZE {
        return invalid(format!(
            "grid_size must be {GRID_SIZE}, found {}",
            invite.grid_size
        ));
    }
    if let Some(secs) = invite.turn_limit_secs {
        if !(MIN_TURN_LIMIT_SECS..=MAX_TURN_LIMIT_SECS).contains(&secs) {
            return invalid(format!(
                "turn limit must be {MIN_TURN_LIMIT_SECS} to {MAX_TURN_LIMIT_SECS} seconds, found {secs}"
            ));
        }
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
    let (host, invite) = match game_for_player(&shot.game_hash, author)? {
        Ok(game) => game,
        Err(reason) => return invalid(reason),
    };
    // The host takes the even turns, starting at 0.
    if (shot.turn % 2 == 0) != (author == &host) {
        return invalid(format!("turn {} belongs to the other player", shot.turn));
    }

    let previous = must_get_valid_record(shot.previous.clone())?;
    if shot.turn == 0 {
        let opens = app_entry::<BoardCommitment>(&previous)
            .is_some_and(|c| c.game_hash == shot.game_hash);
        if !opens || previous.action().author() != &invite.guest_agent {
            return invalid("the first shot must follow the guest's board commitment");
        }
        return Ok(ValidateCallbackResult::Valid);
    }
    // By induction this proves the whole order of play: that answer was only
    // valid because it answered a shot that itself followed the turn before.
    let Some(answer) = app_entry::<ShotResult>(&previous) else {
        return invalid("a shot must follow the answer to the previous shot");
    };
    if previous.action().author() != author {
        return invalid("a shot must follow the shooter's own answer");
    }
    let answered = must_get_valid_record(answer.shot_hash)?;
    match app_entry::<Shot>(&answered) {
        Some(s) if s.game_hash == shot.game_hash && s.turn.checked_add(1) == Some(shot.turn) => {
            Ok(ValidateCallbackResult::Valid)
        }
        _ => invalid("a shot must follow the answer to the turn before it"),
    }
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

/// See [`TimeoutClaim`] for what `since` may name.
pub fn validate_timeout_claim(
    claim: &TimeoutClaim,
    author: &AgentPubKey,
    claimed_at: Timestamp,
) -> ExternResult<ValidateCallbackResult> {
    let (host, invite) = match game_for_player(&claim.game_hash, author)? {
        Ok(game) => game,
        Err(reason) => return invalid(reason),
    };
    let since = must_get_valid_record(claim.since.clone())?;
    let since_author = since.action().author();

    let limit_secs = if let Some(shot) = app_entry::<Shot>(&since) {
        if shot.game_hash != claim.game_hash || since_author != author {
            return invalid("a timeout claim must name the claimant's own shot in this game");
        }
        invite.turn_limit_secs
    } else if let Some(commitment) = app_entry::<BoardCommitment>(&since) {
        if commitment.game_hash != claim.game_hash || author == &host {
            return invalid("only the guest may claim that the first turn was never taken");
        }
        invite.turn_limit_secs
    } else if let Some(result) = app_entry::<ShotResult>(&since) {
        let shot = must_get_valid_record(result.shot_hash)?;
        let in_game =
            app_entry::<Shot>(&shot).is_some_and(|s| s.game_hash == claim.game_hash);
        if !in_game || since_author != author {
            return invalid("a reveal claim must name the claimant's own answer in this game");
        }
        Some(REVEAL_LIMIT_SECS)
    } else {
        return invalid("a timeout claim must name a shot, a commitment or a shot result");
    };

    let Some(limit_secs) = limit_secs else {
        return invalid("this game has no turn limit");
    };
    let elapsed = claimed_at.as_micros().saturating_sub(since.action().timestamp().as_micros());
    if elapsed < i64::from(limit_secs) * 1_000_000 {
        return invalid("the time limit has not run out");
    }
    Ok(ValidateCallbackResult::Valid)
}

/// Dispatch an app entry to its rule, given the action's author and time.
fn validate_entry(
    entry: &EntryTypes,
    author: &AgentPubKey,
    at: Timestamp,
) -> ExternResult<ValidateCallbackResult> {
    match entry {
        EntryTypes::GameInvite(e) => validate_game_invite(e, author),
        EntryTypes::BoardCommitment(e) => validate_board_commitment(e, author),
        EntryTypes::Shot(e) => validate_shot(e, author),
        EntryTypes::ShotResult(e) => validate_shot_result(e, author),
        EntryTypes::BoardReveal(e) => validate_board_reveal(e, author),
        EntryTypes::Resignation(e) => validate_player_in_game(&e.game_hash, author),
        EntryTypes::TimeoutClaim(e) => validate_timeout_claim(e, author, at),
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
            OpEntry::CreateEntry { app_entry, action } => {
                validate_entry(&app_entry, action.author(), action.timestamp())
            }
            OpEntry::UpdateEntry { .. } => no_updates_or_deletes("game records"),
            _ => Ok(ValidateCallbackResult::Valid),
        },

        // CreateRecord sees the same creates again from the record authority's
        // side, plus the deletes. Re-checking the entry here keeps the rule
        // enforced no matter which authority a peer asks.
        FlatOp::CreateRecord(record_op) => match record_op {
            OpRecord::CreateEntry { app_entry, action } => {
                validate_entry(&app_entry, action.author(), action.timestamp())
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

        // Shape only. Checking that the target belongs to the game named by the
        // base would need a `must_get_*` pointing *sideways*, at an entry from
        // the same batch as the link, which validators often receive later;
        // that added ~50% to the two-conductor test suite. It also buys
        // nothing: the replay ignores records that belong to another game, so a
        // bad link can only corrupt the view of whoever wrote it.
        LinkTypes::GameToRecord => {
            if base_address.into_action_hash().is_none() {
                return invalid("link base must be an action hash");
            }
            Ok(ValidateCallbackResult::Valid)
        }
    }
}
