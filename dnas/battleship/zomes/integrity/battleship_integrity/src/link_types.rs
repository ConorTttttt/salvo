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
    /// Game -> every record made in it: commitments, shots, results, reveals,
    /// resignations and timeout claims. One collection, so a whole game can be
    /// read with a single link query.
    GameToRecord,
    /// Invited agent's key -> game, authored by the host. This is how an
    /// invite reaches a guest who was offline when the signal was sent.
    InviteToAgent,
    /// Shared lobby anchor -> agent key: "I am ready for a game". The only
    /// link type that may be deleted, and only by its author.
    LobbyReady,
}
