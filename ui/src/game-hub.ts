/**
 * Running inside Game Hub (or any Moss build).
 *
 * There the game belongs to a party, a private group of players. The host page
 * sets up the conductor connection and knows the members, so nobody has to
 * exchange agent keys. This is the part of the host's window interface that the
 * game uses; `@theweave/api` documents all of it.
 */

import {
  encodeHashToBase64,
  type AgentPubKey,
  type AppClient,
} from '@holochain/client';

import type { QuickMatchTask } from './quick-match';
import type { GameState } from './types';

interface Profile {
  nickname: string;
}

interface ProfilesClient {
  getAgentProfile(agent: AgentPubKey): Promise<{ entry: Profile } | undefined>;
}

interface RenderInfo {
  type: string;
  appletClient: AppClient;
  profilesClient: ProfilesClient;
}

type PeerStatuses = Record<string, { lastSeen: number; status: string }>;

interface HostServices {
  /** Everyone in the party who has added the game. */
  appletParticipants(): Promise<AgentPubKey[]>;
  onPeerStatusUpdate(callback: (statuses: PeerStatuses) => void): () => void;
  notifyFrame(notifications: HostNotification[]): Promise<unknown>;
  /** Missing in hosts without a match history. */
  reportMatch?(result: MatchResult): Promise<void>;
  /** Missing in hosts that do not arrange matches. */
  quickMatch?(finished: number): Promise<QuickMatchTask | null>;
}

interface MatchResult {
  matchId: string;
  /** 1 is the best place. */
  players: { agent: AgentPubKey; place: number }[];
  /** Milliseconds since the epoch. */
  startedAt: number;
}

interface HostNotification {
  title: string;
  body: string;
  notification_type: string;
  icon_src: undefined;
  urgency: 'low' | 'medium' | 'high';
  timestamp: number;
}

declare global {
  interface Window {
    __WEAVE_API__?: HostServices;
    __WEAVE_RENDER_INFO__?: RenderInfo;
  }
}

export interface PartyMember {
  agent: AgentPubKey;
  /** Undefined until their profile has arrived. */
  name: string | undefined;
  /** Undefined until the host has reported who is there. */
  online: boolean | undefined;
}

/** The host reports each peer about every 5 seconds while they are connected. */
const ONLINE_FOR_MS = 60_000;

export function inGameHub(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.location?.protocol === 'applet:' || !!window.__WEAVE_API__)
  );
}

/** Names of the party members, by base64 key. */
const names = new Map<string, string>();

export function partyName(key: string): string | null {
  return names.get(key) ?? null;
}

/** Online members first, then by name; members without a name come last. */
export function sortMembers(members: PartyMember[]): PartyMember[] {
  return [...members].sort(
    (a, b) =>
      Number(!!b.online) - Number(!!a.online) ||
      Number(!a.name) - Number(!b.name) ||
      (a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' }),
  );
}

export function isOnline(
  status: { lastSeen: number; status: string } | undefined,
  now = Date.now(),
): boolean {
  return !!status && status.status !== 'offline' && now - status.lastSeen < ONLINE_FOR_MS;
}

/**
 * What the host should know about a game: who won, once that is settled. A player who
 * sank the fleet, or was resigned to, still has to open their own board, and forfeits
 * otherwise. A game that
 * was called off, or that both players spoiled, has no result.
 */
export function matchResult(state: GameState): MatchResult | undefined {
  const { host, guest, winner, endedBy } = state;
  if (!winner) return undefined;
  const hostWon = encodeHashToBase64(winner) === encodeHashToBase64(host);
  const winnerRevealed = hostWon ? state.hostRevealed : state.guestRevealed;
  const mustReveal = endedBy === 'fleetSunk' || state.revealDeadline !== null;
  if (mustReveal && !winnerRevealed) return undefined;
  return {
    matchId: encodeHashToBase64(state.gameHash),
    players: [
      { agent: host, place: hostWon ? 1 : 2 },
      { agent: guest, place: hostWon ? 2 : 1 },
    ],
    startedAt: Math.floor(state.createdAt / 1000),
  };
}

const REPORT_AGAIN_AFTER_MS = 60_000;

export class Party {
  private statuses: PeerStatuses | undefined;
  /** The results that the host has, or was given lately, by game. */
  private readonly reported = new Map<string, { winner: string; retryAt: number }>();

  private constructor(
    private readonly services: HostServices,
    private readonly info: RenderInfo,
  ) {
    services.onPeerStatusUpdate((statuses) => (this.statuses = statuses));
  }

  static async connect(): Promise<Party> {
    if (!window.__WEAVE_RENDER_INFO__) {
      await new Promise((resolve) =>
        window.addEventListener('applet-iframe-ready', resolve, { once: true }),
      );
    }
    window.dispatchEvent(new CustomEvent('weave-client-connected'));
    const info = window.__WEAVE_RENDER_INFO__!;
    if (info.type !== 'applet-view') throw new Error('Open Salvo from your party');
    return new Party(window.__WEAVE_API__!, info);
  }

  get client(): AppClient {
    return this.info.appletClient;
  }

  /** The other members who have the game. */
  async members(): Promise<PartyMember[]> {
    const me = encodeHashToBase64(this.client.myPubKey);
    const agents = await this.services.appletParticipants();
    const others = new Map(
      agents.map((agent) => [encodeHashToBase64(agent), agent] as const),
    );
    others.delete(me);
    const members = await Promise.all(
      [...others].map(async ([key, agent]) => {
        await this.readName(key, agent);
        return { agent, name: names.get(key), online: this.statuses && isOnline(this.statuses[key]) };
      }),
    );
    return sortMembers(members);
  }

  private async readName(key: string, agent: AgentPubKey): Promise<void> {
    try {
      const nickname = (await this.info.profilesClient.getAgentProfile(agent))?.entry.nickname;
      if (nickname) names.set(key, nickname);
    } catch {
      /* not synced yet; the next read tries again */
    }
  }

  /** Adds a game that is over to the player's match history. Safe to call repeatedly. */
  reportResult(state: GameState): void {
    const result = this.services.reportMatch && matchResult(state);
    if (!result) return;
    const { matchId } = result;
    const winner = encodeHashToBase64(state.winner!);
    const last = this.reported.get(matchId);
    if (last?.winner === winner && Date.now() < last.retryAt) return;
    this.reported.set(matchId, { winner, retryAt: Infinity });
    // The host knows the game only once its store has loaded.
    this.services.reportMatch!(result).catch((e) => {
      console.warn('Game Hub did not take the result', e);
      this.reported.set(matchId, { winner, retryAt: Date.now() + REPORT_AGAIN_AFTER_MS });
    });
  }

  /** The match that Game Hub arranged in this party, if any. */
  async quickMatch(finished: number): Promise<QuickMatchTask | null> {
    return (await this.services.quickMatch?.(finished)) ?? null;
  }

  /** Reaches a player who is looking at another page of Game Hub. */
  notify(title: string, body: string): void {
    void this.services
      .notifyFrame([
        {
          title,
          body,
          notification_type: 'invite',
          icon_src: undefined,
          urgency: 'high',
          timestamp: Date.now(),
        },
      ])
      .catch(() => {});
  }
}
