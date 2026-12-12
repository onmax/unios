"""Summarize the 24B156 diagnostic run. Timestamps are in browser milliseconds."""
import json
import sys
from pathlib import Path


def summarize(run):
    release = next(e["at"] for e in run["inputs"]
                   if e["type"] == "pointerup" and e["trusted"] and e["device"] == "touch")
    first = next(f for f in run["frames"] if f["at"] >= release and f["screen"] != run["source"])
    dest = next(f for f in run["frames"] if f["at"] >= release and f["screen"] == run["target"])
    assert run["passed"] and dest["screen"] == run["final"]
    result = dict(trial=run["trial"], target=run["target"], restored=run["restored"],
                  first_different_ms=round(first["at"] - release, 2),
                  destination_ms=round(dest["at"] - release, 2),
                  snapshot_to_first_commit_ms=None, first_commit_to_first_change_ms=None,
                  first_change_to_destination_ms=round(dest["at"] - first["at"], 3),
                  snapshot_to_destination_ms=None)
    if not run["before"]:
        return result

    # At full clock speed the constant offset must satisfy every round trip.
    probes = run["before"] + run["after"]
    lo = max(p["before"] - p["ticks"] / 1e6 for p in probes)
    hi = min(p["after"] - p["ticks"] / 1e6 for p in probes)
    assert lo <= hi
    def time_since_release(row):
        return row["ticks"] / 1e6 - release

    def bounds(row):
        t = time_since_release(row)
        return [round(t + lo, 3), round(t + hi, 3)]

    def elapsed_to_frame(row, frame):
        delta = frame["at"] - release - time_since_release(row)
        return [round(delta - hi, 3), round(delta - lo, 3)]

    rows = run["rows"]
    socket = next(r for r in rows if r["kind"] == 2 and r["a"] == 2)
    hid = next(r for r in rows if r["kind"] == 3 and r["a"] == 2)
    assert hid["ticks"] >= socket["ticks"]
    # Pinned firmware return PCs in CARenderServerSnapshot and the transaction commit path.
    snapshots = [r for r in rows if r["kind"] == 4 and r["a"] == 40227 and "0x1844c2880" in r["stack"]]
    commits = [r for r in rows if r["kind"] == 4 and r["ticks"] >= hid["ticks"]
               and r["a"] in (40002, 40003) and "0x1842f37c0" in r["stack"]]
    assert len(snapshots) == 1 and commits
    snapshot = snapshots[0]
    received = next(r for r in rows if r["kind"] == 5 and r["serial"] == snapshot["n"])
    assert snapshot["b"] != snapshot["c"] == hid["b"] == received["c"]
    commit = next(r for r in commits if r["ticks"] >= snapshot["ticks"])
    result.update(hid_release_ms=bounds(hid), snapshot_request_ms=bounds(snapshot),
                  snapshot_queue_ms=round((received["ticks"] - snapshot["ticks"])/1e6, 3),
                  first_commit_path_send_ms=bounds(commits[0]),
                  first_commit_path_send_after_snapshot_ms=bounds(commit),
                  snapshot_to_first_commit_ms=round((commit["ticks"] - snapshot["ticks"]) / 1e6, 3),
                  first_commit_to_first_change_ms=elapsed_to_frame(commit, first),
                  snapshot_to_destination_ms=elapsed_to_frame(snapshot, dest))
    return result


if __name__ == "__main__":
    for path in sorted(Path(sys.argv[1]).glob("tap-*.json")):
        print(json.dumps(summarize(json.loads(path.read_text()))))
