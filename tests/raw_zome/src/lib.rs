//! Test only: a cheating client. Publishes whatever it is given, with none of
//! the real coordinator's checks, to show what the integrity zome and the
//! replay stop on their own.

use battleship_integrity::*;
use hdk::prelude::*;

fn publish(game_hash: ActionHash, entry: EntryTypes) -> ExternResult<ActionHash> {
    let hash = create_entry(entry)?;
    create_link(game_hash, hash.clone(), LinkTypes::GameToRecord, ())?;
    Ok(hash)
}

#[hdk_extern]
pub fn raw_shot(shot: Shot) -> ExternResult<ActionHash> {
    publish(shot.game_hash.clone(), EntryTypes::Shot(shot))
}

#[hdk_extern]
pub fn raw_commitment(commitment: BoardCommitment) -> ExternResult<ActionHash> {
    publish(
        commitment.game_hash.clone(),
        EntryTypes::BoardCommitment(commitment),
    )
}

#[hdk_extern]
pub fn raw_claim(claim: TimeoutClaim) -> ExternResult<ActionHash> {
    publish(claim.game_hash.clone(), EntryTypes::TimeoutClaim(claim))
}
