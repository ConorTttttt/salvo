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

/// Attach `count` records to a game that are not records of it at all.
#[hdk_extern]
pub fn raw_flood((game_hash, count): (ActionHash, u32)) -> ExternResult<()> {
    for _ in 0..count {
        create_link(
            game_hash.clone(),
            game_hash.clone(),
            LinkTypes::GameToRecord,
            (),
        )?;
    }
    Ok(())
}

/// The app's own signals, as a cheat would forge them.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ForgedSignal {
    Invited {
        game_hash: ActionHash,
        host: AgentPubKey,
        turn_limit_secs: Option<u32>,
    },
    GameOver {
        game_hash: ActionHash,
    },
    BoardRevealed {
        game_hash: ActionHash,
        revealer: AgentPubKey,
    },
}

#[hdk_extern]
pub fn raw_signal((to, signal): (AgentPubKey, ForgedSignal)) -> ExternResult<()> {
    match call_remote(to, "battleship", "recv_remote_signal".into(), None, signal)? {
        ZomeCallResponse::Ok(_) => Ok(()),
        other => Err(wasm_error!(WasmErrorInner::Guest(format!("{other:?}")))),
    }
}
