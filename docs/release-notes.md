**This is an alpha.** Expect bugs. Please report them under
[Issues](https://github.com/ConorTttttt/salvo/issues).

Salvo is a two-player naval battle game. There is no game server and no computer
opponent: the two players' apps talk to each other, and both can check afterwards
that nobody cheated.

## Install

Both players need this same version.

| System | File |
| --- | --- |
| Windows | `…-setup.exe` |
| macOS, Apple Silicon (M1 or later) | `…-arm64.dmg` |
| macOS, Intel | `…-x64.dmg` |
| Ubuntu or Debian | `…_amd64.deb` |
| Other Linux | `….AppImage` |

The installers are not code-signed yet, so your system will warn you:

* **Windows:** in the "Windows protected your PC" window, choose **More info**, then
  **Run anyway**.
* **macOS:** drag Salvo to Applications, then run this in Terminal before opening it:
  `xattr -r -d com.apple.quarantine /Applications/Salvo.app`
* **Linux:** on Ubuntu 24.04 or later, use the `.deb`. The AppImage needs
  `chmod +x` first.

`SHA256SUMS.txt` lists checksums for all the files.

## Play

1. Both players open Salvo. Setting a password is optional.
2. One player clicks **I'm ready to play**, and the other invites them from the
   **Ready to play** list. Or copy your agent key from the badge at the top right,
   send it to your opponent, and have them paste it under **Opponent agent key**.
3. Pick a time limit before inviting. The default is one day per turn.
4. Place your ships, choose **Lock in board**, and take turns firing.

Finding each other can take a minute or so after opening the app.

## Known issues

* Both players must have the app open for a move to get through.
* A move can take several seconds to reach your opponent.
* Peers find each other through Holochain's public test servers, which can be
  unavailable at times.
* In any game with a time limit, a modified app can still hold back a move until your
  time is up, and then win on time. It cannot take back a game once the fleet has been
  sunk.
* If your computer's clock is wrong by more than a few minutes, you can lose short
  games on time. Keep it set automatically.
* Your ship layout is stored only on your device. If the app's data is deleted
  during a game, you cannot finish that game.
* Games will not carry over to 1.0.

Source code: this repository, at the tag for this release. Licensed under CAL-1.0.
