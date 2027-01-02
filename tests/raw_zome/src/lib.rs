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

/// A `BoardCommitment` with a field that the rules do not know about, and so ignore.
#[derive(Serialize, Deserialize, Debug, SerializedBytes)]
#[serde(rename_all = "camelCase")]
struct PaddedCommitment {
    game_hash: ActionHash,
    board_hash: Vec<u8>,
    #[serde(with = "serde_bytes")]
    junk: Vec<u8>,
}

/// Attach `count` records of `size` bytes each to a game.
#[hdk_extern]
pub fn raw_padding(
    (commitment, count, size): (BoardCommitment, u32, u32),
) -> ExternResult<()> {
    for n in 0..count {
        let padded = PaddedCommitment {
            game_hash: commitment.game_hash.clone(),
            board_hash: commitment.board_hash.clone(),
            junk: vec![n as u8; size as usize],
        };
        let bytes = SerializedBytes::try_from(padded).map_err(|e| wasm_error!(e))?;
        let hash = create(CreateInput::new(
            ScopedEntryDefIndex::try_from(UnitEntryTypes::BoardCommitment)?,
            EntryVisibility::Public,
            Entry::app(bytes).map_err(|e| wasm_error!(WasmErrorInner::Guest(e.to_string())))?,
            ChainTopOrdering::default(),
        ))?;
        create_link(commitment.game_hash.clone(), hash, LinkTypes::GameToRecord, ())?;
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
