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

export class Party {
  private statuses: PeerStatuses | undefined;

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
