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

import '@fontsource-variable/inter';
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
import { initTheme, toggleTheme, getTheme } from './theme';
import { toast, cleanError } from './toast';
import {
  agentBadge,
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
import { identiconSvg } from './identicon';
import {
  GRID_SIZE,
  formatCoordinate,
  shipCells,
  shipSize,
  validateFleet,
  type BattleshipSignal,
  type GameVerification,
  type ShipPlacement,
  type ShipType,
} from './types';

initTheme();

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
  themeToggle: $<HTMLButtonElement>('theme-toggle'),
  selfBadge: $<HTMLSpanElement>('self-badge'),
  lobby: $<HTMLElement>('lobby'),
  lobbyHero: $<HTMLElement>('lobby-hero'),
  guestKey: $<HTMLInputElement>('guest-key'),
  guestPreview: $<HTMLSpanElement>('guest-preview'),
  invite: $<HTMLButtonElement>('invite'),
  inviteHash: $<HTMLInputElement>('invite-hash'),
  join: $<HTMLButtonElement>('join'),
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
  setupHint: $<HTMLSpanElement>('setup-hint'),
  play: $<HTMLElement>('play'),
  playTitle: $<HTMLHeadingElement>('play-title'),
  opponentLine: $<HTMLDivElement>('opponent-line'),
  targetHint: $<HTMLSpanElement>('target-hint'),
  targetFrame: $<HTMLDivElement>('target-frame'),
  fleetStatus: $<HTMLDivElement>('fleet-status'),
  myBoard: $<HTMLCanvasElement>('my-board'),
  targetBoard: $<HTMLCanvasElement>('target-board'),
  reveal: $<HTMLButtonElement>('reveal'),
  verify: $<HTMLButtonElement>('verify'),
  newGame: $<HTMLButtonElement>('new-game'),
  verification: $<HTMLElement>('verification'),
  activity: $<HTMLElement>('activity'),
  activityToggle: $<HTMLButtonElement>('activity-toggle'),
  log: $<HTMLDivElement>('log'),
};

interface LogEntry {
  at: number;
  message: string;
}
const logEntries: LogEntry[] = [];

function log(message: string): void {
  logEntries.unshift({ at: Date.now(), message });
  if (logEntries.length > 60) logEntries.pop();
  renderLog();
}

