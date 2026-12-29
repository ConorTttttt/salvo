//! Signals pushed to the other player so their UI can react without polling.
//!
//! Signals are a courtesy, never the source of truth. They are fire-and-forget
//! and can be dropped if the recipient is offline, so every fact they carry is
//! also recoverable from the DHT via `get_game_state`. A UI should treat a
//! signal as "something changed, refresh", not as the record itself.

use battleship_integrity::ShipType;
use hdk::prelude::*;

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
