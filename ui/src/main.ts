/**
 * Battleship UI.
 *
 * The flow the screens follow is the commit-reveal scheme itself:
 *
 *   lobby -> setup (publish SHA-256 of the fleet) -> play (fire and answer)
 *         -> reveal (publish the fleet and salt) -> verify (replay and audit)
 *
 * Two rules shape the code:
 *
 * 1. The DHT is the record. `GameState` is re-read after every action and
 *    after every signal; nothing is inferred from what we just did.
 * 2. Incoming shots are answered automatically from the local board. A prompt
 *    asking the player "was that a hit?" would be a prompt asking whether to
 *    cheat.
 */

import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/plus-jakarta-sans';
import './kit.css';
import './app.css';

import {
  decodeHashFromBase64,
  encodeHashToBase64,
  type ActionHash,
  type AgentPubKey,
} from '@holochain/client';

import {
  BattleshipClient,
  computeBoardHash,
  randomFleet,
  randomSalt,
} from './holochain-client';
import { LocalGame, sameAgent, type SecretBoard } from './game-state';
import { cellAt, drawBoard } from './board-canvas';
import { followHostTheme, initTheme, toggleTheme, getTheme, useTheme } from './theme';
import { toast, cleanError } from './toast';
import {
  agentBadge,
  askConfirm,
  copyChip,
  friendStar,
  pill,
  relativeTime,
  shortHash,
} from './ui-helpers';
import {
  friendName,
  isFriend,
  listFriends,
  removeFriend,
  setFriend,
} from './friends';
import { PracticeGame } from './practice';
import { isEmbedded, isPracticePage, listenToParent, tellParent } from './practice-page';
import { Party, inGameHub, type PartyMember } from './game-hub';
import { InviteInbox } from './notices';
import { QUICK_MATCH_TURN_LIMIT, QuickMatchPlayer } from './quick-match';
import {
  DEFAULT_TURN_LIMIT,
  LONGEST_TURN_LIMIT,
  TURN_LIMITS,
  clockView,
  endingText,
  formatLimit,
} from './turn-clock';
import { identiconSvg } from './identicon';
import {
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  shipSize,
  validateFleet,
  type BattleshipSignal,
  type GameState,
  type GameVerification,
  type PendingInvite,
  type PlayerVerification,
  type ReadyPlayer,
  type ShipPlacement,
  type ShipType,
} from './types';
import {
  SHIP_LABELS,
  classifyLogMessage,
  computeEnemyFleetTracker,
  computeFleetStatus,
  computeMatchSummary,
  findSunkShipAt,
  formatTurnLabel,
  shipSilhouetteSvg,
  stepGridCoord,
  summarizeShots,
  upsertCombatLog,
  type CombatLogEntry,
  type CombatLogKind,
} from './fleet-status';
import {
  initSound,
  isMuted,
  playHit,
  playMiss,
  playSunk,
  playTurnStart,
  toggleMute,
} from './sound';

initTheme();
initSound();

/** Bound dependencies for the friendStar factory. */
const friendDeps = { isFriend, setFriend, removeFriend, friendName };

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const el = {
  liveDot: $<HTMLSpanElement>('live-dot'),
  rolePills: $<HTMLSpanElement>('role-pills'),
  peer: $<HTMLSpanElement>('peer'),
  peerText: $<HTMLSpanElement>('peer-text'),
  soundToggle: $<HTMLButtonElement>('sound-toggle'),
  themeToggle: $<HTMLButtonElement>('theme-toggle'),
  selfBadge: $<HTMLSpanElement>('self-badge'),
  lobby: $<HTMLElement>('lobby'),
  practice: $<HTMLButtonElement>('practice'),
  notices: $<HTMLElement>('notices'),
  lobbyIntro: $<HTMLParagraphElement>('lobby-intro'),
  partyPanel: $<HTMLElement>('party-panel'),
  partyList: $<HTMLDivElement>('party-list'),
  readyPanel: $<HTMLElement>('ready-panel'),
  readyToggle: $<HTMLButtonElement>('ready-toggle'),
  readyList: $<HTMLDivElement>('ready-list'),
  readyNote: $<HTMLParagraphElement>('ready-note'),
  lobbySplit: $<HTMLDivElement>('lobby-split'),
  lobbyHero: $<HTMLElement>('lobby-hero'),
  guestKey: $<HTMLInputElement>('guest-key'),
  guestPreview: $<HTMLSpanElement>('guest-preview'),
  invite: $<HTMLButtonElement>('invite'),
  inviteHash: $<HTMLInputElement>('invite-hash'),
  join: $<HTMLButtonElement>('join'),
  turnLimit: $<HTMLSelectElement>('turn-limit'),
  myGames: $<HTMLDivElement>('my-games'),
  friendsPanel: $<HTMLElement>('friends-panel'),
  friendsList: $<HTMLDivElement>('friends-list'),
  friendKey: $<HTMLInputElement>('friend-key'),
  friendNameInput: $<HTMLInputElement>('friend-name'),
  friendAdd: $<HTMLButtonElement>('friend-add'),
  historyPanel: $<HTMLElement>('history-panel'),
  historyList: $<HTMLDivElement>('history-list'),
  setup: $<HTMLElement>('setup'),
  setupStatus: $<HTMLSpanElement>('setup-status'),
  setupBoard: $<HTMLCanvasElement>('setup-board'),
  rotate: $<HTMLButtonElement>('rotate'),
  shuffle: $<HTMLButtonElement>('shuffle'),
  commit: $<HTMLButtonElement>('commit'),
  cancelGame: $<HTMLButtonElement>('cancel-game'),
  leaveSetup: $<HTMLButtonElement>('leave-setup'),
  setupPrivacy: $<HTMLParagraphElement>('setup-privacy'),
  setupHint: $<HTMLSpanElement>('setup-hint'),
  play: $<HTMLElement>('play'),
  playTitle: $<HTMLHeadingElement>('play-title'),
  opponentLine: $<HTMLDivElement>('opponent-line'),
  turnClock: $<HTMLSpanElement>('turn-clock'),
  claim: $<HTMLButtonElement>('claim'),
  resign: $<HTMLButtonElement>('resign'),
  leavePlay: $<HTMLButtonElement>('leave-play'),
  targetHint: $<HTMLDivElement>('target-hint'),
  postgameSummary: $<HTMLDivElement>('postgame-summary'),
  verifyBadge: $<HTMLDivElement>('verify-badge'),
  matchStats: $<HTMLDivElement>('match-stats'),
  boards: $<HTMLDivElement>('boards'),
  targetCardTitle: $<HTMLHeadingElement>('target-card-title'),
  targetMeta: $<HTMLDivElement>('target-meta'),
  fleetMeta: $<HTMLDivElement>('fleet-meta'),
  targetFrame: $<HTMLDivElement>('target-frame'),
  targetKbdHint: $<HTMLDivElement>('target-kbd-hint'),
  targetSrStatus: $<HTMLSpanElement>('target-sr-status'),
  enemyFleetTracker: $<HTMLDivElement>('enemy-fleet-tracker'),
  fleetStatus: $<HTMLDivElement>('fleet-status'),
  myBoard: $<HTMLCanvasElement>('my-board'),
  targetBoard: $<HTMLCanvasElement>('target-board'),
  reveal: $<HTMLButtonElement>('reveal'),
  verify: $<HTMLButtonElement>('verify'),
  rematch: $<HTMLButtonElement>('rematch'),
  newGame: $<HTMLButtonElement>('new-game'),
  verification: $<HTMLElement>('verification'),
  activity: $<HTMLElement>('activity'),
  activityToggle: $<HTMLButtonElement>('activity-toggle'),
  logCount: $<HTMLSpanElement>('log-count'),
  log: $<HTMLDivElement>('log'),
};

let logEntries: CombatLogEntry[] = [];

function log(
  message: string,
  kind?: CombatLogKind,
  opts: { turn?: number | null; key?: string } = {},
): void {
  const classified = classifyLogMessage(message, kind);
  logEntries = upsertCombatLog(logEntries, {
    turnLabel: formatTurnLabel(opts.turn),
    message,
    kind: classified.kind,
    coordinate: classified.coordinate,
    key: opts.key,
  });
  renderLog();
}

const LOG_TAG_LABELS: Record<CombatLogKind, string> = {
  hit: 'HIT',
  sunk: 'SUNK',
  miss: 'MISS',
  fire: 'SALVO',
  incoming: 'INCOMING',
  system: 'SYS',
};

/** Highlight grid coordinates like A6 / C7 cleanly inside combat log text. */
function buildLogBody(message: string): HTMLSpanElement {
  const body = document.createElement('span');
  body.className = 'log-body';
  const parts = message.split(/\b([A-J][0-9])\b/g);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      const token = document.createElement('span');
      token.className = 'log-coord';
      token.textContent = part;
      body.appendChild(token);
    } else {
      body.appendChild(document.createTextNode(part));
    }
  }
  return body;
}

function renderLog(): void {
  el.logCount.textContent =
    logEntries.length === 0
      ? '0 events'
      : `${logEntries.length} event${logEntries.length === 1 ? '' : 's'}`;

  if (logEntries.length === 0) {
    el.log.innerHTML = '<div class="empty">No combat events recorded yet.</div>';
    return;
  }
  el.log.replaceChildren(
    ...logEntries.map((e) => {
      const row = document.createElement('div');
      row.className = `log-row kind-${e.kind}`;
      const turn = document.createElement('span');
      turn.className = 'log-turn';
      turn.textContent = e.turnLabel;
      const tag = document.createElement('span');
      tag.className = `log-tag ${e.kind}`;
      tag.textContent = LOG_TAG_LABELS[e.kind];
      row.append(turn, tag, buildLogBody(e.message));
      return row;
    }),
  );
}

