//! Entry types for the Battleship DNA, plus the pure functions that define
//! what a well-formed board is.
//!
//! Everything in this module has to be usable from `validate()`, so it is all
//! deterministic and self-contained: no host calls, no DHT reads, no clocks.

use hdi::prelude::*;
use sha2::{Digest, Sha256};

/// Boards are square and this is the length of one side.
pub const GRID_SIZE: u8 = 10;

/// Length of the commitment salt, in bytes. Fixed so that a player cannot
/// weaken their own commitment by choosing a short salt.
pub const SALT_LEN: usize = 32;

/// Length of a SHA-256 digest, in bytes.
pub const BOARD_HASH_LEN: usize = 32;

/// Shortest and longest turn limit a game may be created with, in seconds.
pub const MIN_TURN_LIMIT_SECS: u32 = 10;
pub const MAX_TURN_LIMIT_SECS: u32 = 7 * 24 * 60 * 60;

/// How long the winner has to reveal their board before the loser may claim
/// the game. Independent of the turn limit, so that closing the app right after
/// the winning shot does not cost anyone a quick game.
pub const REVEAL_LIMIT_SECS: u32 = 24 * 60 * 60;

/// The five ships every player must place, in canonical order.
pub const FLEET: [ShipType; 5] = [
    ShipType::Carrier,
    ShipType::Battleship,
    ShipType::Cruiser,
    ShipType::Submarine,
    ShipType::Destroyer,
];

/// Total number of occupied cells on a full board: 5 + 4 + 3 + 3 + 2.
/// A player wins by scoring this many hits.
pub const TOTAL_SHIP_CELLS: u32 = 17;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "camelCase")]
pub enum ShipType {
    Carrier,
    Battleship,
    Cruiser,
    Submarine,
    Destroyer,
}

impl ShipType {
    /// Length of this ship in cells.
    pub const fn size(&self) -> u8 {
        match self {
            ShipType::Carrier => 5,
            ShipType::Battleship => 4,
            ShipType::Cruiser => 3,
            ShipType::Submarine => 3,
            ShipType::Destroyer => 2,
        }
    }

    /// Stable numeric tag used in the commitment preimage. Never renumber
    /// these: doing so would invalidate every commitment ever published.
    pub const fn tag(&self) -> u8 {
        match self {
            ShipType::Carrier => 0,
            ShipType::Battleship => 1,
            ShipType::Cruiser => 2,
            ShipType::Submarine => 3,
            ShipType::Destroyer => 4,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShipPlacement {
    pub ship_type: ShipType,
    /// Row of the ship's first cell, 0-9.
    pub row: u8,
    /// Column of the ship's first cell, 0-9.
    pub col: u8,
    /// True: the ship extends to the right (increasing col).
    /// False: it extends downwards (increasing row).
    pub horizontal: bool,
}

impl ShipPlacement {
    /// Every cell this ship occupies, as `(row, col)` pairs.
    ///
    /// Returns `None` if any cell would fall outside the grid, which is also
    /// how out-of-bounds placements are detected during validation.
    pub fn cells(&self) -> Option<Vec<(u8, u8)>> {
        let size = self.ship_type.size();
        let mut cells = Vec::with_capacity(size as usize);
        for step in 0..size {
            let (row, col) = if self.horizontal {
                (self.row, self.col.checked_add(step)?)
            } else {
                (self.row.checked_add(step)?, self.col)
            };
            if row >= GRID_SIZE || col >= GRID_SIZE {
                return None;
            }
            cells.push((row, col));
        }
        Some(cells)
    }
}

/// Why a proposed fleet layout is not a legal board.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoardError {
    WrongShipCount(usize),
    DuplicateShip(ShipType),
    MissingShip(ShipType),
    OutOfBounds(ShipType),
    Overlap(ShipType, ShipType),
    BadSaltLength(usize),
}

impl core::fmt::Display for BoardError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            BoardError::WrongShipCount(n) => {
                write!(f, "a fleet must contain exactly 5 ships, found {n}")
            }
            BoardError::DuplicateShip(s) => write!(f, "{s:?} was placed more than once"),
            BoardError::MissingShip(s) => write!(f, "{s:?} is missing from the fleet"),
            BoardError::OutOfBounds(s) => write!(
                f,
                "{s:?} does not fit inside the {GRID_SIZE}x{GRID_SIZE} grid"
            ),
            BoardError::Overlap(a, b) => write!(f, "{a:?} overlaps {b:?}"),
            BoardError::BadSaltLength(n) => {
                write!(f, "salt must be exactly {SALT_LEN} bytes, found {n}")
            }
        }
    }
}

