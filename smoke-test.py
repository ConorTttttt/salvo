#!/usr/bin/env python3
"""
End-to-end smoke test: two sandboxed conductors play a complete game.

Unlike the sweettest suite, which drives the zomes in-process, this talks to
two real `hc sandbox` conductors over their admin interfaces - the same path a
deployed app takes. It plays until one fleet is sunk, reveals both boards, and
checks that `verify_game` finds the game clean.

Usage:
    ./smoke-test.sh          # wrapper that starts the conductors first
"""

import hashlib
import json
import os
import subprocess
import sys

HC = os.environ.get("HC_BIN", "hc")
APP_ID = "battleship"
ZOME = "battleship"
PORTS = {"alice": 9100, "bob": 9101}

FLEET_TAGS = {"carrier": 0, "battleship": 1, "cruiser": 2, "submarine": 3, "destroyer": 4}
FLEET_SIZES = {"carrier": 5, "battleship": 4, "cruiser": 3, "submarine": 3, "destroyer": 2}


def call(who, fn, payload):
    """Make a zome call and return the decoded JSON result."""
    proc = subprocess.run(
        [HC, "sandbox", "zome-call", "--piped", "-r", str(PORTS[who]),
         APP_ID, DNA, ZOME, fn, json.dumps(payload)],
        input="\n", capture_output=True, text=True,
    )
    out = proc.stdout.strip().splitlines()
    if proc.returncode != 0 or not out:
        raise RuntimeError(f"{who}.{fn} failed:\n{proc.stdout}\n{proc.stderr}")
    # The result is the last line; earlier lines are progress chatter.
    last = out[-1]
    if last.startswith("Error"):
        raise RuntimeError(f"{who}.{fn} refused: {last}")
    return json.loads(last)


def try_call(who, fn, payload):
    """Like `call`, but returns None instead of raising."""
    try:
        return call(who, fn, payload)
    except Exception:
        return None


def fleet(base_col):
    """A legal fleet packed against one edge, on even rows."""
    return [
        {"shipType": "carrier", "row": 0, "col": base_col, "horizontal": True},
        {"shipType": "battleship", "row": 2, "col": base_col, "horizontal": True},
        {"shipType": "cruiser", "row": 4, "col": base_col, "horizontal": True},
        {"shipType": "submarine", "row": 6, "col": base_col, "horizontal": True},
        {"shipType": "destroyer", "row": 8, "col": base_col, "horizontal": True},
    ]


def cells(ship):
    size = FLEET_SIZES[ship["shipType"]]
    return [
        (ship["row"], ship["col"] + s) if ship["horizontal"] else (ship["row"] + s, ship["col"])
        for s in range(size)
    ]


def coord(row, col):
    return f"{chr(65 + row)}{col}"


def board_hash(ships, salt):
    """Must match `compute_board_hash` in the integrity zome exactly."""
    pre = bytearray()
    for ship in sorted(ships, key=lambda s: FLEET_TAGS[s["shipType"]]):
        pre += bytes([FLEET_TAGS[ship["shipType"]], ship["row"], ship["col"],
                      1 if ship["horizontal"] else 0])
    pre += salt
    return list(hashlib.sha256(bytes(pre)).digest())


def main():
    global DNA
    cells_json = subprocess.run(
        [HC, "sandbox", "--piped", "call", "-r", str(PORTS["alice"]), "list-cells"],
        input="\n", capture_output=True, text=True,
    ).stdout.strip().splitlines()[-1]
    DNA = json.loads(cells_json)[0]["dna_hash"]

    bob_cells = subprocess.run(
        [HC, "sandbox", "--piped", "call", "-r", str(PORTS["bob"]), "list-cells"],
        input="\n", capture_output=True, text=True,
    ).stdout.strip().splitlines()[-1]
    bob_key = json.loads(bob_cells)[0]["agent_pub_key"]

    alice_fleet, bob_fleet = fleet(5), fleet(0)
    alice_salt, bob_salt = bytes([1] * 32), bytes([2] * 32)

    print(f"dna   {DNA}")
    print(f"bob   {bob_key}")

    print("\n[setup]")
    game = call("alice", "create_game_invite", bob_key)
    print(f"  game created")
    call("bob", "accept_invite", game)
    print("  bob accepted")

    call("alice", "commit_board", {"gameHash": game, "boardHash": board_hash(alice_fleet, alice_salt)})
    call("bob", "commit_board", {"gameHash": game, "boardHash": board_hash(bob_fleet, bob_salt)})
    print("  both boards committed")

    state = call("alice", "get_game_state", game)
    assert state["status"] == "inProgress", state["status"]
    print(f"  status: {state['status']}")

    # Alice knows where Bob's fleet is and sinks all 17 cells. Bob fires into
    # rows B and D, which Alice's fleet never occupies, so all his shots miss.
    alice_targets = [coord(r, c) for s in bob_fleet for (r, c) in cells(s)]
    bob_targets = [f"B{c}" for c in range(10)] + [f"D{c}" for c in range(10)]

    print(f"\n[play] {len(alice_targets)} cells to sink")
    for i, target in enumerate(alice_targets):
        shot = call("alice", "fire_shot", {"gameHash": game, "coordinate": target})
        call("bob", "answer_shot_with_board", {"shotHash": shot, "ships": bob_fleet})

        state = call("alice", "get_game_state", game)
        if state["winner"] is not None:
            print(f"  turn {2 * i}: {target} -> fleet sunk")
            break
        shot = call("bob", "fire_shot", {"gameHash": game, "coordinate": bob_targets[i]})
        call("alice", "answer_shot_with_board", {"shotHash": shot, "ships": alice_fleet})
        print(f"  turn {2 * i}: alice {target} hit / bob {bob_targets[i]} miss")

    state = call("bob", "get_game_state", game)
    assert state["status"] == "reveal", state["status"]
    assert len(state["hostShots"]) == 17, len(state["hostShots"])
    assert all(s["hit"] is True for s in state["hostShots"])
    assert all(s["hit"] is False for s in state["guestShots"])
    print(f"  winner: host (alice), status {state['status']}")

    print("\n[reveal]")
    call("alice", "reveal_board", {"gameHash": game, "ships": alice_fleet, "salt": list(alice_salt)})
    call("bob", "reveal_board", {"gameHash": game, "ships": bob_fleet, "salt": list(bob_salt)})
    state = call("alice", "get_game_state", game)
    assert state["status"] == "complete", state["status"]
    print(f"  both revealed, status {state['status']}")

    print("\n[verify]")
    failures = 0
    for who in ("alice", "bob"):
        v = call(who, "verify_game", game)
        ok = v["verified"]
        print(f"  {who}: verified={ok} "
              f"host(commit={v['host']['commitmentMatches']}, answers={v['host']['answersMatchBoard']}) "
              f"guest(commit={v['guest']['commitmentMatches']}, answers={v['guest']['answersMatchBoard']})")
        if not ok:
            failures += 1
            print(f"    host discrepancies:  {v['host']['discrepancies']}")
            print(f"    guest discrepancies: {v['guest']['discrepancies']}")

    # Both fleets should now be readable, which they were not before the reveal.
    reveals = call("alice", "get_reveals", game)
    print(f"  reveals fetched: {len(reveals)}, "
          f"commitments match: {[r['commitmentMatches'] for r in reveals]}")
    if len(reveals) != 2 or not all(r["commitmentMatches"] for r in reveals):
        failures += 1

    print("\nSMOKE TEST " + ("PASSED" if failures == 0 else "FAILED"))
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