/** Short base64 label for a hash, monospace-ready. */
function short(hash: Uint8Array): string {
  return shortHash(hash, 8);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let client: BattleshipClient;
/** Set when the game runs inside Game Hub. */
let party: Party | null = null;
/** Set when Game Hub arranges matches. */
let quickMatch: QuickMatchPlayer | null = null;
let game: LocalGame | null = null;
/** Set while the game on screen is one against the computer. */
let practice: PracticeGame | null = null;
/** This page offers practice and nothing else, and has no conductor. */
const practiceOnly = isPracticePage();
const PRIVACY_TEXT = el.setupPrivacy.textContent;
/** Fleet being arranged during setup, before it is locked in. */
let draftFleet: ShipPlacement[] = randomFleet();
/** The ship currently picked up and following the pointer, if any. */
let carrying: ShipType | null = null;
let carryHorizontal = true;
let hover: { row: number; col: number } | null = null;
/** Keyboard focus & pointer tracking on Target Grid so both input modes stay synced. */
let kbdFocused = false;
let pointerOnTarget = false;
/** Opponent's fleet, known only after they reveal. */
let opponentFleet: ShipPlacement[] = [];
let lastVerification: GameVerification | null = null;
/** Guard against two refreshes racing each other. */
let refreshing = false;
/** Track our last fired coordinate so shotResultReceived logs exact coordinate. */
let lastFiredCoordinate: string | null = null;
/** Track phase transitions so sonar turn-start chime plays only on genuine turn start. */
let lastPhase: LocalGame['phase'] | null = null;
let suppressTurnAudio = true;

/**
 * Where the secret board lives between reloads.
 *
 * Only this browser ever sees it. Losing it means being unable to reveal,
 * which reads to the opponent exactly like refusing to.
 */
function storageKey(gameHash: ActionHash): string {
  return `battleship:board:${encodeHashToBase64(gameHash)}`;
}

/** Throws if it cannot be saved: a board that is not kept must not be sealed. */
function saveBoard(gameHash: ActionHash, board: SecretBoard): void {
  try {
    localStorage.setItem(
      storageKey(gameHash),
      JSON.stringify({ ships: board.ships, salt: Array.from(board.salt) }),
    );
  } catch {
    throw new Error('Could not save your board on this device, so it was not locked in');
  }
}

function loadBoard(gameHash: ActionHash): SecretBoard | null {
  try {
    const raw = localStorage.getItem(storageKey(gameHash));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ships: ShipPlacement[]; salt: number[] };
    return { ships: parsed.ships, salt: new Uint8Array(parsed.salt) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Fleet placement (setup screen)
// ---------------------------------------------------------------------------

/** Does `ship` fit on the grid without touching any ship in `others`? */
function fits(ship: ShipPlacement, others: ShipPlacement[]): boolean {
  const cells = shipCells(ship);
  if (!cells) return false;
  const taken = new Set<string>();
  for (const o of others) {
    for (const c of shipCells(o) ?? []) taken.add(`${c.row},${c.col}`);
  }
  return cells.every((c) => !taken.has(`${c.row},${c.col}`));
}

/** The ship being carried, positioned at the current hover cell. */
function carriedGhost(): ShipPlacement | null {
  if (!carrying || !hover) return null;
  return {
    shipType: carrying,
    row: hover.row,
    col: hover.col,
    horizontal: carryHorizontal,
  };
}

function pickUpAt(row: number, col: number): void {
  const idx = draftFleet.findIndex((ship) =>
    (shipCells(ship) ?? []).some((c) => c.row === row && c.col === col),
  );
  if (idx === -1) return;
  const [ship] = draftFleet.splice(idx, 1);
  carrying = ship.shipType;
  carryHorizontal = ship.horizontal;
}

function dropAt(row: number, col: number): void {
  if (!carrying) return;
  const ship: ShipPlacement = {
    shipType: carrying,
    row,
    col,
    horizontal: carryHorizontal,
  };
  if (!fits(ship, draftFleet)) return; // illegal drop: keep carrying
  draftFleet = [...draftFleet, ship];
  carrying = null;
}

function rotateCarried(): void {
  if (!carrying) return;
  // Keep the bow on-grid when flipping near an edge.
  const len = shipSize(carrying);
  if (hover) {
    if (!carryHorizontal && hover.col + len > GRID_SIZE) {
      hover = { row: hover.row, col: GRID_SIZE - len };
    }
    if (carryHorizontal && hover.row + len > GRID_SIZE) {
      hover = { row: GRID_SIZE - len, col: hover.col };
    }
  }
  carryHorizontal = !carryHorizontal;
  render();
}

/** Reset the draft to a fresh random legal fleet. */
function shuffleDraft(): void {
  draftFleet = randomFleet();
  carrying = null;
  render();
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

function opponentName(opponent: AgentPubKey): string {
  return practice ? 'Computer' : friendName(opponent) ?? 'Opponent';
}

function finishedPhase(): boolean {
  return game?.phase === 'reveal' || game?.phase === 'complete';
}

const reducedMotion =
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches;

let pulseStart = 0;
let pulseRaf = 0;

/** Current 0..1 pulse phase (~1.4s period), or undefined under reduced motion. */
function pulsePhase(): number | undefined {
  if (reducedMotion) return undefined;
  if (!pulseStart) pulseStart = performance.now();
  return ((performance.now() - pulseStart) / 1400) % 1;
}

/** Keep a light rAF loop going only while a shot is awaiting its answer. */
function runPulse(active: boolean): void {
  if (reducedMotion) return;
  if (active && !pulseRaf) {
    const tick = () => {
      pulseRaf = 0;
      if (game && !refreshing) render();
    };
    pulseRaf = requestAnimationFrame(() => setTimeout(tick, 66));
  } else if (!active && pulseRaf) {
    cancelAnimationFrame(pulseRaf);
    pulseRaf = 0;
  }
}

const CONDITION_LABEL = {
  intact: 'Intact',
  damaged: 'Damaged',
  sunk: 'Sunk',
} as const;

/** Render the visual Ship Status Roster below Your Fleet. */
function renderFleetRoster(ships: ShipPlacement[], shots: Map<string, boolean | null>): void {
  const summary = computeFleetStatus(ships, shots);

  // Header inline readout ("4 of 5 afloat")
  el.fleetMeta.textContent = ships.length === 0 ? 'Board is not on this device' :
    summary.afloatCount === 0
      ? 'All vessels sunk'
      : `${summary.afloatCount} of ${summary.totalCount} afloat`;

  const rows = summary.ships.map((item) => {
    const row = document.createElement('div');
    row.className = `roster-row ${item.condition}`;
    row.dataset.ship = item.shipType;
    row.dataset.condition = item.condition;

    const art = document.createElement('span');
    art.className = 'roster-ship-art';
    art.innerHTML = shipSilhouetteSvg(item.shipType, item.size);

    const name = document.createElement('span');
    name.className = 'roster-name';
    name.textContent = item.label;

    const pips = document.createElement('span');
    pips.className = 'roster-pips';
    pips.setAttribute(
      'aria-label',
      `${item.label}: ${item.size - item.hits} of ${item.size} hull segments intact`,
    );
    for (const isSegmentHit of item.segments) {
      const pip = document.createElement('span');
      pip.className = isSegmentHit ? 'roster-pip hit' : 'roster-pip';
      pips.appendChild(pip);
    }

    const state = document.createElement('span');
    state.className = 'roster-state';
    state.textContent = CONDITION_LABEL[item.condition];

    row.append(art, name, pips, state);
    return row;
  });

  el.fleetStatus.replaceChildren(...rows);
}

/**
 * Did the audit catch this player out? A player who has not revealed yet is
 * unfinished business, not a mismatch.
 */
function isMismatch(pv: PlayerVerification | null | undefined): boolean {
  return !!pv?.brokeRules;
}

/** Confirmed sunk enemy vessels (known once the opponent reveals). */
function confirmedSunkEnemyShips(): ShipPlacement[] {
  if (!game) return [];
  if (opponentFleet.length > 0) {
    const fired = game.firedAt;
    return opponentFleet.filter((ship) => {
      const cells = shipCells(ship) ?? [];
      return (
        cells.length > 0 &&
        cells.every((c) => fired.get(formatCoordinate(c.row, c.col)) === true)
      );
    });
  }
  return [];
}

/** Render the compact single-row Enemy Fleet indicator inside the Target Grid card. */
function renderEnemyFleetTracker(): void {
  const items = computeEnemyFleetTracker(game?.myShots ?? []);
  const remaining = items.filter((s) => !s.sunk).length;

  const label = document.createElement('span');
  label.className = 'enemy-tracker-label';
  label.textContent = `Enemy Fleet · ${remaining} of ${items.length} afloat`;

  const list = document.createElement('div');
  list.className = 'enemy-tracker-ships';

  for (const item of items) {
    const chip = document.createElement('span');
    chip.className = `enemy-ship-item${item.sunk ? ' sunk' : item.hits > 0 ? ' damaged' : ''}`;
    chip.dataset.ship = item.shipType;
    chip.dataset.sunk = String(item.sunk);
    chip.title = `${item.label} (${item.size}) — ${item.sunk ? 'Sunk' : 'Afloat'}`;
    chip.setAttribute(
      'aria-label',
      `Enemy ${item.label}: ${item.sunk ? 'sunk' : `${item.hits} of ${item.size} hit`}`,
    );

    const art = document.createElement('span');
    art.innerHTML = shipSilhouetteSvg(item.shipType, item.size, { compact: true });

    const pips = document.createElement('span');
    pips.className = 'enemy-ship-pips';
    for (let i = 0; i < item.size; i++) {
      const p = document.createElement('span');
      p.className = i < item.hits ? 'enemy-ship-pip hit' : 'enemy-ship-pip';
      pips.appendChild(p);
    }

    const name = document.createElement('span');
    name.className = 'enemy-ship-name';
    name.textContent = item.label;

    chip.append(art, pips, name);
    list.appendChild(chip);
  }

  el.enemyFleetTracker.replaceChildren(label, list);
}

/** Render the prominent centered Turn Status Bar above both boards. */
function renderTurnBanner(): void {
  if (!game) {
    el.targetHint.className = 'turn-banner';
    el.targetHint.replaceChildren();
    return;
  }

  let variant = '';
  let title = '';
  let subtitle = '';

  const pendingCoord = game.myShots.find((s) => s.hit === null)?.coordinate;

  if (game.phase === 'myTurn') {
    variant = 'you';
    title = 'Your turn to fire';
    subtitle = 'Select an untargeted coordinate on the Target Grid';
  } else if (game.phase === 'theirTurn') {
    variant = 'wait';
    if (pendingCoord) {
      title = `Awaiting confirmation at ${pendingCoord}…`;
      subtitle = 'Waiting for opponent to report impact';
    } else {
      title = 'Waiting for opponent…';
      subtitle = 'Incoming salvo pending';
    }
  } else if (finishedPhase()) {
    variant = game.iWon ? 'win' : 'loss';
    const turns = game.state?.nextTurn ?? 0;
    title = endingText(game.state?.endedBy ?? 'fleetSunk', game.iWon);
    if (game.state?.endedBy === 'fleetSunk') {
      title += ` — ${turns} turn${turns === 1 ? '' : 's'} played`;
    }
    if (game.phase === 'complete') {
      subtitle = practice
        ? 'Practice game — it does not count towards your record'
        : lastVerification?.verified
        ? 'Both fleets revealed and cryptographically verified'
        : 'Both fleets revealed';
    } else if (!game.iRevealed && game.board) {
      subtitle = 'Reveal your board to complete the audit';
    } else {
      subtitle = opponentFleet.length
        ? 'Opponent fleet revealed'
        : 'Awaiting opponent board reveal';
    }
  }

  el.targetHint.className = variant ? `turn-banner ${variant}` : 'turn-banner';
  if (!title) {
    el.targetHint.replaceChildren();
    return;
  }

  const main = document.createElement('div');
  main.className = 'turn-banner-main';

  const indicator = document.createElement('span');
  indicator.className = 'turn-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  const core = document.createElement('span');
  core.className = 'turn-indicator-core';
  indicator.appendChild(core);

  const titleEl = document.createElement('span');
  titleEl.className = 'turn-banner-title';
  titleEl.textContent = title;

  main.append(indicator, titleEl);

  if (subtitle) {
    const sep = document.createElement('span');
    sep.className = 'turn-banner-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';

    const subEl = document.createElement('span');
    subEl.className = 'turn-banner-sub';
    subEl.textContent = subtitle;
    main.append(sep, subEl);
  }

  el.targetHint.replaceChildren(main);
}

const SHIELD_VERIFIED_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>';
const SHIELD_WARN_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
const SHIELD_PENDING_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><circle cx="12" cy="11.5" r="2.5"/></svg>';

/**
 * Render the post-game Reveal & Rematch panel: Anti-Cheat Verification Badge,
 * Match Stats Strip (accuracy & remaining ships for both players), and
 * Rematch / Back to Lobby actions.
 */
function renderPostGameSummary(myShips: ShipPlacement[]): void {
  const finished = finishedPhase();
  el.postgameSummary.classList.toggle('hidden', !finished);
  if (!finished || !game) return;

  el.verifyBadge.classList.toggle('hidden', !!practice);
  const v = lastVerification;
  const oppV = v ? (game.amHost ? v.guest : v.host) : null;
  const myV = v ? (game.amHost ? v.host : v.guest) : null;

  const anyMismatch = isMismatch(oppV) || isMismatch(myV);
  const oppVerified = !!(
    oppV &&
    oppV.commitmentMatches === true &&
    oppV.answersMatchBoard !== false &&
    oppV.discrepancies.length === 0
  );
  const bothVerified = !!v?.verified;

  let badgeState: 'verified' | 'warning' | 'pending';
  let badgeIcon: string;
  let badgeTitle: string;
  let badgeSub: string;
  let badgeTooltip: string;

  if (anyMismatch) {
    const firstIssue =
      (isMismatch(oppV) ? oppV : myV)?.discrepancies[0] ??
      "Revealed fleet failed SHA-256 commitment or shot-answer verification in reveal.rs.";
    badgeState = 'warning';
    badgeIcon = SHIELD_WARN_SVG;
    badgeTitle = 'Verification Warning — Mismatch Found';
    badgeSub = firstIssue;
    badgeTooltip =
      'Cryptographic audit failed: revealed fleet or shot answers do not match the committed SHA-256 board hash.';
  } else if (bothVerified || oppVerified) {
    badgeState = 'verified';
    badgeIcon = SHIELD_VERIFIED_SVG;
    badgeTitle = 'Board Cryptographically Verified';
    badgeSub = bothVerified
      ? 'Both revealed fleets match their original SHA-256 commitments and every shot answer checks out (reveal.rs).'
      : "Opponent's revealed fleet matches their original SHA-256 board commitment (reveal.rs).";
    badgeTooltip =
      'Verified against the pre-game SHA-256 board commitment stored on the Holochain DHT (reveal.rs).';
  } else {
    badgeState = 'pending';
    badgeIcon = SHIELD_PENDING_SVG;
    badgeTitle = 'Awaiting Cryptographic Reveal';
    badgeSub =
      'Opponent has not published their fleet & salt yet. Verification runs automatically once revealed.';
    badgeTooltip = 'Waiting for reveal entry to verify against original SHA-256 commitment.';
  }

  el.verifyBadge.className = `verify-badge ${badgeState}${practice ? ' hidden' : ''}`;
  el.verifyBadge.title = badgeTooltip;
  el.verifyBadge.dataset.status = badgeState;

  const iconWrap = document.createElement('span');
  iconWrap.className = 'verify-badge-icon';
  iconWrap.innerHTML = badgeIcon;

  const copy = document.createElement('div');
  copy.className = 'verify-badge-copy';

  const titleNode = document.createElement('div');
  titleNode.className = 'verify-badge-title';
  titleNode.textContent = badgeTitle;

  const subNode = document.createElement('div');
  subNode.className = 'verify-badge-sub';
  subNode.textContent = badgeSub;

  copy.append(titleNode, subNode);
  el.verifyBadge.replaceChildren(iconWrap, copy);

  // Match Stats Strip
  const summary = computeMatchSummary({
    myShots: game.firedAt,
    theirShots: game.incoming,
    myShips,
    opponentShips: opponentFleet,
    opponentAfloat: computeEnemyFleetTracker(game.myShots).filter((i) => !i.sunk).length,
    nextTurn: game.state?.nextTurn ?? 0,
  });

  const oppName = game.opponent ? opponentName(game.opponent) : 'Opponent';

  const buildStatBlock = (
    who: string,
    stat: typeof summary.me,
  ): HTMLDivElement => {
    const block = document.createElement('div');
    block.className = 'stat-block';

    const label = document.createElement('span');
    label.className = 'stat-who';
    label.textContent = who;

    const figures = document.createElement('span');
    figures.className = 'stat-figures';

    const acc = document.createElement('span');
    acc.className = 'stat-accuracy';
    acc.textContent = `${stat.accuracyPct}% accuracy`;

    const sep1 = document.createElement('span');
    sep1.className = 'stat-sep';
    sep1.setAttribute('aria-hidden', 'true');
    sep1.textContent = '·';

    const ratio = document.createElement('span');
    ratio.textContent = `${stat.hits} hit${stat.hits === 1 ? '' : 's'} / ${stat.shots} shot${stat.shots === 1 ? '' : 's'}`;

    const sep2 = document.createElement('span');
    sep2.className = 'stat-sep';
    sep2.setAttribute('aria-hidden', 'true');
    sep2.textContent = '·';

    const ships = document.createElement('span');
    ships.className = 'stat-ships';
    ships.textContent =
      stat.shipsRemaining === null
        ? 'Fleet unrevealed'
        : `${stat.shipsRemaining} of 5 ships left`;

    figures.append(acc, sep1, ratio, sep2, ships);
    block.append(label, figures);
    return block;
  };

  el.matchStats.replaceChildren(
    buildStatBlock('You', summary.me),
    buildStatBlock(oppName, summary.opponent),
  );
}

/** Update Target Grid accessible readout and keyboard focus state. */
function syncTargetA11y(interactive: boolean): void {
  el.targetFrame.classList.toggle('kbd-focus', kbdFocused && interactive);
  el.targetKbdHint.textContent = interactive
    ? 'Arrow keys to aim · Enter or Space to fire'
    : '';

  if (!game) {
    el.targetBoard.setAttribute('aria-label', 'Target grid');
    return;
  }
  if (interactive && hover) {
    const coord = formatCoordinate(hover.row, hover.col);
    const val = game.firedAt.get(coord);
    const cellState =
      val === undefined
        ? 'untargeted'
        : val === true
          ? 'hit'
          : val === false
            ? 'miss'
            : 'awaiting answer';
    el.targetBoard.setAttribute(
      'aria-label',
      `Target grid, ${coord}, ${cellState}`,
    );
    if (kbdFocused) {
      el.targetSrStatus.textContent = `${coord}, ${cellState}`;
    }
  } else if (interactive) {
    el.targetBoard.setAttribute(
      'aria-label',
      'Target grid, your turn, use arrow keys to aim',
    );
  } else if (finishedPhase()) {
    el.targetBoard.setAttribute('aria-label', "Opponent's revealed fleet");
  } else {
    el.targetBoard.setAttribute('aria-label', 'Target grid, waiting for your turn');
  }
}

/** Render Target Grid header inline readout (hover coordinate + hit/miss counts). */
function renderTargetMeta(
  shots: Map<string, boolean | null>,
  interactive: boolean,
): void {
  const stats = summarizeShots(shots);
  const parts: (HTMLElement | string)[] = [];

  if (interactive && hover) {
    const coord = document.createElement('span');
    coord.className = 'coord-readout';
    coord.textContent = formatCoordinate(hover.row, hover.col);
    parts.push(coord, ' · ');
  }

  parts.push(`${stats.hits} hit${stats.hits === 1 ? '' : 's'} · ${stats.misses} miss${stats.misses === 1 ? '' : 'es'}`);
  el.targetMeta.replaceChildren(...parts);
}

const ACTIVITY_KEY = 'battleship:activityOpen';

function activityUserPref(): boolean | null {
  try {
    const v = localStorage.getItem(ACTIVITY_KEY);
    return v === '1' ? true : v === '0' ? false : null;
  } catch {
    return null;
  }
}

/** Open by default in the lobby; user's explicit choice wins. */
function syncActivityCollapse(): void {
  const pref = activityUserPref();
  const open = pref ?? !game;
  el.activity.classList.toggle('collapsed', !open);
  el.activityToggle.setAttribute('aria-expanded', String(open));
}

const CELL_TARGET = 42;  // Primary interactive surface
const CELL_FLEET = 28;   // Secondary compact surface balanced with visual roster
const CELL_ENDGAME = 36; // Equal-weight side-by-side post-game reveal boards
const CELL_SETUP = 38;

function render(): void {
  const inLobby = !game;
  const inSetup = !!game && game.phase === 'setup';
  const inPlay = !!game && game.phase !== 'setup';

  el.lobby.classList.toggle('hidden', !inLobby);
  el.lobbySplit.classList.toggle('hidden', !inLobby);
  el.partyPanel.classList.toggle('hidden', !inLobby || !party);
  el.readyPanel.classList.toggle('hidden', !inLobby);
  el.setup.classList.toggle('hidden', !inSetup);
  el.play.classList.toggle('hidden', !inPlay);

  document.body.dataset.state = game ? game.phase : 'lobby';

  renderHeaderContext();
  renderNotices();

  if (!game) {
    el.postgameSummary.classList.add('hidden');
    el.boards.classList.remove('endgame');
    drawBoard(el.myBoard, { ships: draftFleet, shots: new Map(), cell: CELL_FLEET });
    drawBoard(el.targetBoard, { ships: [], shots: new Map(), cell: CELL_TARGET });
    el.verification.classList.add('hidden');
    syncActivityCollapse();
    return;
  }

  const state = game.state;
  const { text: sText, tone: sTone } = statusPill();
  if (inSetup) {
    if (practice) {
      el.setupStatus.replaceChildren(pill(sText, sTone));
    } else {
      const chip = copyChip(encodeHashToBase64(game.gameHash), `game ${short(game.gameHash)}`);
      chip.classList.add('tiny');
      el.setupStatus.replaceChildren(
        pill(sText, sTone),
        pill(formatLimit(state?.turnLimitSecs ?? null)),
        chip,
      );
    }
  } else {
    el.setupStatus.replaceChildren();
  }

  el.setupPrivacy.textContent = practice
    ? 'The computer cannot see where you place your ships.'
    : PRIVACY_TEXT;
  el.cancelGame.classList.toggle('hidden', !!practice);
  renderOpponentLine();
  const finished = finishedPhase();
  el.playTitle.textContent = finished
    ? practice ? 'Practice over' : 'Reveal & Verification'
    : 'Combat Sector';

  if (inSetup) {
    const locked = game.iCommitted || committing;
    const ships = game.iCommitted ? game.board?.ships ?? [] : draftFleet;
    const ghost = locked ? null : carriedGhost();
    el.setupBoard.classList.toggle('interactive', !locked);
    drawBoard(el.setupBoard, {
      ships,
      shots: new Map(),
      hover: locked ? null : hover,
      preview: ghost,
      previewLegal: ghost ? fits(ghost, draftFleet) : undefined,
      cell: CELL_SETUP,
    });
    const problem = validateFleet(draftFleet);
    el.rotate.disabled = locked || !carrying;
    el.shuffle.disabled = locked;
    el.commit.disabled = locked || !!carrying || problem !== null;
    el.setupHint.textContent = committing
      ? 'Locking in your board…'
      : locked
      ? game.board
        ? 'Commitment published — awaiting opponent layout'
        : 'Your sealed board is not on this device, so you cannot play it. Cancel the game to start again.'
      : carrying
        ? `Placing ${SHIP_LABELS[carrying]} — click to drop, press R to rotate`
        : problem ??
          (practice
            ? 'Arrange your ships, then lock in your board'
            : 'Arrange vessels, then lock in your board commitment');
  }

  const targetInteractive = game.phase === 'myTurn';
  const pending =
    [...game.incoming.values()].some((v) => v === null) ||
    [...game.firedAt.values()].some((v) => v === null);
  const p = pending ? pulsePhase() : undefined;

  const myShips = game.board?.ships ?? [];

  // Equal-weight side-by-side layout during Reveal / Complete
  el.boards.classList.toggle('endgame', finished);
  el.targetCardTitle.textContent = finished
    ? opponentFleet.length > 0
      ? "Opponent's Fleet — Revealed"
      : "Opponent's Fleet"
    : 'Target Grid';

  // Your Fleet — compact in combat, equal-weight in post-game reveal
  drawBoard(el.myBoard, {
    ships: myShips,
    shots: game.incoming,
    cell: finished ? CELL_ENDGAME : CELL_FLEET,
    pulse: p,
  });
  renderFleetRoster(myShips, game.incoming);

  const sunkEnemy = confirmedSunkEnemyShips();

  // Target Grid — primary interactive surface (or Opponent's full revealed board in endgame)
  el.targetBoard.classList.toggle('interactive', targetInteractive);
  el.targetFrame.classList.toggle('your-turn', targetInteractive);
  el.targetFrame.classList.toggle('waiting', game.phase === 'theirTurn');
  drawBoard(el.targetBoard, {
    ships: opponentFleet,
    sunkShips: sunkEnemy,
    ghostShips: !finished,
    shots: game.firedAt,
    hover: targetInteractive ? hover : null,
    interactive: targetInteractive,
    cell: finished ? CELL_ENDGAME : CELL_TARGET,
    pulse: p,
  });

  renderEnemyFleetTracker();
  renderTargetMeta(game.firedAt, targetInteractive);
  renderTurnBanner();
  renderPostGameSummary(myShips);
  syncTargetA11y(targetInteractive);
  runPulse(pending);

  const canReveal =
    !!state &&
    (state.status === 'reveal' || state.status === 'complete') &&
    !game.iRevealed &&
    !!game.board;
  el.reveal.classList.toggle('hidden', !canReveal);
  el.verify.classList.toggle('hidden', !finished || !!practice);
  el.resign.classList.toggle('hidden', state?.status !== 'inProgress');
  el.leavePlay.classList.toggle('hidden', finished);
  renderClock();
  // After an arranged match, Game Hub offers the rematch.
  const arranged = !!quickMatch?.task && !practice;
  el.rematch.classList.toggle('hidden', !finished || !game.opponent || arranged);
  const asked = rematchInvite();
  el.rematch.disabled = !!asked && joining.has(encodeHashToBase64(asked.gameHash));
  el.rematch.textContent = el.rematch.disabled
    ? 'Joining…'
    : asked
      ? 'Accept rematch'
      : practice
        ? 'Play again'
        : 'Rematch';
  el.newGame.classList.toggle('hidden', !finished);
  if (practiceOnly) {
    for (const button of [el.leaveSetup, el.leavePlay, el.newGame]) {
      button.textContent = 'Leave practice';
      if (!isEmbedded()) button.classList.add('hidden');
    }
  }

  renderVerification();
  syncActivityCollapse();
}

type Tone = 'ok' | 'warn' | 'danger' | 'accent' | 'cyan' | undefined;

function statusPill(): { text: string; tone: Tone } {
  if (!game?.state) return { text: 'loading', tone: 'warn' };
  switch (game.phase) {
    case 'setup':
      return game.iCommitted
        ? { text: 'waiting for opponent', tone: 'warn' }
        : { text: 'positioning fleet', tone: 'accent' };
    case 'myTurn':
      return { text: 'your turn', tone: 'ok' };
    case 'theirTurn':
      return { text: "opponent's turn", tone: 'warn' };
    case 'reveal':
      return game.iWon
        ? { text: 'you win — reveal to finish', tone: 'ok' }
        : { text: 'opponent won — reveal to finish', tone: 'danger' };
    case 'complete':
      return game.iWon
        ? { text: 'you win', tone: 'ok' }
        : { text: 'opponent won', tone: 'danger' };
    default:
      return { text: '', tone: undefined };
  }
}

/** Header left-zone: clean inline text role context. */
function renderHeaderContext(): void {
  if (!game) {
    el.rolePills.textContent = 'Lobby';
  } else if (practice) {
    el.rolePills.textContent = 'Practice';
  } else if (game.state) {
    el.rolePills.textContent = game.amHost ? 'Host' : 'Guest';
  } else {
    el.rolePills.textContent = 'Loading';
  }
}

let opponentLineKey = '';

/** The "vs Opponent" line beside the play sector title. */
function renderOpponentLine(): void {
  // `render` runs many times a second while a shot is pending. Replacing the
  // buttons that often would swallow clicks on them, so only do it on change.
  const shown = game?.state ? game.opponent : null;
  const key = shown ? `${encodeHashToBase64(shown)}|${opponentName(shown)}` : '';
  if (key === opponentLineKey) return;
  opponentLineKey = key;
  if (!game || !game.state) {
    el.opponentLine.replaceChildren();
    return;
  }
  const opp = game.opponent;
  const parts: (HTMLElement | string)[] = ['vs'];
  if (opp && practice) {
    // An element of its own, so that the line keeps its gap.
    parts.push(Object.assign(document.createElement('span'), { textContent: opponentName(opp) }));
  } else if (opp) {
    parts.push(agentBadge(opp, { size: 18, name: friendName(opp) ?? 'Opponent' }));
    parts.push(friendStar(opp, friendDeps, () => render()));
  }
  el.opponentLine.replaceChildren(...parts);
}

function flagRow(label: string, value: boolean | null): HTMLLIElement {
  const li = document.createElement('li');
  const v = document.createElement('span');
  if (value === null) {
    v.className = 'muted';
    v.textContent = 'not yet revealed';
  } else {
    v.className = value ? 'ok' : 'error';
    v.textContent = value ? 'verified' : 'mismatch';
  }
  li.append(`${label}: `, v);
  return li;
}

function renderVerification(): void {
  const v = lastVerification;
  el.verification.classList.toggle('hidden', !v);
  if (!v || !game) return;

  const hasMismatch = isMismatch(v.host) || isMismatch(v.guest);

  const headline = document.createElement('div');
  headline.className = v.verified ? 'ok' : hasMismatch ? 'error' : 'muted';
  headline.style.fontWeight = '600';
  headline.textContent = v.verified
    ? 'Verified — both boards open to their SHA-256 commitments and every answer checks out.'
    : hasMismatch
      ? 'Verification warning — commitment or answer mismatch detected below.'
      : v.host.revealed || v.guest.revealed
        ? 'So far so good — the revealed board checks out. Waiting for the other player to reveal.'
        : 'Waiting for both players to reveal their boards.';

  const makeCard = (label: string, pv: GameVerification['host']): HTMLElement => {
    const card = document.createElement('div');
    card.className = 'verify-card';
    const h = document.createElement('h4');
    h.append(`${label} `);
    const isSelf = sameAgent(pv.agent, client.myPubKey);
    h.appendChild(
      agentBadge(pv.agent, {
        self: isSelf,
        size: 16,
        name: friendName(pv.agent),
      }),
    );
    if (!isSelf) h.appendChild(friendStar(pv.agent, friendDeps, () => render()));
    const ul = document.createElement('ul');
    ul.append(
      flagRow('Commitment opens', pv.commitmentMatches),
      flagRow('Answers match revealed board', pv.answersMatchBoard),
    );
    for (const d of pv.revealed || pv.brokeRules ? pv.discrepancies : []) {
      const li = document.createElement('li');
      li.className = 'bad';
      li.textContent = d;
      ul.appendChild(li);
    }
    card.append(h, ul);
    return card;
  };

  const grid = document.createElement('div');
  grid.className = 'verify-grid';
  grid.append(makeCard('Host', v.host), makeCard('Guest', v.guest));

  el.verification.replaceChildren(headline, grid);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Open our board without being asked once the game is over: the winner forfeits
 * if they never do. Not after a timeout, though. If the opponent's move was
 * played in time but is still on its way, the claim is void and play resumes,
 * and by then our board would be public. The player can still do it by hand.
 */
function shouldAutoReveal(state: GameState, iRevealed: boolean): boolean {
  return state.status === 'reveal' && !iRevealed && state.endedBy !== 'turnTimeout';
}

/** Like `sameAgent`, except that nobody winning twice is the same result. */
function sameResult(a: AgentPubKey | null, b: AgentPubKey | null): boolean {
  return (!a && !b) || sameAgent(a, b);
}

/**
 * Back to the lobby. The game carries on, and can be reopened from history,
 * except that a practice game is over.
 */
function leaveGame(): void {
  if (practiceOnly) {
    tellParent({ event: 'exit' });
    return;
  }
  stopPractice();
  game = null;
  hover = null;
  carrying = null;
  kbdFocused = false;
  pointerOnTarget = false;
  lastPhase = null;
  suppressTurnAudio = true;
  lastFiredCoordinate = null;
  opponentFleet = [];
  lastVerification = null;
  el.inviteHash.value = '';
  el.verification.classList.add('hidden');
  renderFriends();
  void renderHistory();
  void pollReady();
  render();
}

function stopPractice(): void {
  practice?.stop();
  practice = null;
}

/** A board is on its way to being sealed, so it must not be rearranged. */
let committing = false;
let claiming = false;
let lastClaimAt = 0;

/** Ask the zome for the win. It refuses if the opponent has moved after all. */
async function claimTimeout(): Promise<void> {
  if (!game || claiming) return;
  claiming = true;
  lastClaimAt = Date.now();
  try {
    await client.claimTimeout(game.gameHash);
  } catch (e) {
    log(`Could not claim on time: ${cleanError(e)}`, 'system');
  } finally {
    claiming = false;
  }
  await refresh();
}

/** Runs every second; everything else waits for a refresh. */
function renderClock(): void {
  const state = game?.state;
  const view =
    game && state ? clockView(state, game.isMyTurn, game.iWon, Date.now()) : null;
  el.turnClock.classList.toggle('hidden', !view);
  el.turnClock.classList.toggle('urgent', !!view?.urgent);
  el.turnClock.textContent = view?.text ?? '';
  el.claim.classList.toggle('hidden', !view?.claimReveal);
  // Both players agreed to the limit, so claim without asking. Retry slowly if
  // refused: the opponent's move may be about to arrive.
  if (view?.claimTurn && Date.now() - lastClaimAt > 10_000) void claimTimeout();
}

/**
 * Re-read the game from the DHT, answer anything owed to the opponent, and
 * redraw. Every action funnels through here rather than patching state
 * locally, so the screen always reflects what the network actually holds.
 */
async function refresh(): Promise<void> {
  if (!game || refreshing) return;
  // The player may leave, or open another game, while we wait on the network.
  const g = game;
  refreshing = true;
  try {
    const before = g.state;
    g.state = await g.rules.getGameState(g.gameHash);
    if (game !== g) return;
    if (g.state.status === 'cancelled') {
      toast('Game cancelled', 'info');
      leaveGame();
      return;
    }

    // Answer any shot fired at us, honestly, from the local board.
    const pending = g.unansweredIncoming();
    if (pending && g.board && g.state.status === 'inProgress') {
      await g.rules.answerShotWithBoard(pending.shotHash, g.board.ships);
      g.state = await g.rules.getGameState(g.gameHash);
      const answered = g.theirShots.find(
        (s) => s.coordinate === pending.coordinate,
      );
      const turnNum = (answered?.turn ?? pending.turn) + 1;
      const key = `shot:opp:${pending.coordinate}`;
      if (answered?.hit === true) {
        const sunkMine = findSunkShipAt(
          g.board.ships,
          g.incoming,
          pending.coordinate,
        );
        if (sunkMine) {
          playSunk();
          log(
            `Opponent fired at ${pending.coordinate} — HIT! Your ${SHIP_LABELS[sunkMine.shipType]} sunk`,
            'sunk',
            { turn: turnNum, key },
          );
        } else {
          playHit();
          log(`Opponent fired at ${pending.coordinate} — HIT!`, 'hit', {
            turn: turnNum,
            key,
          });
        }
      } else if (answered?.hit === false) {
        playMiss();
        log(`Opponent fired at ${pending.coordinate} — MISS`, 'miss', {
          turn: turnNum,
          key,
        });
      } else {
        log(`Answered incoming shot at ${pending.coordinate}`, 'incoming', {
          turn: turnNum,
          key,
        });
      }
    }

    if (game !== g) return;

    // Reveal first: if the opponent has claimed that we never did, this wins the
    // game back, and there is no defeat to announce.
    if (g.board && shouldAutoReveal(g.state, g.iRevealed)) {
      try {
        await g.rules.revealBoard(g.gameHash, g.board.ships, g.board.salt);
        log('Your board was revealed for the audit', 'system');
        g.state = await g.rules.getGameState(g.gameHash);
      } catch (e) {
        log(`Could not reveal your board yet: ${cleanError(e)}`, 'system');
      }
      if (game !== g) return;
    }
    // A late record can still change the result, so announce that as well.
    const { endedBy, winner } = g.state;
    if (endedBy && before && (before.endedBy !== endedBy || !sameResult(before.winner, winner))) {
      const text = endingText(endedBy, g.iWon);
      log(text, 'system');
      toast(text, g.iWon ? 'success' : 'info');
      if (practiceOnly && !before.endedBy) tellParent({ event: 'finished', won: g.iWon });
    } else if (!endedBy && before?.endedBy) {
      const text = 'The game goes on — a move made in time arrived late';
      log(text, 'system');
      toast(text, 'info');
    }

    if (!practice) party?.reportResult(g.state);

    // Once boards are open, fetch the opponent's fleet so it can be drawn,
    // and run the audit. Before the reveal there is nothing to fetch.
    if (g.state.status === 'reveal' || g.state.status === 'complete') {
      const opponent = g.opponent;
      if (opponent && opponentFleet.length === 0) {
        const reveals = await g.rules.getReveals(g.gameHash);
        if (game !== g) return;
        const theirs = reveals.find((r) => sameAgent(r.agent, opponent));
        if (theirs) {
          opponentFleet = theirs.ships;
          if (practice) {
            log("The computer's fleet is on the chart", 'system');
          } else if (theirs.commitmentMatches) {
            log("Opponent's revealed board matches their SHA-256 commitment", 'system');
          } else {
            log("Opponent's revealed board does NOT match their commitment", 'sunk');
            toast("Opponent's board does not match their commitment", 'error');
          }
        }
      }
      if (!practice) {
        const verification = await client.verifyGame(g.gameHash);
        if (game !== g) return;
        lastVerification = verification;
      }
    }
  } catch (e) {
    // Eventual consistency: a read can briefly 404 before gossip catches up.
    if (game === g) log(`Re-read pending: ${cleanError(e)}`, 'system');
  } finally {
    const nextPhase = game?.phase ?? null;
    if (
      !suppressTurnAudio &&
      nextPhase === 'myTurn' &&
      lastPhase !== 'myTurn' &&
      lastPhase !== null
    ) {
      playTurnStart();
    }
    lastPhase = nextPhase;
    suppressTurnAudio = false;
    refreshing = false;
    render();
    if (game && game !== g) void refresh();
  }
}

async function enterGame(gameHash: ActionHash): Promise<void> {
  stopPractice();
  const opened = new LocalGame(gameHash, client.myPubKey, client);
  opened.board = loadBoard(gameHash);
  await showGame(opened);
}

async function startPractice(): Promise<void> {
  stopPractice();
  practice = new PracticeGame(onSignal);
  logEntries = [];
  log('Practice game against the computer', 'system');
  await showGame(new LocalGame(practice.gameHash, practice.me, practice));
}

async function showGame(opened: LocalGame): Promise<void> {
  game = opened;
  // Never offer the last game's layout again: that opponent has seen it.
  draftFleet = game.board?.ships ?? randomFleet();
  carrying = null;
  lastPhase = null;
  suppressTurnAudio = true;
  lastFiredCoordinate = null;
  opponentFleet = [];
  lastVerification = null;
  if (!practice) el.inviteHash.value = encodeHashToBase64(game.gameHash);
  await refresh();
}

const TURN_LIMIT_KEY = 'battleship:turnLimit';

function chosenTurnLimit(): number {
  return Number(el.turnLimit.value);
}

function initTurnLimit(): void {
  el.turnLimit.replaceChildren(
    ...TURN_LIMITS.map((secs) => new Option(formatLimit(secs), String(secs))),
  );
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(TURN_LIMIT_KEY);
  } catch {
    /* private mode */
  }
  const known = Array.from(el.turnLimit.options).some((o) => o.value === saved);
  el.turnLimit.value = known ? saved! : String(DEFAULT_TURN_LIMIT);
  el.turnLimit.addEventListener('change', () => {
    try {
      localStorage.setItem(TURN_LIMIT_KEY, el.turnLimit.value);
    } catch {
      /* private mode */
    }
  });
}

/** Create a game invite for `guest` and open it. */
async function inviteAgent(
  guest: AgentPubKey,
  turnLimitSecs: number = chosenTurnLimit(),
): Promise<void> {
  try {
    const gameHash = await client.createGameInvite(guest, turnLimitSecs);
    const b64 = encodeHashToBase64(gameHash);
    const who = friendName(guest) ?? short(guest);
    log(`Invited ${who} — game ${short(gameHash)}`, 'system');
    toast(`Invited ${who} — copy the hash as backup`, 'success', {
      label: 'copy hash',
      run: () => void navigator.clipboard?.writeText(b64),
    });
    hideOwnListing();
    await enterGame(gameHash);
  } catch (e) {
    log(`Invite failed: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
}

el.invite.addEventListener('click', () => {
  let guest: AgentPubKey;
  try {
    guest = decodeHashFromBase64(el.guestKey.value.trim());
  } catch {
    toast('That is not a valid agent key', 'error');
    return;
  }
  void inviteAgent(guest);
});

el.practice.addEventListener('click', () => void startPractice());

el.rematch.addEventListener('click', async () => {
  if (practice) {
    await startPractice();
    return;
  }
  const opponent = game?.opponent;
  if (!opponent) return;
  const turnLimitSecs = game?.state?.turnLimitSecs ?? LONGEST_TURN_LIMIT;
  // If they have already asked, join theirs rather than starting a second game.
  const theirs = rematchInvite();

  hover = null;
  kbdFocused = false;
  pointerOnTarget = false;
  carrying = null;
  lastFiredCoordinate = null;
  opponentFleet = [];
  lastVerification = null;
  el.verification.classList.add('hidden');

  if (theirs) await joinByHash(theirs.gameHash);
  else await inviteAgent(opponent, turnLimitSecs);
});

for (const button of [el.newGame, el.leaveSetup, el.leavePlay]) {
  button.addEventListener('click', leaveGame);
}

async function resign(question: string, confirm: string): Promise<void> {
  const g = game;
  if (!g || !(await askConfirm(question, confirm)) || game !== g) return;
  try {
    await g.rules.resignGame(g.gameHash);
    await refresh();
  } catch (e) {
    toast(cleanError(e), 'error');
  }
}

el.resign.addEventListener('click', () => {
  if (practice) void resign('End this practice game?', 'End game');
  else if (game?.iHaveMoved) void resign('Resign this game? Your opponent wins.', 'Resign');
  else void resign('Cancel this game for both players? Nobody wins.', 'Cancel game');
});
el.cancelGame.addEventListener('click', () => {
  void resign('Cancel this game for both players?', 'Cancel game');
});
el.claim.addEventListener('click', () => void claimTimeout());

el.friendAdd.addEventListener('click', () => {
  const raw = el.friendKey.value.trim();
  let key: AgentPubKey;
  try {
    key = decodeHashFromBase64(raw);
  } catch {
    toast('That is not a valid agent key', 'error');
    return;
  }
  setFriend(key, el.friendNameInput.value.trim() || short(key));
  el.friendKey.value = '';
  el.friendNameInput.value = '';
  renderFriends();
  toast('Friend saved', 'success');
});

/** Games being joined, by base64 hash. */
const joining = new Set<string>();
const JOIN_TIMEOUT_MS = 45_000;

/**
 * Accept an invite, waiting for it to arrive if need be. The signal that
 * announces an invite usually beats the invite itself to this peer.
 */
async function acceptWhenSynced(gameHash: ActionHash): Promise<void> {
  const deadline = Date.now() + JOIN_TIMEOUT_MS;
  for (;;) {
    try {
      await client.acceptInvite(gameHash);
      return;
    } catch (e) {
      const wrongAgent = cleanError(e).includes('addressed to a different agent');
      if (wrongAgent || Date.now() > deadline) throw e;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function joinByHash(hash: ActionHash | string): Promise<void> {
  let gameHash: ActionHash;
  try {
    gameHash =
      typeof hash === 'string' ? decodeHashFromBase64(hash.trim()) : hash;
  } catch {
    toast('That is not a valid game hash', 'error');
    return;
  }
  const key = encodeHashToBase64(gameHash);
  if (joining.has(key)) return;
  joining.add(key);
  el.join.disabled = true;
  render();
  try {
    await acceptWhenSynced(gameHash);
    inbox.accepted(gameHash);
    log('Invite accepted', 'system');
  } catch (e) {
    const msg = cleanError(e);
    if (msg.includes('addressed to a different agent')) {
      toast('This invite names a different opponent', 'error');
      return;
    }
    try {
      await client.getGameState(gameHash);
      log('Opened game — acceptance will retry once invite syncs', 'system');
    } catch {
      toast(
        'That game has not reached you yet. Check that the other player is online, then try again.',
        'error',
      );
      return;
    }
  } finally {
    joining.delete(key);
    el.join.disabled = false;
    render();
  }
  hideOwnListing();
  await enterGame(gameHash);
}

el.join.addEventListener('click', () => {
  void joinByHash(el.inviteHash.value);
});

el.shuffle.addEventListener('click', shuffleDraft);
el.rotate.addEventListener('click', rotateCarried);

el.setupBoard.addEventListener('mousemove', (event) => {
  const cell = cellAt(el.setupBoard, event);
  if (cell?.row !== hover?.row || cell?.col !== hover?.col) {
    hover = cell;
    render();
  }
});

el.setupBoard.addEventListener('mouseleave', () => {
  hover = null;
  render();
});

el.setupBoard.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  rotateCarried();
});

el.setupBoard.addEventListener('click', (event) => {
  if (!game || game.iCommitted || committing) return;
  const cell = cellAt(el.setupBoard, event);
  if (!cell) return;
  if (carrying) dropAt(cell.row, cell.col);
  else pickUpAt(cell.row, cell.col);
  render();
});

window.addEventListener('keydown', (event) => {
  if (
    document.activeElement instanceof HTMLInputElement ||
    document.activeElement instanceof HTMLTextAreaElement
  ) {
    return;
  }
  if (event.key === 'r' || event.key === 'R') rotateCarried();
});

el.commit.addEventListener('click', async () => {
  if (!game || game.iCommitted || carrying || committing) return;
  const problem = validateFleet(draftFleet);
  if (problem) {
    el.setupHint.textContent = problem;
    return;
  }
  // One at a time: a second attempt would save a board other than the sealed one.
  committing = true;
  render();
  try {
    const g = game;
    const board: SecretBoard = { ships: draftFleet, salt: randomSalt() };
    if (practice) {
      // Nobody to prove the board to, and nothing to come back to after a reload.
      g.board = board;
      await g.rules.commitBoard(g.gameHash, new Uint8Array());
      if (practiceOnly) tellParent({ event: 'started' });
      await refresh();
      return;
    }
    const boardHash = await computeBoardHash(board.ships, board.salt);
    // Save first. A sealed board we cannot open again is a lost game, whereas
    // a saved board that was never sealed does no harm.
    const previous = loadBoard(g.gameHash);
    saveBoard(g.gameHash, board);
    try {
      await client.commitBoard(g.gameHash, boardHash);
    } catch (e) {
      // An earlier attempt did go through, so that board is the sealed one.
      if (previous && cleanError(e).includes('already committed')) {
        saveBoard(g.gameHash, previous);
        g.board = previous;
        await refresh();
        return;
      }
      throw e;
    }
    g.board = board;
    el.setupHint.textContent = '';
    log('Board commitment locked — publishing SHA-256 digest', 'system');
    toast('Board locked in', 'success');
    await refresh();
  } catch (e) {
    log(`Could not lock in your board: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  } finally {
    committing = false;
    render();
  }
});

el.reveal.addEventListener('click', async () => {
  if (!game?.board) return;
  try {
    await client.revealBoard(
      game.gameHash,
      game.board.ships,
      game.board.salt,
    );
    log('Your board revealed — publishing fleet and salt for audit', 'system');
    toast('Board revealed', 'success');
    await refresh();
  } catch (e) {
    log(`Reveal failed: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
});

el.verify.addEventListener('click', async () => {
  if (!game) return;
  try {
    lastVerification = await client.verifyGame(game.gameHash);
    const bad = isMismatch(lastVerification.host) || isMismatch(lastVerification.guest);
    const message = lastVerification.verified
      ? 'Game verified fair'
      : bad
        ? 'Verification failed — see report'
        : 'Nothing wrong so far — waiting for both boards to be revealed';
    log(message, 'system');
    toast(message, lastVerification.verified ? 'success' : bad ? 'error' : 'info');
    render();
  } catch (e) {
    log(`Verify failed: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
});

async function fireAtCell(row: number, col: number): Promise<void> {
  if (!game || !game.canFireAt(row, col)) return;

  const coordinate = formatCoordinate(row, col);
  const shotTurn = (game.state?.nextTurn ?? 0) + 1;
  lastFiredCoordinate = coordinate;
  try {
    await game.rules.fireShot(game.gameHash, coordinate);
    log(`You fired at ${coordinate} — awaiting answer`, 'fire', {
      turn: shotTurn,
      key: `shot:self:${coordinate}`,
    });
    await refresh();
  } catch (e) {
    log(`Shot rejected at ${coordinate}: ${cleanError(e)}`, 'system');
    toast(cleanError(e), 'error');
  }
}

el.targetBoard.addEventListener('mousemove', (event) => {
  pointerOnTarget = true;
  const cell = cellAt(el.targetBoard, event);
  const next = cell ?? (kbdFocused ? hover : null);
  const changed = next?.row !== hover?.row || next?.col !== hover?.col;
  hover = next;
  if (changed) render();
});

el.targetBoard.addEventListener('mouseleave', () => {
  pointerOnTarget = false;
  if (!kbdFocused) {
    hover = null;
    render();
  }
});

el.targetBoard.addEventListener('focus', () => {
  kbdFocused = true;
  if (game?.phase === 'myTurn' && !hover) {
    hover = { row: 0, col: 0 };
  }
  render();
});

el.targetBoard.addEventListener('blur', () => {
  kbdFocused = false;
  if (!pointerOnTarget) {
    hover = null;
  }
  render();
});

el.targetBoard.addEventListener('keydown', (event) => {
  if (!game || game.phase !== 'myTurn') return;

  const stepped = stepGridCoord(hover, event.key, GRID_SIZE);
  if (stepped) {
    event.preventDefault();
    kbdFocused = true;
    hover = stepped;
    render();
    return;
  }

  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (!hover) {
      hover = { row: 0, col: 0 };
      render();
      return;
    }
    void fireAtCell(hover.row, hover.col);
  }
});

el.targetBoard.addEventListener('click', (event) => {
  if (!game) return;
  const cell = cellAt(el.targetBoard, event);
  if (!cell) return;
  hover = cell;
  void fireAtCell(cell.row, cell.col);
});

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

function onSignal(signal: BattleshipSignal): void {
  // Any peer can send a signal, and we may have several games going. Only the
  // one on screen may speak here; the rest just update the history list.
  if (
    signal.type !== 'invited' &&
    (!game || encodeHashToBase64(signal.gameHash) !== encodeHashToBase64(game.gameHash))
  ) {
    if (!game) void renderHistory();
    return;
  }
  switch (signal.type) {
    case 'invited': {
      const invite = {
        gameHash: signal.gameHash,
        host: signal.host,
        createdAt: Date.now() * 1000,
        turnLimitSecs: signal.turnLimitSecs,
      };
      if (inbox.addSignalled(invite)) announceInvites([invite]);
      return;
    }
    case 'shotFired': {
      const incomingTurn = (game?.state?.nextTurn ?? 0) + 1;
      log(`Opponent fired at ${signal.coordinate} — incoming…`, 'incoming', {
        turn: incomingTurn,
        key: `shot:opp:${signal.coordinate}`,
      });
      break;
    }
    case 'shotResultReceived': {
      const coord = lastFiredCoordinate;
      // This answer may or may not be in `game.state` yet, so count the others.
      const { ship } = signal;
      const answered = encodeHashToBase64(signal.shotHash);
      const earlierHits = (game?.myShots ?? []).filter(
        (s) => s.ship === ship && s.hit && encodeHashToBase64(s.shotHash) !== answered,
      ).length;
      const sunk = !!ship && earlierHits + 1 >= shipSize(ship);

      if (sunk) playSunk();
      else if (signal.hit) playHit();
      else playMiss();

      const at = coord ? ` at ${coord}` : '';
      const outcome = !signal.hit
        ? `Miss${at}`
        : !ship
          ? `Hit${at}!`
          : sunk
            ? `You sank their ${SHIP_LABELS[ship]}!`
            : `Hit${at} — their ${SHIP_LABELS[ship]}`;
      log(
        coord ? `You fired${at} — ${outcome}` : outcome,
        sunk ? 'sunk' : signal.hit ? 'hit' : 'miss',
        { key: coord ? `shot:self:${coord}` : undefined },
      );
      toast(outcome, signal.hit ? 'success' : 'info');
      lastFiredCoordinate = null;
      break;
    }
    case 'gameOver':
      break; // announced by `refresh`, from the record
    case 'boardRevealed':
      log(`${short(signal.revealer)} revealed their fleet`, 'system');
      break;
  }
  void refresh();
}

// ---------------------------------------------------------------------------
// Invites and the ready list
// ---------------------------------------------------------------------------

const PAGE_TITLE = document.title;
const inbox = new InviteInbox();
let noticesKey = '';

/** A later invite from the opponent of the finished game on screen. */
function rematchInvite(): PendingInvite | null {
  const state = game?.state;
  if (!state || !finishedPhase()) return null;
  return (
    inbox
      .list()
      .find((i) => sameAgent(i.host, game!.opponent) && i.createdAt > state.createdAt) ?? null
  );
}

function inviteText(invite: PendingInvite): string {
  const who = friendName(invite.host) ?? shortHash(invite.host, 6);
  const what = invite === rematchInvite() ? 'wants a rematch' : 'invited you to a game';
  return `${who} ${what} · ${formatLimit(invite.turnLimitSecs)}`;
}

function announceInvites(invites: PendingInvite[]): void {
  if (invites.length === 0) return;
  const news = inbox.toAnnounce(invites);
  if (news.length > 0) playTurnStart();
  for (const invite of news) {
    log(inviteText(invite), 'system');
    party?.notify('Salvo', inviteText(invite));
  }
  render();
}

function renderNotices(): void {
  const invites = inbox.list();
  document.title = invites.length ? `(${invites.length}) ${PAGE_TITLE}` : PAGE_TITLE;

  // Rebuild only on change, so a click is never lost to a redraw.
  const key = invites
    .map((i) => {
      const hash = encodeHashToBase64(i.gameHash);
      return `${hash}|${inviteText(i)}|${joining.has(hash)}`;
    })
    .join('\n');
  if (key === noticesKey) return;
  noticesKey = key;

  el.notices.classList.toggle('hidden', invites.length === 0);
  el.notices.replaceChildren(
    ...invites.map((invite) => {
      const row = document.createElement('div');
      row.className = 'notice';
      const text = document.createElement('strong');
      text.textContent = inviteText(invite);
      const when = document.createElement('span');
      when.className = 'faint small';
      when.textContent = relativeTime(invite.createdAt / 1000);
      const join = document.createElement('button');
      join.className = 'primary';
      join.type = 'button';
      join.disabled = joining.has(encodeHashToBase64(invite.gameHash));
      join.textContent = join.disabled ? 'Joining…' : 'Join game';
      join.addEventListener('click', () => void joinByHash(invite.gameHash));
      const dismiss = document.createElement('button');
      dismiss.className = 'ghost';
      dismiss.type = 'button';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', () => {
        inbox.dismiss(invite.gameHash);
        render();
      });
      row.append(text, when, join, dismiss);
      return row;
    }),
  );
}

/** Game Hub has an opponent for a player who was practising, and opens that game itself. */
function showMatchFound(opponent: string | null): void {
  const row = document.createElement('div');
  row.className = 'notice';
  const text = document.createElement('strong');
  text.textContent = opponent
    ? `${opponent} is ready to play. Your match is opening…`
    : 'We found you an opponent. Your match is opening…';
  row.append(text);
  el.notices.replaceChildren(row);
  el.notices.classList.remove('hidden');
  playTurnStart();
}

/** Catch invites whose signal never arrived. */
async function pollInvites(): Promise<void> {
  try {
    const pending = await client.getPendingInvites();
    // Joined before the invite had synced: finish accepting it now.
    const current = game && encodeHashToBase64(game.gameHash);
    const joined = pending.find((i) => encodeHashToBase64(i.gameHash) === current);
    if (joined) {
      await client.acceptInvite(joined.gameHash);
      inbox.accepted(joined.gameHash);
    }
    announceInvites(inbox.setFromDht(pending.filter((i) => i !== joined)));
  } catch {
    /* offline or not synced; the next poll retries */
  }
}

let partyKey: string | null = null;

function renderParty(members: PartyMember[]): void {
  const key = members
    .map((m) => `${encodeHashToBase64(m.agent)}:${m.name}:${m.online}`)
    .join();
  if (key === partyKey) return;
  partyKey = key;

  if (members.length === 0) {
    el.partyList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent: 'Nobody else in your party has added Salvo yet.',
      }),
    );
    return;
  }
  el.partyList.replaceChildren(
    ...members.map(({ agent, name, online }) => {
      const row = document.createElement('div');
      row.className = 'friend-card';
      const invite = document.createElement('button');
      invite.className = 'primary tiny';
      invite.type = 'button';
      invite.textContent = 'Invite';
      invite.addEventListener('click', () => void inviteAgent(agent));
      row.append(
        agentBadge(agent, { size: 18, name }),
        ...(online === undefined
          ? []
          : [pill(online ? 'Online' : 'Offline', online ? 'ok' : undefined)]),
        invite,
      );
      return row;
    }),
  );
}

