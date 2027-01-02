//! Battleship coordinator zome.
//!
//! The externs a client calls, and the replay that judges a whole game. The
//! integrity zome next door holds the rules every peer enforces on each record
//! as it arrives.

pub mod game;
pub mod lobby;
pub mod replay;
pub mod reveal;
pub mod shot;
pub mod signals;

pub use game::*;
pub use lobby::*;
pub use replay::*;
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
///
/// Anyone who knows our key can call this, so drop whatever the caller has no
/// business telling us. The conductor has checked their signature.
#[hdk_extern]
pub fn recv_remote_signal(signal: BattleshipSignal) -> ExternResult<()> {
    if may_send(&call_info()?.provenance, &signal)? {
        emit_signal(signal)?;
    }
    Ok(())
}
