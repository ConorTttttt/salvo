//! Battleship coordinator zome.
//!
//! Every rule that needs to look at the DHT lives here: whose turn it is,
//! whether a board was already committed, whether a reveal opens its
//! commitment. The integrity zome next door holds only the rules that can be
//! decided from a single op.

pub mod game;
pub mod lobby;
pub mod reveal;
pub mod shot;
pub mod signals;

pub use game::*;
pub use lobby::*;
pub use reveal::*;
pub use shot::*;
pub use signals::*;

use hdk::prelude::*;

/// Grant every agent the capability to send this cell remote signals.
///
/// Without this grant `send_remote_signal` is refused by the recipient and the
/// opponent's UI would never hear about a shot. The grant covers only
/// `recv_remote_signal`, so it lets other agents notify this cell and nothing
/// more.
#[hdk_extern]
pub fn init() -> ExternResult<InitCallbackResult> {
    let mut functions = HashSet::new();
    functions.insert((zome_info()?.name, "recv_remote_signal".into()));

    create_cap_grant(CapGrantEntry::new_zome_call_grant(
        "unrestricted-remote-signals".into(),
        GrantConstraint::Unrestricted,
        GrantedFunctions::Listed(functions),
    ))?;

    Ok(InitCallbackResult::Pass)
}

/// Receive a signal from a remote peer and hand it to this agent's UI clients.
#[hdk_extern]
pub fn recv_remote_signal(signal: BattleshipSignal) -> ExternResult<()> {
    emit_signal(signal)
}