/// Check that `ships` is a complete, legal Battleship fleet: exactly the five
/// standard ships, each placed once, all inside the grid, none overlapping.
///
/// Pure and deterministic, so it is safe to call from `validate()`.
pub fn validate_fleet(ships: &[ShipPlacement]) -> Result<(), BoardError> {
    if ships.len() != FLEET.len() {
        return Err(BoardError::WrongShipCount(ships.len()));
    }

    // Exactly one of each ship type. Because each ShipType has a fixed size,
    // this is what enforces the required [5, 4, 3, 3, 2] size multiset.
    for expected in FLEET {
        let count = ships.iter().filter(|s| s.ship_type == expected).count();
        match count {
            1 => {}
            0 => return Err(BoardError::MissingShip(expected)),
            _ => return Err(BoardError::DuplicateShip(expected)),
        }
    }

    // Occupied cells, tracked alongside their owner so overlaps name both ships.
    let mut occupied: Vec<((u8, u8), ShipType)> = Vec::with_capacity(TOTAL_SHIP_CELLS as usize);
    for ship in ships {
        let cells = ship
            .cells()
            .ok_or(BoardError::OutOfBounds(ship.ship_type))?;
        for cell in cells {
            if let Some((_, other)) = occupied.iter().find(|(c, _)| *c == cell) {
                return Err(BoardError::Overlap(ship.ship_type, *other));
            }
            occupied.push((cell, ship.ship_type));
        }
    }

    Ok(())
}

/// Build the canonical commitment preimage for a fleet plus salt.
///
/// The encoding is deliberately a fixed byte layout rather than serialised
/// JSON: the UI recomputes this digest in TypeScript, and two independent
/// JSON encoders agreeing byte-for-byte is not something worth betting a
/// fairness proof on. Ships are sorted by [`ShipType::tag`] first, so the same
/// board committed in a different order produces the same digest.
///
/// Layout: for each of the 5 ships in canonical order,
/// `[tag, row, col, horizontal]`, followed by the 32 salt bytes.
pub fn board_preimage(ships: &[ShipPlacement], salt: &[u8]) -> Vec<u8> {
    let mut sorted: Vec<&ShipPlacement> = ships.iter().collect();
    sorted.sort_by_key(|s| s.ship_type.tag());

    let mut preimage = Vec::with_capacity(sorted.len() * 4 + salt.len());
    for ship in sorted {
        preimage.push(ship.ship_type.tag());
        preimage.push(ship.row);
        preimage.push(ship.col);
        preimage.push(u8::from(ship.horizontal));
    }
    preimage.extend_from_slice(salt);
    preimage
}

/// SHA-256 of the canonical preimage. This is the value published in a
/// [`BoardCommitment`] during setup and re-derived from a [`BoardReveal`] at
/// game end to prove the board was never changed mid-game.
pub fn compute_board_hash(ships: &[ShipPlacement], salt: &[u8]) -> Vec<u8> {
    Sha256::digest(board_preimage(ships, salt)).to_vec()
}

/// Parse a shot coordinate such as `"B4"` into `(row, col)`.
///
/// Accepts exactly one letter in `A..=J` followed by one digit in `0..=9`,
/// which is the `[A-J][0-9]` grammar the grid allows. The letter is the row
/// and the digit is the column.
pub fn parse_coordinate(coordinate: &str) -> Option<(u8, u8)> {
    let bytes = coordinate.as_bytes();
    if bytes.len() != 2 {
        return None;
    }
    let row = match bytes[0] {
        b @ b'A'..=b'J' => b - b'A',
        _ => return None,
    };
    let col = match bytes[1] {
        b @ b'0'..=b'9' => b - b'0',
        _ => return None,
    };
    Some((row, col))
}