async function pollParty(): Promise<void> {
  if (!party) return;
  try {
    renderParty(await party.members());
  } catch {
    /* the host is busy; keep the last list */
  }
}

let readyPlayers: ReadyPlayer[] = [];
let readyKey: string | null = null;
/** Bumped when we change our own listing, so an older read is not applied over it. */
let readyVersion = 0;

const iAmReady = (): boolean =>
  readyPlayers.some((p) => sameAgent(p.agent, client.myPubKey));

/** The zome withdraws the listing when a game starts; match that right away. */
function hideOwnListing(): void {
  readyVersion++;
  readyPlayers = readyPlayers.filter((p) => !sameAgent(p.agent, client.myPubKey));
  renderReady();
}

function renderReady(): void {
  const mine = iAmReady();
  const others = readyPlayers.filter((p) => !sameAgent(p.agent, client.myPubKey));
  const key = `${mine}|${others
    .map((p) => `${encodeHashToBase64(p.agent)}:${friendName(p.agent) ?? ''}`)
    .join()}`;
  if (key === readyKey) return;
  readyKey = key;

  el.readyToggle.setAttribute('aria-pressed', String(mine));
  el.readyToggle.className = mine ? 'primary' : 'secondary';
  el.readyToggle.textContent = mine ? "You're listed — stop" : "I'm ready to play";
  el.readyNote.textContent = mine
    ? 'Other players can see you and invite you. Your listing ends when you start a game, or after 30 minutes.'
    : 'List yourself so other players can invite you without needing your key.';

  if (others.length === 0) {
    el.readyList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent: 'No other players are listed right now.',
      }),
    );
    return;
  }
  el.readyList.replaceChildren(
    ...others.map(({ agent }) => {
      const row = document.createElement('div');
      row.className = 'friend-card';
      const invite = document.createElement('button');
      invite.className = 'primary tiny';
      invite.type = 'button';
      invite.textContent = 'Invite';
      invite.addEventListener('click', () => void inviteAgent(agent));
      row.append(
        agentBadge(agent, { size: 18, name: friendName(agent) }),
        friendStar(agent, friendDeps, () => {
          renderFriends();
          renderReady();
        }),
        invite,
      );
      return row;
    }),
  );
}

