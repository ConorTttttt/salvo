//! Signals pushed to the other player so their UI can react without polling.
//!
//! Signals are a courtesy, never the source of truth. They are fire-and-forget
//! and can be dropped if the recipient is offline, so every fact they carry is
//! also recoverable from the DHT via `get_game_state`. A UI should treat a
//! signal as "something changed, refresh", not as the record itself.

use battleship_integrity::{GameInvite, ShipType};
use hdk::prelude::*;

use crate::game::{entry_from_record, my_pub_key};

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BattleshipSignal {
    /// Someone invited you to a game. Their UI called `create_game_invite`
    /// naming your key; open `game_hash` to join.
    Invited {
        game_hash: ActionHash,
        host: AgentPubKey,
        turn_limit_secs: Option<u32>,
    },
    /// The opponent called a coordinate against you. Answer with
    /// `respond_to_shot`.
    ShotFired {
        game_hash: ActionHash,
        shot_hash: ActionHash,
        coordinate: String,
    },
    /// Your shot was answered.
    ShotResultReceived {
        game_hash: ActionHash,
        shot_hash: ActionHash,
        hit: bool,
        /// Which ship was hit, if any.
        ship: Option<ShipType>,
    },
    /// The game has ended, one way or another. Read the state for the result.
    GameOver {
        game_hash: ActionHash,
    },
    /// A player opened their commitment.
    BoardRevealed {
        game_hash: ActionHash,
        revealer: AgentPubKey,
    },
}

impl BattleshipSignal {
    /// Who this signal says it is from, if it says so.
    fn named_sender(&self) -> Option<&AgentPubKey> {
        match self {
            Self::Invited { host, .. } => Some(host),
            Self::BoardRevealed { revealer, .. } => Some(revealer),
            _ => None,
        }
    }

    /// The game it is about, unless that is one we may not know yet.
    fn known_game(&self) -> Option<&ActionHash> {
        match self {
            Self::Invited { .. } => None,
            Self::ShotFired { game_hash, .. }
            | Self::ShotResultReceived { game_hash, .. }
            | Self::GameOver { game_hash }
            | Self::BoardRevealed { game_hash, .. } => Some(game_hash),
        }
    }
}

/// Whether `sender` may tell us this: only our opponent can speak about a game,
/// and nobody can speak in another player's name.
///
/// Reads the local store only, so that a stranger cannot make us search the
/// network. A game in play is always there; a signal dropped because it is not
/// costs nothing, as the UI also polls.
pub fn may_send(sender: &AgentPubKey, signal: &BattleshipSignal) -> ExternResult<bool> {
    if signal.named_sender().is_some_and(|named| named != sender) {
        return Ok(false);
    }
    let Some(game_hash) = signal.known_game() else {
        return Ok(true);
    };
    let Some(record) = get(game_hash.clone(), GetOptions::local())? else {
        return Ok(false);
    };
    let Ok(invite) = entry_from_record::<GameInvite>(&record, "GameInvite") else {
        return Ok(false);
    };
    let me = my_pub_key()?;
    let host = record.action().author();
    Ok((host == &me && &invite.guest_agent == sender)
        || (host == sender && invite.guest_agent == me))
}

/// Send a signal to one remote agent.
///
/// Delivery failure is not an error the caller should care about: the write
/// that triggered the signal is already on the source chain and on its way to
/// the DHT. Swallowing the error here keeps a temporarily unreachable
/// opponent from failing an otherwise valid move.
pub fn notify(agent: &AgentPubKey, signal: BattleshipSignal) {
    let _ = send_remote_signal(signal, vec![agent.clone()]);
}

/// Emit a signal to this agent's own connected UI clients.
pub fn notify_self(signal: BattleshipSignal) {
    let _ = emit_signal(signal);
}
