//! Link types.
//!
//! Links are how a game is discovered and replayed. Every link base is either
//! an agent key or the game's `ActionHash`, so a peer holding only the game
//! hash can pull the entire history and check it.

use hdi::prelude::*;

#[hdk_link_types]
pub enum LinkTypes {
    /// Agent key -> game `ActionHash`. Both the host (at invite time) and the
    /// guest (on accepting) create one, which is what makes a game show up in
    /// `get_my_games` for each side.
    AgentToGame,
    /// Game -> `BoardCommitment`. Needed to tell whether both players have
    /// sealed a board yet, and to check reveals against.
    GameToCommitment,
    /// Game -> `Shot`, tagged with the turn number as 4 big-endian bytes so
    /// the coordinator can order shots without fetching each one first.
    GameToShot,
    /// `Shot` -> `ShotResult`, so a shot can be paired with its answer.
    ShotToResult,
    /// Game -> `BoardReveal`.
    GameToReveal,
}
