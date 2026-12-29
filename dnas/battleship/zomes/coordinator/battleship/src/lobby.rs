//! Finding a game: open invites, and who is ready to play.

use battleship_integrity::*;
use hdk::prelude::*;

use crate::game::*;

/// How long a "ready" listing counts. There is no heartbeat, so this bounds how
/// long a player who closed the app without withdrawing stays listed.
pub const READY_FOR_SECS: i64 = 30 * 60;

/// Listings dated further ahead than this are ignored. Timestamps are set by
/// the author, so without it a post-dated listing would never expire.
const CLOCK_SKEW_SECS: i64 = 5 * 60;

/// An invite addressed to you that you have not accepted.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PendingInvite {
    pub game_hash: ActionHash,
    pub host: AgentPubKey,
    pub created_at: Timestamp,
    pub turn_limit_secs: Option<u32>,
}

/// Someone advertising that they want a game.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReadyPlayer {
    pub agent: AgentPubKey,
    pub since: Timestamp,
}

/// Invites addressed to you that you have not accepted, newest first.
#[hdk_extern]
pub fn get_pending_invites(_: ()) -> ExternResult<Vec<PendingInvite>> {
    let me = my_pub_key()?;
    let accepted: HashSet<ActionHash> = get_my_games(())?.into_iter().collect();

    let mut invites = Vec::new();
    let mut seen = HashSet::new();
    for link in get_links(
        LinkQuery::try_new(me.clone(), LinkTypes::InviteToAgent)?,
        GetStrategy::Network,
    )? {
        let Some(game_hash) = link.target.into_action_hash() else {
            continue;
        };
        if accepted.contains(&game_hash) || !seen.insert(game_hash.clone()) {
            continue;
        }
        // The link can arrive before the invite does; it will be here next time.
        let Some(record) = get(game_hash.clone(), GetOptions::network())? else {
            continue;
        };
        // Validation checks only the link's shape, so make sure it leads to a
        // real invite, for me, from the agent who filed it.
        let Ok(invite) = entry_from_record::<GameInvite>(&record, "GameInvite") else {
            continue;
        };
        let host = record.action().author().clone();
        if invite.guest_agent != me || host != link.author {
            continue;
        }
        // Cancelled by the host, or declined.
        if get_game_state(game_hash.clone())?.ended_by.is_some() {
            continue;
        }
        invites.push(PendingInvite {
            game_hash,
            host,
            created_at: record.action().timestamp(),
            turn_limit_secs: invite.turn_limit_secs,
        });
    }
    invites.sort_by_key(|i| core::cmp::Reverse(i.created_at));
    Ok(invites)
}

/// The base every lobby listing hangs off. Nothing is stored at this hash.
fn lobby_anchor() -> ExternResult<EntryHash> {
    Path::from("lobby.ready").path_entry_hash()
}

/// Withdraw any listing of mine. Writes nothing if there is none.
pub fn withdraw_ready() -> ExternResult<()> {
    let me = my_pub_key()?;
    // Own links, so the local store is sufficient.
    for link in get_links(
        LinkQuery::try_new(lobby_anchor()?, LinkTypes::LobbyReady)?,
        GetStrategy::Local,
    )? {
        if link.author == me {
            delete_link(link.create_link_hash, GetOptions::local())?;
        }
    }
    Ok(())
}

/// Advertise that you are ready for a game, or stop. Inviting someone or
/// accepting an invite also withdraws the listing.
#[hdk_extern]
pub fn set_ready(ready: bool) -> ExternResult<()> {
    withdraw_ready()?;
    if ready {
        create_link(
            lobby_anchor()?,
            my_pub_key()?,
            LinkTypes::LobbyReady,
            (),
        )?;
    }
    Ok(())
}

/// Everyone currently advertising, yourself included, longest-waiting first.
#[hdk_extern]
pub fn get_ready_players(_: ()) -> ExternResult<Vec<ReadyPlayer>> {
    let now = sys_time()?.as_micros();
    let oldest = now - READY_FOR_SECS * 1_000_000;
    let newest = now + CLOCK_SKEW_SECS * 1_000_000;

    let mut players: Vec<ReadyPlayer> = Vec::new();
    for link in get_links(
        LinkQuery::try_new(lobby_anchor()?, LinkTypes::LobbyReady)?,
        GetStrategy::Network,
    )? {
        let at = link.timestamp.as_micros();
        if at < oldest || at > newest {
            continue;
        }
        // Validation guarantees the target is the author.
        match players.iter_mut().find(|p| p.agent == link.author) {
            Some(p) => p.since = p.since.max(link.timestamp),
            None => players.push(ReadyPlayer {
                agent: link.author,
                since: link.timestamp,
            }),
        }
    }
    players.sort_by_key(|p| p.since);
    Ok(players)
}
