//! Firing and answering shots.
//!
//! These refuse a bad move with a readable message before anything is written.
//! They are a courtesy to honest clients: turn order is enforced by validation,
//! and everything else by the replay.

use battleship_integrity::*;
use hdk::prelude::*;

use crate::game::*;
use crate::replay::replay;
use crate::signals::{notify, notify_self, BattleshipSignal};

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FireShotInput {
    pub game_hash: ActionHash,
    pub coordinate: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RespondToShotInput {
    pub shot_hash: ActionHash,
    pub hit: bool,
    /// Which ship was hit. Required for a hit, absent for a miss.
    pub ship: Option<ShipType>,
}

/// Call a coordinate on the opponent's board.
///
/// Refuses unless it is genuinely your turn: both boards sealed, no winner
/// yet, every previous shot answered, the turn parity pointing at you, and a
/// cell you have not fired at before.
#[hdk_extern]
pub fn fire_shot(input: FireShotInput) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    let players = load_players(&input.game_hash)?;
    let opponent = opponent_of(&players, &me)?;

    // Reject a malformed coordinate before writing anything. Validation would
    // catch it too, but failing here gives the caller a clear message instead
    // of a rejected op.
    if parse_coordinate(&input.coordinate).is_none() {
        return Err(err(format!(
            "coordinate {:?} is not a valid [A-J][0-9] cell",
            input.coordinate
        )));
    }

    let facts = load_facts(&input.game_hash, &players)?;
    let replay = replay(&facts);

    if replay.ending.is_some() {
        return Err(err("this game is already over"));
    }
    let (Some(_), Some(guest_commitment)) = (&replay.host.commitment, &replay.guest.commitment)
    else {
        return Err(err(
            "both players must commit a board before any shot is fired",
        ));
    };

    // Turn numbers run 0, 1, 2, ... across both players, so the next turn is
    // simply the number of shots so far.
    let turn = replay.moves.len() as u32;
    if facts.shooter_for_turn(turn) != me {
        return Err(err(format!(
            "it is not your turn: turn {turn} belongs to the other player"
        )));
    }

    // The move this shot follows. It names our answer to the last shot, so
    // there is nothing to follow until that has been given.
    let previous = match replay.moves.last() {
        None => guest_commitment.hash.clone(),
        Some(last) => match &last.answer {
            Some(answer) => answer.hash.clone(),
            None => return Err(err("the previous shot has not been answered yet")),
        },
    };

    if replay
        .moves
        .iter()
        .any(|m| m.shot.author == me && m.shot.entry.coordinate == input.coordinate)
    {
        return Err(err(format!("you have already fired at {}", input.coordinate)));
    }

    let shot_hash = create_entry(EntryTypes::Shot(Shot {
        game_hash: input.game_hash.clone(),
        turn,
        coordinate: input.coordinate.clone(),
        shooter: me,
        previous,
    }))?;

    link_to_game(&input.game_hash, &shot_hash)?;

    notify(
        &opponent,
        BattleshipSignal::ShotFired {
            game_hash: input.game_hash,
            shot_hash: shot_hash.clone(),
            coordinate: input.coordinate,
        },
    );

    Ok(shot_hash)
}

/// Answer a shot fired at you.
///
/// Only the defender may answer, and only once. The truthfulness of `hit` is
/// not checkable now - that is the whole point of the commitment - but it is
/// checked at the end by `verify_game`, which replays every answer against the
/// revealed board.
#[hdk_extern]
pub fn respond_to_shot(input: RespondToShotInput) -> ExternResult<ActionHash> {
    let me = my_pub_key()?;
    if input.hit != input.ship.is_some() {
        return Err(err("name the ship for a hit, and no ship for a miss"));
    }

    let shot_record = must_get_record(&input.shot_hash, "shot")?;
    let shot: Shot = entry_from_record(&shot_record, "Shot")?;
    // The authoritative shooter is the action author. The `shooter` field is
    // validated to match it, but read the action anyway: it is the signed fact.
    let shooter = shot_record.action().author().clone();

    let players = load_players(&shot.game_hash)?;
    let defender = opponent_of(&players, &shooter)?;

    if defender != me {
        return Err(err("only the player being shot at may answer a shot"));
    }

    let replayed = replay(&load_facts(&shot.game_hash, &players)?);
    let this_move = replayed
        .moves
        .iter()
        .find(|m| m.shot.hash == input.shot_hash);
    // One answer per shot. A second, different one would forfeit the game.
    if this_move.is_some_and(|m| m.answer.is_some()) {
        return Err(err("you have already answered this shot"));
    }
    if replayed.ending.is_some() {
        return Err(err("this game is already over"));
    }
    // Answering tells the shooter about our board, so not before theirs is sealed.
    if this_move.is_none() {
        return Err(err("this shot does not count yet: both boards must be sealed first"));
    }

    let result_hash = create_entry(EntryTypes::ShotResult(ShotResult {
        shot_hash: input.shot_hash.clone(),
        hit: input.hit,
        ship: input.ship,
        shooter: shooter.clone(),
    }))?;

    link_to_game(&shot.game_hash, &result_hash)?;

    notify(
        &shooter,
        BattleshipSignal::ShotResultReceived {
            game_hash: shot.game_hash.clone(),
            shot_hash: input.shot_hash,
            hit: input.hit,
            ship: input.ship,
        },
    );

    // This answer may have been the seventeenth hit. Re-read the game so both
    // sides learn the game is over from the same source.
    let state = get_game_state(shot.game_hash.clone())?;
    if state.ended_by.is_some() {
        let over = BattleshipSignal::GameOver {
            game_hash: shot.game_hash,
        };
        notify(&shooter, over.clone());
        notify_self(over);
    }

    Ok(result_hash)
}

/// Answer a shot honestly against a board you hold locally.
///
/// Convenience for a client that keeps its own fleet in memory: works out
/// what was hit, if anything, from the coordinate and calls `respond_to_shot`. The board
/// never leaves the caller.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AnswerShotInput {
    pub shot_hash: ActionHash,
    pub ships: Vec<ShipPlacement>,
}

#[hdk_extern]
pub fn answer_shot_with_board(input: AnswerShotInput) -> ExternResult<ActionHash> {
    let shot_record = must_get_record(&input.shot_hash, "shot")?;
    let shot: Shot = entry_from_record(&shot_record, "Shot")?;

    let (row, col) = parse_coordinate(&shot.coordinate)
        .ok_or_else(|| err(format!("shot has an invalid coordinate {:?}", shot.coordinate)))?;

    let ship = ship_at(&input.ships, row, col);
    respond_to_shot(RespondToShotInput {
        shot_hash: input.shot_hash,
        hit: ship.is_some(),
        ship,
    })
}