/// Render `(row, col)` back into the `"B4"` form.
pub fn format_coordinate(row: u8, col: u8) -> String {
    format!("{}{}", (b'A' + row) as char, col)
}

/// The ship a shot at this coordinate lands on, or `None` for a miss.
pub fn ship_at(ships: &[ShipPlacement], row: u8, col: u8) -> Option<ShipType> {
    ships
        .iter()
        .find(|s| s.cells().is_some_and(|cells| cells.contains(&(row, col))))
        .map(|s| s.ship_type)
}

// ---------------------------------------------------------------------------
// Entry types
// ---------------------------------------------------------------------------

/// A game proposal. The author of this entry is the host; `guest_agent` names
/// the invited player. The action hash of this entry is the game's identity
/// and is used as the link base for everything else in the game.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GameInvite {
    pub guest_agent: AgentPubKey,
    pub grid_size: u8,
    /// Seconds each player has to make their move, or `None` for no limit.
    pub turn_limit_secs: Option<u32>,
}

/// A player's sealed board: `SHA-256(canonical fleet encoding || salt)`.
/// Published before any shot is fired, opened only at game end.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoardCommitment {
    pub game_hash: ActionHash,
    pub board_hash: Vec<u8>,
}

/// One player calling a coordinate. `shooter` must equal the action author;
/// it is carried in the entry so validators do not have to look at the action
/// separately, and so the coordinator can order shots without extra reads.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Shot {
    pub game_hash: ActionHash,
    pub turn: u32,
    pub coordinate: String,
    pub shooter: AgentPubKey,
    /// The move this one follows, which is what makes turn order checkable by
    /// validation: the guest's [`BoardCommitment`] on turn 0, and after that
    /// the shooter's own [`ShotResult`] for the shot fired on the turn before.
    pub previous: ActionHash,
}

/// The defending player's answer to a shot, signed by them by virtue of being
/// on their source chain.
///
/// `shooter` repeats the author of the referenced [`Shot`]. It has to be in
/// the entry: validation may not read the DHT, so without it there is no
/// deterministic way to check that a player is not answering their own shot.
/// The coordinator additionally verifies this field against the real `Shot`
/// author, where a DHT read is allowed.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShotResult {
    pub shot_hash: ActionHash,
    pub hit: bool,
    /// Which ship was hit; `None` exactly when the shot missed. A false name
    /// is caught by the end-of-game audit, like a false hit or miss.
    pub ship: Option<ShipType>,
    pub shooter: AgentPubKey,
}

/// A player opening their commitment at game end.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoardReveal {
    pub game_hash: ActionHash,
    pub ships: Vec<ShipPlacement>,
    pub salt: Vec<u8>,
}

/// A player giving up the game.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Resignation {
    pub game_hash: ActionHash,
}

/// A player claiming the game because the other one ran out of time.
///
/// `since` is the record that started the opponent's clock:
/// * the claimant's own [`Shot`], if the opponent has not moved since;
/// * the later [`BoardCommitment`], if the host never took the first turn;
/// * the claimant's own [`ShotResult`] conceding the last hit, if the winner
///   never revealed their board.
///
/// Validation checks that enough time passed. Whether the opponent really had
/// not moved needs the whole game, so the replay in the coordinator decides it.
#[hdk_entry_helper]
#[derive(Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimeoutClaim {
    pub game_hash: ActionHash,
    pub since: ActionHash,
}

#[hdk_entry_types]
#[unit_enum(UnitEntryTypes)]
pub enum EntryTypes {
    GameInvite(GameInvite),
    BoardCommitment(BoardCommitment),
    Shot(Shot),
    ShotResult(ShotResult),
    BoardReveal(BoardReveal),
    Resignation(Resignation),
    TimeoutClaim(TimeoutClaim),
}
