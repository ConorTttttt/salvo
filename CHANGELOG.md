# Changelog

## Unreleased

Both players need this version. It uses the same network as alpha.4, but the two
versions can disagree about who won.

- Closed several ways for a modified app to take a win it did not earn:
  - revealing your board always beats a claim that you never did
  - a move never counts as earlier than the move it follows, whatever its date
  - no clock runs until both boards are locked in
  - a claim needs the full time limit to have passed, and answering a late move
    gives up the claim
  - sealing the same board again no longer undoes a claim on time
  - winning because the opponent resigned also means opening your board, as they may
    have given up over hits that were denied
- Resigning before you have fired or answered a shot now cancels the game, even if
  both boards are locked in
- "No time limit" is no longer offered, as a losing player could stop answering and
  leave the game without a result. The longest limit is now 7 days per turn
- Alerts are shown only if they come from your opponent, or from the player named
  in the invite
- Hits, misses and reveals are announced from the game's record, so a modified app
  can no longer show you one that did not happen
- Invites are shown once their record has arrived, which can take a few seconds
  longer. Until now an invite could be made up, or name a false time limit
- Play now joins only a game with the usual 2 minutes per turn
- Floods of invites, signals or junk records can no longer slow the app down without limit;
  attaching more than 400 records to a game, or an oversized one, forfeits it
- Updated the development tools with known vulnerabilities

## 1.0.0-alpha.4

- Starts by itself when Game Hub has found you an opponent with Play now
- Practice against the computer, from the lobby or without joining a party.
  Practice games stay out of your match history and rating

## 1.0.0-alpha.3

- Inside Game Hub, finished games are added to the match history of both players

## 1.0.0-alpha.2

- Runs inside Game Hub: the lobby lists the members of your party by name, and
  invites reach them on any page of Game Hub

## 1.0.0-alpha.1

First public alpha.

- Two-player games over Holochain 0.7, with sealed boards and an audit at the end
- Lobby, invites, friends list and game history
- Optional time limit per turn, resigning, and cancelling before the start
- Repeat shots, conflicting answers and mismatched boards forfeit the game
- Desktop installers for Windows, macOS and Linux (not code-signed)