async function pollReady(): Promise<void> {
  if (game) return;
  const version = readyVersion;
  try {
    const players = await client.getReadyPlayers();
    if (version !== readyVersion) return;
    readyPlayers = players;
    renderReady();
  } catch {
    /* offline or not synced; keep the last list */
  }
}

el.readyToggle.addEventListener('click', async () => {
  const next = !iAmReady();
  el.readyToggle.disabled = true;
  try {
    await client.setReady(next);
    hideOwnListing();
    if (next) {
      readyPlayers.push({ agent: client.myPubKey, since: Date.now() * 1000 });
      renderReady();
    }
  } catch (e) {
    toast(cleanError(e), 'error');
  } finally {
    el.readyToggle.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Matches arranged by Game Hub
// ---------------------------------------------------------------------------

const QUICK_MATCH_KEY = 'battleship:quickMatch';

function startQuickMatch(host: Party): void {
  const onScreen = (hash: ActionHash): boolean =>
    !!game && encodeHashToBase64(game.gameHash) === encodeHashToBase64(hash);

  const player = new QuickMatchPlayer({
    ask: (finished) => host.quickMatch(finished),
    open: (opponent) => client.createGameInvite(opponent, QUICK_MATCH_TURN_LIMIT),
    invites: async () => {
      await pollInvites();
      return inbox.list();
    },
    join: async (hash) => {
      await joinByHash(hash);
      return onScreen(hash);
    },
    show: async (hash) => {
      if (!onScreen(hash)) await enterGame(hash);
    },
    state: (hash) => client.getGameState(hash),
    load: () => {
      try {
        return JSON.parse(localStorage.getItem(QUICK_MATCH_KEY) ?? '{}') as Record<number, string>;
      } catch {
        return {};
      }
    },
    save: (games) => {
      try {
        localStorage.setItem(QUICK_MATCH_KEY, JSON.stringify(games));
      } catch {
        /* private mode: only a reload would open the game again */
      }
    },
    decode: decodeHashFromBase64,
  });
  quickMatch = player;

  const tick = async (): Promise<void> => {
    try {
      await player.tick();
    } catch (e) {
      log(`The arranged match is not ready yet: ${cleanError(e)}`, 'system');
    }
    if (player.task && !game) {
      const who = friendName(player.task.opponent) ?? 'your opponent';
      el.lobbyIntro.textContent = `Your match with ${who} starts in a moment.`;
    }
  };
  void tick();
  setInterval(() => void tick(), 2000);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function pollPeers(): Promise<void> {
  try {
    const n = await client.peerCount();
    el.peer.classList.toggle('syncing', n === 0);
    el.peerText.textContent =
      n === 0 ? 'syncing…' : `${n} peer${n === 1 ? '' : 's'}`;
    el.liveDot.classList.toggle('online', n > 0);
  } catch {
    el.peer.classList.add('syncing');
    el.peerText.textContent = 'syncing…';
    el.liveDot.classList.remove('online');
  }
}

function renderFriends(): void {
  const friends = listFriends();
  if (friends.length === 0) {
    el.friendsList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent:
          'No saved friends yet — click ★ during a game or add an agent key below.',
      }),
    );
    return;
  }
  el.friendsList.replaceChildren(
    ...friends.flatMap(([b64, name]) => {
      let key: AgentPubKey;
      try {
        key = decodeHashFromBase64(b64);
      } catch {
        return [];
      }
      const row = document.createElement('div');
      row.className = 'friend-card';
      row.appendChild(agentBadge(key, { size: 18, name }));
      const invite = document.createElement('button');
      invite.className = 'primary tiny';
      invite.type = 'button';
      invite.textContent = 'Invite';
      invite.addEventListener('click', () => void inviteAgent(key));
      const rm = document.createElement('button');
      rm.className = 'ghost tiny';
      rm.type = 'button';
      rm.textContent = '✕';
      rm.setAttribute('aria-label', `Remove ${name}`);
      rm.title = `Remove ${name}`;
      rm.addEventListener('click', () => {
        removeFriend(key);
        renderFriends();
        renderReady();
      });
      row.append(invite, rm);
      return [row];
    }),
  );
}

/** Games that can no longer change, so need not be read again. */
const settled = new Map<string, GameState>();
let historyKey = '';
let historyRun = 0;

async function historyState(h: ActionHash): Promise<GameState> {
  const key = encodeHashToBase64(h);
  const known = settled.get(key);
  if (known) return known;
  const state = await client.getGameState(h);
  if (state.status === 'complete' || state.status === 'cancelled') settled.set(key, state);
  return state;
}

async function renderHistory(): Promise<void> {
  const run = ++historyRun;
  let hashes: ActionHash[] = [];
  try {
    hashes = await client.getMyGames();
  } catch {
    /* offline / not synced */
  }
  el.lobbyHero.classList.toggle('hidden', hashes.length > 0);
  el.myGames.replaceChildren();

  const states = (
    await Promise.all(
      hashes.map((h) =>
        historyState(h)
          .then((s) => ({ h, s }))
          .catch(() => null),
      ),
    )
  ).filter(
    (x): x is { h: ActionHash; s: Awaited<ReturnType<typeof client.getGameState>> } =>
      x !== null,
  );

  if (run !== historyRun) return; // a newer read has started

  states.sort((a, b) => b.s.createdAt - a.s.createdAt);

  // Finish off games that ended while they were not on screen.
  for (const { h, s } of states) {
    const iRevealed = sameAgent(s.host, client.myPubKey) ? s.hostRevealed : s.guestRevealed;
    const board = shouldAutoReveal(s, iRevealed) ? loadBoard(h) : null;
    // Refused if `refresh` got there first; nothing more to do then.
    if (board) void client.revealBoard(h, board.ships, board.salt).catch(() => {});
    // Revealing can overturn a claim that we never did, so report it after that.
    if (!board || s.endedBy !== 'revealTimeout') party?.reportResult(s);
  }

  if (states.length === 0) {
    el.historyList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent: 'No previous matches recorded yet.',
      }),
    );
    return;
  }

  const me = client.myPubKey;
  // This runs on a timer. Rebuild only on change, so a click is never lost.
  const historyNow = states
    .map(({ h, s }) => {
      const opp = sameAgent(s.host, me) ? s.guest : s.host;
      const turn = sameAgent(s.currentTurn, me);
      return [encodeHashToBase64(h), s.status, s.endedBy, sameAgent(s.winner, me), turn,
        friendName(opp), relativeTime(s.createdAt / 1000)].join('|');
    })
    .join('\n');
  if (historyNow === historyKey) return;
  historyKey = historyNow;
  el.historyList.replaceChildren(
    ...states.map(({ h, s }) => {
      const opp = sameAgent(s.host, me) ? s.guest : s.host;
      const iWon = !!s.winner && sameAgent(s.winner, me);

      let result: HTMLElement;
      if (s.endedBy) {
        result = s.winner
          ? pill(iWon ? 'Won' : 'Lost', iWon ? 'ok' : 'danger')
          : pill(s.status === 'cancelled' ? 'Cancelled' : 'No winner');
        result.title = endingText(s.endedBy, iWon);
      } else if (s.status === 'inProgress') {
        result = sameAgent(s.currentTurn, me)
          ? pill('Your turn', 'ok')
          : pill('In progress', 'warn');
      } else {
        result = pill('Setup');
      }

      const row = document.createElement('div');
      row.className = 'history-row';

      const left = document.createElement('div');
      left.className = 'history-row-left';
      left.appendChild(
        agentBadge(opp, {
          size: 18,
          name: friendName(opp),
        }),
      );
      left.appendChild(friendStar(opp, friendDeps, () => {
        renderFriends();
        renderReady();
        void renderHistory();
      }));
      left.appendChild(result);

      const right = document.createElement('div');
      right.className = 'history-row-right';
      const when = document.createElement('span');
      when.className = 'faint small';
      when.textContent = relativeTime(s.createdAt / 1000);
      right.appendChild(when);
      if (s.status !== 'cancelled') {
        const open = document.createElement('button');
        open.className = 'secondary tiny';
        open.type = 'button';
        open.textContent = s.endedBy ? 'View' : s.status === 'inProgress' ? 'Resume' : 'Open';
        open.addEventListener('click', () => void enterGame(h));
        right.appendChild(open);
      }

      row.append(left, right);
      return row;
    }),
  );
}

