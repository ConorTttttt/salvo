//! Finding a game: open invites, and who is ready to play.

use battleship_integrity::*;
use hdk::prelude::*;
use std::collections::HashMap;

use crate::game::*;
use crate::replay::CLOCK_SKEW_SECS;

/// How long a "ready" listing counts. There is no heartbeat, so this bounds how
/// long a player who closed the app without withdrawing stays listed.
pub const READY_FOR_SECS: i64 = 30 * 60;

/// Listings and invites dated further ahead than this are ignored. Timestamps are
/// set by the author, so without it a post-dated one would never expire.
const SKEW_MICROS: i64 = CLOCK_SKEW_SECS as i64 * 1_000_000;

/// How long an unanswered invite stays open.
pub const INVITE_FOR_SECS: i64 = 30 * 24 * 60 * 60;

/// Anyone can invite anyone, as often as they like. These bound what a flood of
/// invites can cost: the newest few from each player, and so many altogether.
pub const MAX_INVITES_PER_HOST: usize = 3;
pub const MAX_INVITES: usize = 20;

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

/// Which invite links to look at: the newest from each host, newest first.
/// `now` is in microseconds.
fn worth_reading(mut links: Vec<Link>, now: i64) -> Vec<Link> {
    links.retain(|l| {
        let at = l.timestamp.as_micros();
        at >= now - INVITE_FOR_SECS * 1_000_000 && at <= now + SKEW_MICROS
    });
    links.sort_by_key(|l| core::cmp::Reverse(l.timestamp));
    let mut seen = HashSet::new();
    let mut per_host: HashMap<AgentPubKey, usize> = HashMap::new();
    links.retain(|l| {
        if !seen.insert(l.target.clone()) {
            return false;
        }
        let count = per_host.entry(l.author.clone()).or_default();
        *count += 1;
        *count <= MAX_INVITES_PER_HOST
    });
    links.truncate(MAX_INVITES);
    links
}

/// Invites addressed to you that you have not accepted, newest first. Limited in
/// number and age; an older one can still be accepted by its hash.
#[hdk_extern]
pub fn get_pending_invites(_: ()) -> ExternResult<Vec<PendingInvite>> {
    let me = my_pub_key()?;
    let accepted: HashSet<ActionHash> = get_my_games(())?.into_iter().collect();

    let now = sys_time()?.as_micros();
    let oldest = Timestamp::from_micros(now - INVITE_FOR_SECS * 1_000_000);
    let mut links = get_links(
        LinkQuery::try_new(me.clone(), LinkTypes::InviteToAgent)?.after(oldest),
        GetStrategy::Network,
    )?;
    links.retain(|l| {
        let game_hash = l.target.clone().into_action_hash();
        game_hash.is_some_and(|hash| !accepted.contains(&hash))
    });

    let mut invites = Vec::new();
    for link in worth_reading(links, now) {
        let Some(game_hash) = link.target.into_action_hash() else {
            continue;
        };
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
    let newest = now + SKEW_MICROS;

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

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000 * 24 * 60 * 60 * 1_000_000;

    fn invite(host: u8, id: u32, secs_ago: i64) -> Link {
        let me = AgentPubKey::from_raw_36(vec![0; 36]);
        let mut raw = vec![host; 36];
        raw[..4].copy_from_slice(&id.to_be_bytes());
        let game = ActionHash::from_raw_36(raw);
        Link {
            author: AgentPubKey::from_raw_36(vec![host; 36]),
            base: me.into(),
            target: game.clone().into(),
            timestamp: Timestamp::from_micros(NOW - secs_ago * 1_000_000),
            zome_index: 0.into(),
            link_type: 0.into(),
            tag: ().into(),
            create_link_hash: game,
        }
    }

    #[test]
    fn one_player_cannot_crowd_out_the_others() {
        let mut links: Vec<_> = (0..5_000).map(|i| invite(1, i, i64::from(i))).collect();
        links.push(invite(2, 0, 9_000));
        let kept = worth_reading(links, NOW);
        assert_eq!(kept.len(), MAX_INVITES_PER_HOST + 1);
        assert_eq!(kept.last().unwrap().author, AgentPubKey::from_raw_36(vec![2; 36]));
        assert_eq!(kept[0].timestamp.as_micros(), NOW, "newest first");
    }

    #[test]
    fn many_players_cannot_fill_the_list_without_end() {
        let links = (0..200).map(|i| invite(i, 0, 10)).collect();
        assert_eq!(worth_reading(links, NOW).len(), MAX_INVITES);
    }

    #[test]
    fn expired_postdated_and_repeated_invites_are_skipped() {
        let links = vec![
            invite(1, 0, INVITE_FOR_SECS + 1),
            invite(2, 0, -i64::from(CLOCK_SKEW_SECS) - 1),
            invite(3, 0, 5),
            invite(3, 0, 5),
        ];
        assert_eq!(worth_reading(links, NOW).len(), 1);
    }
}
