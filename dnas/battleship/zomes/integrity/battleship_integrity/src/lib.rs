//! Battleship integrity zome.
//!
//! Defines the entry and link types of the game and the rules every peer
//! enforces on them. See [`validate`] for what belongs here versus in the
//! coordinator zome.

pub mod entry_types;
pub mod link_types;
pub mod validate;

pub use entry_types::*;
pub use link_types::*;

use hdi::prelude::*;

#[hdk_extern]
pub fn validate(op: Op) -> ExternResult<ValidateCallbackResult> {
    validate::validate_op(op)
}