const SOUND_ON_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
const SOUND_MUTED_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>';

function syncSoundButton(): void {
  const muted = isMuted();
  el.soundToggle.innerHTML = muted ? SOUND_MUTED_SVG : SOUND_ON_SVG;
  el.soundToggle.classList.toggle('muted', muted);
  el.soundToggle.setAttribute('aria-pressed', String(muted));
  const label = muted ? 'Unmute sound effects' : 'Mute sound effects';
  el.soundToggle.setAttribute('aria-label', label);
  el.soundToggle.title = label;
}

function syncThemeGlyph(): void {
  const dark = getTheme() === 'dark';
  el.themeToggle.textContent = dark ? '☀' : '☾';
  el.themeToggle.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
  el.themeToggle.setAttribute(
    'aria-label',
    dark ? 'Switch to light theme' : 'Switch to dark theme',
  );
}

/** Repeat every 6 seconds, skipping a turn while the last one is still running. */
function poll(task: () => Promise<void>): void {
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    void task().finally(() => (busy = false));
  }, 6000);
}

async function main(): Promise<void> {
  syncSoundButton();
  el.soundToggle.addEventListener('click', () => {
    toggleMute();
    syncSoundButton();
  });

  initTurnLimit();

  syncThemeGlyph();
  el.themeToggle.addEventListener('click', () => {
    toggleTheme();
    syncThemeGlyph();
    render(); // boards re-read the theme tokens immediately
  });

  el.activityToggle.addEventListener('click', () => {
    const open = el.activity.classList.contains('collapsed');
    try {
      localStorage.setItem(ACTIVITY_KEY, open ? '1' : '0');
    } catch {
      /* ignore */
    }
    syncActivityCollapse();
  });

  // Live identicon preview for the opponent-key field.
  el.guestKey.addEventListener('input', () => {
    const val = el.guestKey.value.trim();
    try {
      const key = decodeHashFromBase64(val);
      el.guestPreview.innerHTML = identiconSvg(key, 28);
    } catch {
      el.guestPreview.replaceChildren();
    }
  });

  if (practiceOnly) {
    document.body.dataset.practiceOnly = '';
    listenToParent({
      match: showMatchFound,
      theme: (theme) => {
        useTheme(theme);
        syncThemeGlyph();
        render();
      },
    });
    await startPractice();
    setInterval(() => void refresh(), 6000);
    tellParent({ event: 'ready' });
    return;
  }

  if (inGameHub()) {
    party = await Party.connect();
    client = BattleshipClient.fromHost(party.client);
    document.body.dataset.host = 'game-hub';
    followHostTheme(() => {
      syncThemeGlyph();
      render();
    });
    el.lobbyIntro.textContent = 'Invite someone from your party to a match.';
    // Names first, so that the lists below do not start with keys.
    await pollParty();
  } else {
    client = await BattleshipClient.connect(import.meta.env.VITE_HC_APP_URL);
  }
  client.onSignal(onSignal);
  el.selfBadge.replaceChildren(agentBadge(client.myPubKey, { self: true }));
  await pollPeers();
  renderFriends();
  renderReady();
  el.readyToggle.disabled = false;
  await renderHistory();
  render();
  void pollInvites();
  void pollReady();
  log('Connected — source chain is local; peers sync in the background', 'system');

  if (party) startQuickMatch(party);
  setInterval(renderClock, 1000);
  poll(pollPeers);
  poll(refresh);
  poll(pollInvites);
  poll(pollReady);
  poll(pollParty);
  // So a player waiting in the lobby sees when it is their turn.
  poll(async () => {
    if (!game) await renderHistory();
  });
}

void main().catch((e) => {
  el.rolePills.textContent = 'Offline';
  el.peer.classList.add('syncing');
  el.peerText.textContent = 'offline';
  toast(`Could not initialize: ${cleanError(e)}`, 'error');
});