function renderLog(): void {
  if (logEntries.length === 0) {
    el.log.innerHTML = '<div class="empty">Nothing yet.</div>';
    return;
  }
  el.log.replaceChildren(
    ...logEntries.map((e) => {
      const row = document.createElement('div');
      row.className = 'log-row';
      const t = document.createElement('time');
      t.textContent = relativeTime(e.at);
      const body = document.createElement('span');
      body.textContent = e.message;
      row.append(t, body);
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
let game: LocalGame | null = null;
/** Fleet being arranged during setup, before it is locked in. */
let draftFleet: ShipPlacement[] = randomFleet();
/** The ship currently picked up and following the pointer, if any. */
let carrying: ShipType | null = null;
let carryHorizontal = true;
let hover: { row: number; col: number } | null = null;
/** Opponent's fleet, known only after they reveal. */
let opponentFleet: ShipPlacement[] = [];
let lastVerification: GameVerification | null = null;
/** Guard against two refreshes racing each other. */
let refreshing = false;

/**
 * Where the secret board lives between reloads.
 *
 * Only this browser ever sees it. Losing it means being unable to reveal,
 * which reads to the opponent exactly like refusing to.
 */
function storageKey(gameHash: ActionHash): string {
  return `battleship:board:${encodeHashToBase64(gameHash)}`;
}

function saveBoard(gameHash: ActionHash, board: SecretBoard): void {
  try {
    localStorage.setItem(
      storageKey(gameHash),
      JSON.stringify({ ships: board.ships, salt: Array.from(board.salt) }),
    );
  } catch {
    log('warning: could not save your board locally; do not reload this tab');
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
// Rendering
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Small view helpers
// ---------------------------------------------------------------------------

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

/** "3 of 5 ships afloat" for your fleet, from incoming hits. */
function fleetSummary(): string {
  if (!game?.board) return '';
  const hits = game.incoming;
  const total = game.board.ships.length;
  let afloat = 0;
  for (const ship of game.board.ships) {
    const cells = shipCells(ship) ?? [];
    const dead = cells.every((c) => hits.get(formatCoordinate(c.row, c.col)) === true);
    if (!dead) afloat++;
  }
  return afloat === total
    ? `${total} of ${total} ships afloat`
    : afloat === 0
      ? 'all ships sunk'
      : `${afloat} of ${total} ships afloat`;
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

/** Collapsed by default during a game; user's explicit choice wins. */
function syncActivityCollapse(): void {
  const pref = activityUserPref();
  const open = pref ?? !game;
  el.activity.classList.toggle('collapsed', !open);
  el.activityToggle.setAttribute('aria-expanded', String(open));
}

const CELL_TARGET = 42; // the active surface — bigger
const CELL_FLEET = 27; // "your fleet" is secondary — compact
const CELL_SETUP = 36;

function render(): void {

  el.lobby.classList.toggle('hidden', !!game);
  el.friendsPanel.classList.toggle('hidden', !!game);
  el.historyPanel.classList.toggle('hidden', !!game);
  const inSetup = !!game && game.phase === 'setup';
  el.setup.classList.toggle('hidden', !inSetup);
  el.play.classList.toggle('hidden', !game || game.phase === 'setup');

  renderHeaderContext();

  if (!game) {
    drawBoard(el.myBoard, { ships: draftFleet, shots: new Map(), cell: CELL_FLEET });
    drawBoard(el.targetBoard, { ships: [], shots: new Map(), cell: CELL_TARGET });
    syncActivityCollapse();
    return;
  }

  const state = game.state;
  const { text: sText, tone: sTone } = statusPill();
  if (inSetup) {
    const chip = copyChip(encodeHashToBase64(game.gameHash), `game ${short(game.gameHash)}`);
    chip.classList.add('tiny');
    el.setupStatus.replaceChildren(pill(sText, sTone), chip);
  } else {
    el.setupStatus.replaceChildren();
  }
  renderOpponentLine();
  el.playTitle.textContent =
    game.phase === 'reveal' || game.phase === 'complete'
      ? 'Reveal & verify'
      : 'Play';

  if (inSetup) {
    const locked = game.iCommitted;
    const ships = locked ? game.board?.ships ?? draftFleet : draftFleet;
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
    el.setupHint.textContent = locked
      ? ''
      : carrying
        ? `placing ${carrying} — click to drop, R to rotate`
        : problem ?? 'move ships around, then lock in';
  }

  const targetInteractive = game.phase === 'myTurn';
  const pending =
    [...game.incoming.values()].some((v) => v === null) ||
    [...game.firedAt.values()].some((v) => v === null);
  const p = pending ? pulsePhase() : undefined;

  // Your fleet — secondary, compact — with the opponent's shots at you.
  drawBoard(el.myBoard, {
    ships: game.board?.ships ?? draftFleet,
    shots: game.incoming,
    cell: CELL_FLEET,
    pulse: p,
  });

  // Target grid — the primary surface.
  el.targetBoard.classList.toggle('interactive', targetInteractive);
  el.targetFrame.classList.toggle('your-turn', targetInteractive);
  el.targetFrame.classList.toggle('waiting', game.phase === 'theirTurn');
  drawBoard(el.targetBoard, {
    ships: opponentFleet,
    ghostShips: true,
    shots: game.firedAt,
    hover: targetInteractive ? hover : null,
    interactive: targetInteractive,
    cell: CELL_TARGET,
    pulse: p,
  });

  // One turn signal: a banner on the grid itself.
  if (game.phase === 'myTurn') {
    el.targetHint.className = 'grid-banner you';
    el.targetHint.textContent = 'Your turn — pick a target';
  } else if (game.phase === 'theirTurn') {
    el.targetHint.className = 'grid-banner wait';
    el.targetHint.textContent = 'Waiting for opponent…';
  } else if (finishedPhase()) {
    el.targetHint.className = 'grid-banner';
    el.targetHint.textContent = opponentFleet.length
      ? 'Opponent board revealed'
      : 'Awaiting opponent reveal';
  } else {
    el.targetHint.className = 'grid-banner';
    el.targetHint.textContent = '';
  }
  el.fleetStatus.textContent = fleetSummary();
  runPulse(pending);

  const canReveal =
    !!state &&
    (state.status === 'reveal' || state.status === 'complete') &&
    !game.iRevealed &&
    !!game.board;
  const finished =
    !!state && (state.status === 'reveal' || state.status === 'complete');
  el.reveal.classList.toggle('hidden', !canReveal);
  el.verify.classList.toggle('hidden', !finished);
  el.newGame.classList.toggle('hidden', !finished);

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

/** Header left-zone: role + live-dot. */
function renderHeaderContext(): void {
  const pills: HTMLElement[] = [];
  if (!game) {
    pills.push(pill('lobby'));
  } else if (game.state) {
    pills.push(pill(game.amHost ? 'host' : 'guest'));
  }
  el.rolePills.replaceChildren(...pills);
}

/** The "playing against …" line above the boards. */
function renderOpponentLine(): void {
  if (!game || !game.state) {
    el.opponentLine.replaceChildren();
    return;
  }
  const opp = game.opponent;
  const parts: (HTMLElement | string)[] = ['vs'];
  if (opp) {
    parts.push(agentBadge(opp, { size: 20, name: friendName(opp) ?? 'Opponent' }));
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
    v.textContent = value ? 'yes' : 'no';
  }
  li.append(`${label}: `, v);
  return li;
}

function renderVerification(): void {
  const v = lastVerification;
  el.verification.classList.toggle('hidden', !v);
  if (!v || !game) return;

  const headline = document.createElement('div');
  headline.className = v.verified ? 'ok' : 'error';
  headline.style.fontWeight = '600';
  headline.textContent = v.verified
    ? 'Verified — both boards open to their commitments and every answer checks out.'
    : 'Not verified — see below.';

  const section = (label: string, pv: GameVerification['host']): HTMLElement[] => {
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
      flagRow('commitment opens', pv.commitmentMatches),
      flagRow('answers match revealed board', pv.answersMatchBoard),
    );
    for (const d of pv.discrepancies) {
      const li = document.createElement('li');
      li.className = 'bad';
      li.textContent = d;
      ul.appendChild(li);
    }
    return [h, ul];
  };

  el.verification.replaceChildren(
    headline,
    ...section('Host', v.host),
    ...section('Guest', v.guest),
  );
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Re-read the game from the DHT, answer anything owed to the opponent, and
 * redraw. Every action funnels through here rather than patching state
 * locally, so the screen always reflects what the network actually holds.
 */
async function refresh(): Promise<void> {
  if (!game || refreshing) return;
  refreshing = true;
  try {
    game.state = await client.getGameState(game.gameHash);

    // Answer any shot fired at us, honestly, from the local board.
    const pending = game.unansweredIncoming();
    if (pending && game.board) {
      await client.answerShotWithBoard(pending.shotHash, game.board.ships);
      log(`answered ${pending.coordinate}`);
      game.state = await client.getGameState(game.gameHash);
    }

    // Once boards are open, fetch the opponent's fleet so it can be drawn,
    // and run the audit. Before the reveal there is nothing to fetch.
    if (game.state.status === 'reveal' || game.state.status === 'complete') {
      const opponent = game.opponent;
      if (opponent && opponentFleet.length === 0) {
        const reveals = await client.getReveals(game.gameHash);
        const theirs = reveals.find((r) => sameAgent(r.agent, opponent));
        if (theirs) {
          opponentFleet = theirs.ships;
          if (theirs.commitmentMatches) {
            log("opponent's board matches their commitment");
          } else {
            log("opponent's board does NOT match their commitment");
            toast("opponent's board does not match their commitment", 'error');
          }
        }
      }
      lastVerification = await client.verifyGame(game.gameHash);
    }
  } catch (e) {
    // Eventual consistency: a read can briefly 404 before gossip catches up.
    log(`re-read pending: ${cleanError(e)}`);
  } finally {
    refreshing = false;
    render();
  }
}

async function enterGame(gameHash: ActionHash): Promise<void> {
  game = new LocalGame(gameHash, client.myPubKey);
  game.board = loadBoard(gameHash);
  if (game.board) draftFleet = game.board.ships;
  opponentFleet = [];
  lastVerification = null;
  el.inviteHash.value = encodeHashToBase64(gameHash);
  log(`opened game ${short(gameHash)}`);
  await refresh();
}

/** Create a game invite for `guest` and open it. Pushes an `Invited` signal
 *  to them (coordinator side); the copy-hash toast is the fallback for when
 *  they are offline. */
async function inviteAgent(guest: AgentPubKey): Promise<void> {
  try {
    const gameHash = await client.createGameInvite(guest);
    const b64 = encodeHashToBase64(gameHash);
    const who = friendName(guest) ?? short(guest);
    log(`invited ${who} — game ${short(gameHash)}`);
    toast(`invited ${who} — they get a prompt; copy the hash as backup`, 'success', {
      label: 'copy hash',
      run: () => void navigator.clipboard?.writeText(b64),
    });
    await enterGame(gameHash);
  } catch (e) {
    log(`invite failed: ${cleanError(e)}`);
    toast(cleanError(e), 'error');
  }
}

el.invite.addEventListener('click', () => {
  let guest: AgentPubKey;
  try {
    guest = decodeHashFromBase64(el.guestKey.value.trim());
  } catch {
    toast('that is not a valid agent key', 'error');
    return;
  }
  void inviteAgent(guest);
});

el.newGame.addEventListener('click', () => {
  game = null;
  opponentFleet = [];
  lastVerification = null;
  el.inviteHash.value = '';
  el.verification.classList.add('hidden');
  renderFriends();
  void renderHistory();
  render();
});

el.friendAdd.addEventListener('click', () => {
  const raw = el.friendKey.value.trim();
  let key: AgentPubKey;
  try {
    key = decodeHashFromBase64(raw);
  } catch {
    toast('that is not a valid agent key', 'error');
    return;
  }
  setFriend(key, el.friendNameInput.value.trim() || short(key));
  el.friendKey.value = '';
  el.friendNameInput.value = '';
  renderFriends();
  toast('friend saved', 'success');
});

/**
 * Join a game by its hash. Accepting is not required to play (`commit_board`
 * works without it) but it is what lists the game under `get_my_games`, so we
 * try, and fall back to just opening the game if the invite has not gossiped
 * to this peer yet.
 */
async function joinByHash(hash: ActionHash | string): Promise<void> {
  let gameHash: ActionHash;
  try {
    gameHash =
      typeof hash === 'string' ? decodeHashFromBase64(hash.trim()) : hash;
  } catch {
    toast('that is not a valid game hash', 'error');
    return;
  }
  try {
    await client.acceptInvite(gameHash);
    log('invite accepted');
  } catch (e) {
    const msg = cleanError(e);
    if (msg.includes('addressed to a different agent')) {
      toast('this invite names a different opponent', 'error');
      return;
    }
    try {
      await client.getGameState(gameHash);
      log('opened the game — acceptance will retry once the invite syncs');
    } catch {
      toast(
        'that game has not reached this peer yet — give it a few seconds and try again',
        'error',
      );
      return;
    }
  }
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
  if (!game || game.iCommitted) return;
  const cell = cellAt(el.setupBoard, event);
  if (!cell) return;
  if (carrying) dropAt(cell.row, cell.col);
  else pickUpAt(cell.row, cell.col);
  render();
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'r' || event.key === 'R') rotateCarried();
});

el.commit.addEventListener('click', async () => {
  if (!game || game.iCommitted || carrying) return;
  const problem = validateFleet(draftFleet);
  if (problem) {
    el.setupHint.textContent = problem;
    return;
  }
  try {
    const salt = randomSalt();
    const boardHash = await computeBoardHash(draftFleet, salt);
    await client.commitBoard(game.gameHash, boardHash);

    game.board = { ships: draftFleet, salt };
    saveBoard(game.gameHash, game.board);
    el.setupHint.textContent = '';
    log('board locked in locally — publishing the commitment to peers');
    toast('board locked in', 'success');
    await refresh();
  } catch (e) {
    el.setupHint.textContent = cleanError(e);
    toast(cleanError(e), 'error');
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
    log('board revealed locally — publishing to peers');
    toast('board revealed', 'success');
    await refresh();
  } catch (e) {
    log(`reveal failed: ${cleanError(e)}`);
    toast(cleanError(e), 'error');
  }
});

el.verify.addEventListener('click', async () => {
  if (!game) return;
  try {
    lastVerification = await client.verifyGame(game.gameHash);
    const ok = lastVerification.verified;
    log(ok ? 'verification passed' : 'verification FAILED — see the report');
    toast(
      ok ? 'game verified fair' : 'verification failed — see the report',
      ok ? 'success' : 'error',
    );
    render();
  } catch (e) {
    log(`verify failed: ${cleanError(e)}`);
    toast(cleanError(e), 'error');
  }
});

el.targetBoard.addEventListener('mousemove', (event) => {
  const cell = cellAt(el.targetBoard, event);
  const changed =
    cell?.row !== hover?.row || cell?.col !== hover?.col;
  hover = cell;
  if (changed) render();
});

el.targetBoard.addEventListener('mouseleave', () => {
  hover = null;
  render();
});

el.targetBoard.addEventListener('click', async (event) => {
  if (!game) return;
  const cell = cellAt(el.targetBoard, event);
  if (!cell || !game.canFireAt(cell.row, cell.col)) return;

  const coordinate = formatCoordinate(cell.row, cell.col);
  try {
    await client.fireShot(game.gameHash, coordinate);
    log(`fired at ${coordinate} — waiting for the answer`);
    await refresh();
  } catch (e) {
    log(`shot rejected: ${cleanError(e)}`);
    toast(cleanError(e), 'error');
  }
});

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

function onSignal(signal: BattleshipSignal): void {
  switch (signal.type) {
    case 'invited': {
      const who = friendName(signal.host) ?? shortHash(signal.host, 6);
      const b64 = encodeHashToBase64(signal.gameHash);
      log(`${who} invited you to a game`);
      toast(`${who} invited you`, 'info', {
        label: 'join',
        run: () => {
          el.inviteHash.value = b64;
          void joinByHash(signal.gameHash);
        },
      });
      return; // no game state to refresh yet
    }
    case 'shotFired':
      log(`incoming shot at ${signal.coordinate}`);
      break;
    case 'shotResultReceived':
      log(`your shot at was a ${signal.hit ? 'HIT' : 'miss'}`);
      toast(
        signal.hit ? 'hit!' : 'miss',
        signal.hit ? 'success' : 'info',
      );
      break;
    case 'gameOver': {
      const won = sameAgent(signal.winner, client.myPubKey);
      log(won ? 'game over — you win' : 'game over — opponent wins');
      toast(won ? 'game over — you win' : 'game over — opponent wins',
        won ? 'success' : 'info');
      break;
    }
    case 'boardRevealed':
      log(`${short(signal.revealer)} revealed their board`);
      break;
  }
  // Signals say "something changed"; the DHT says what.
  void refresh();
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

/** Header peer indicator — ambient "is this app live" signal (brief §5.3). */
async function pollPeers(): Promise<void> {
  try {
    const n = await client.peerCount();
    el.peer.classList.toggle('syncing', n === 0);
    el.peerText.textContent = n === 0 ? 'syncing…' : `${n} peer${n === 1 ? '' : 's'}`;
    el.liveDot.classList.toggle('online', n > 0);
  } catch {
    el.peer.classList.add('syncing');
    el.peerText.textContent = 'syncing…';
    el.liveDot.classList.remove('online');
  }
}

/** Lobby: the list of games this agent is already in. */
/** Lobby: chips for saved friends, each a quick-invite. */
function renderFriends(): void {
  const friends = listFriends();
  if (friends.length === 0) {
    el.friendsList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent:
          'No friends yet — save someone with ★ from a game, or add a key below.',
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
        return []; // stale/corrupt entry — skip
      }
      const row = document.createElement('div');
      row.className = 'row';
      row.style.cssText =
        'gap:.4rem;border:1px solid var(--border);border-radius:999px;padding:.2rem .3rem .2rem .5rem';
      row.appendChild(agentBadge(key, { size: 18, name }));
      const invite = document.createElement('button');
      invite.className = 'primary tiny';
      invite.textContent = 'Invite';
      invite.addEventListener('click', () => void inviteAgent(key));
      const rm = document.createElement('button');
      rm.className = 'ghost tiny';
      rm.textContent = '✕';
      rm.title = `Remove ${name}`;
      rm.addEventListener('click', () => {
        removeFriend(key);
        renderFriends();
      });
      row.append(invite, rm);
      return [row];
    }),
  );
}

/** Lobby: this agent's games, newest first, with opponent and outcome. */
async function renderHistory(): Promise<void> {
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
        client
          .getGameState(h)
          .then((s) => ({ h, s }))
          .catch(() => null),
      ),
    )
  ).filter((x): x is { h: ActionHash; s: Awaited<ReturnType<typeof client.getGameState>> } => x !== null);

  states.sort((a, b) => b.s.createdAt - a.s.createdAt);

  if (states.length === 0) {
    el.historyList.replaceChildren(
      Object.assign(document.createElement('div'), {
        className: 'empty',
        textContent: 'No games yet.',
      }),
    );
    return;
  }

  const me = client.myPubKey;
  el.historyList.replaceChildren(
    ...states.map(({ h, s }) => {
      const opp = sameAgent(s.host, me) ? s.guest : s.host;
      const decided = s.status === 'complete' || s.status === 'reveal';
      const iWon = !!s.winner && sameAgent(s.winner, me);

      let result: HTMLElement;
      let resumable = false;
      if (decided) {
        result = pill(iWon ? 'won' : 'lost', iWon ? 'ok' : 'danger');
        if (s.status === 'reveal') result.title = 'decided — reveals still pending';
      } else if (s.status === 'inProgress') {
        result = pill('in progress', 'warn');
        resumable = true;
      } else {
        result = pill('not started');
        resumable = true;
      }

      const row = document.createElement('div');
      row.className = 'row wrap';
      row.style.gap = '.5rem';
      row.appendChild(agentBadge(opp, { size: 18, name: friendName(opp) }));
      row.appendChild(friendStar(opp, friendDeps, () => void renderHistory()));
      row.appendChild(result);
      const when = document.createElement('span');
      when.className = 'faint small';
      when.textContent = relativeTime(s.createdAt / 1000);
      row.appendChild(when);
      if (resumable) {
        const open = document.createElement('button');
        open.className = 'secondary tiny';
        open.textContent = s.status === 'inProgress' ? 'Resume' : 'Open';
        open.addEventListener('click', () => void enterGame(h));
        row.appendChild(open);
      }
      return row;
    }),
  );
}

function syncThemeGlyph(): void {
  el.themeToggle.textContent = getTheme() === 'dark' ? '☾' : '☀';
}

async function main(): Promise<void> {
  syncThemeGlyph();
  el.themeToggle.addEventListener('click', () => {
    toggleTheme();
    syncThemeGlyph();
    render(); // boards re-read the theme tokens
  });

  el.activityToggle.addEventListener('click', () => {
    const open = el.activity.classList.contains('collapsed'); // about to open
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

  client = await BattleshipClient.connect(import.meta.env.VITE_HC_APP_URL);
  client.onSignal(onSignal);

  el.selfBadge.replaceChildren(agentBadge(client.myPubKey, { self: true }));
  renderFriends();
  await renderHistory();

  render();
  renderLog();
  log('connected — your source chain is local; peers sync in the background');

  void pollPeers();
  setInterval(() => void pollPeers(), 6000);
  // Signal-driven reactivity is primary; this is the escape hatch for anything
  // missed while a tab was closed or a peer was offline.
  setInterval(() => void refresh(), 6000);
  // Keep relative timestamps fresh.
  setInterval(renderLog, 30000);
}

void main().catch((e) => {
  el.rolePills.replaceChildren(pill('offline', 'danger'));
  toast(`could not connect: ${cleanError(e)}`, 'error');
});
