"""Stack vote: tickets fanned out in one stack are one game, so one price.

The reader reads every price corner on its own, so one blurry or glary corner
in a stack of eight $7 tickets can come out as "$5" and spoil the count. This
module groups the detected corners into stacks and, where a clear majority of
a stack agrees, gives the odd ones out the majority value.

Grouping: two corners belong to the same stack when they sit in the same row
(their boxes overlap vertically by at least ``min_row_overlap`` of the smaller
height) and the horizontal gap between them is at most ``max_gap`` box widths.
Fanned tickets of one game sit about one corner-width apart; the next game in
the row starts after the front ticket's full width, which is much further.

Vote: only stacks of at least ``min_stack`` corners are touched, and only when
the most common value is read at least ``min_votes`` times and covers at least
``min_share`` of ALL the stack's corners. Unread corners count against the
majority, so a couple of reads can't assign a value to many unread tickets. A stack whose reads don't clearly agree is left alone, so a lone ticket
of a different game is not forced to match its neighbours.

Pure Python, no torch: imported by predict.py and covered by tests/.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass

# A box whose value was changed by the vote gets at most this confidence, so
# the labeling page outlines it in red (it flags anything under 0.9) and a
# person glances at it once.
VOTED_CONF_CAP = 0.89


@dataclass(frozen=True)
class VoteSettings:
    """Thresholds for grouping corners into stacks and voting."""

    max_gap: float = 1.5
    min_row_overlap: float = 0.5
    min_stack: int = 3
    min_share: float = 2 / 3
    min_votes: int = 2


def _same_row(a: dict, b: dict, min_overlap: float) -> bool:
    top = max(a["y"], b["y"])
    bottom = min(a["y"] + a["h"], b["y"] + b["h"])
    smaller = min(a["h"], b["h"])
    return smaller > 0 and (bottom - top) >= min_overlap * smaller


def _near(a: dict, b: dict, max_gap: float) -> bool:
    left, right = (a, b) if a["x"] <= b["x"] else (b, a)
    gap = right["x"] - (left["x"] + left["w"])
    width = (a["w"] + b["w"]) / 2
    return gap <= max_gap * width


def group_stacks(boxes: list[dict], settings: VoteSettings | None = None) -> list[list[int]]:
    """Return stacks as lists of box indexes, each sorted left to right.

    Union-find over all pairs: about 100 corners per photo, so O(n^2) is fine.
    """
    s = settings or VoteSettings()
    parent = list(range(len(boxes)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(boxes)):
        for j in range(i + 1, len(boxes)):
            if _same_row(boxes[i], boxes[j], s.min_row_overlap) and _near(boxes[i], boxes[j], s.max_gap):
                parent[find(i)] = find(j)

    stacks: dict[int, list[int]] = {}
    for i in range(len(boxes)):
        stacks.setdefault(find(i), []).append(i)
    return sorted(
        (sorted(members, key=lambda k: boxes[k]["x"]) for members in stacks.values()),
        key=lambda members: (boxes[members[0]]["y"], boxes[members[0]]["x"]),
    )


def stack_vote(boxes: list[dict], settings: VoteSettings | None = None) -> list[dict]:
    """Give minority reads in a clearly agreeing stack the stack's value.

    Changes ``boxes`` in place (``text``, and ``conf`` capped so a person
    double-checks) and returns one record per change:
    ``{"index", "old", "new", "stack_size"}``. Boxes without a value (no
    reader, or an empty read) are filled in too when their stack agrees.
    """
    s = settings or VoteSettings()
    changes = []
    for members in group_stacks(boxes, s):
        if len(members) < s.min_stack:
            continue
        reads = Counter(boxes[i]["text"] for i in members if boxes[i].get("text"))
        if not reads:
            continue
        value, count = reads.most_common(1)[0]
        # Share of the whole stack, unread corners included: two "$7" reads in
        # a stack of eight with six blanks is not a two-thirds majority.
        if count < s.min_votes or count / len(members) < s.min_share:
            continue
        for i in members:
            old = boxes[i].get("text") or ""
            if old == value:
                continue
            boxes[i]["text"] = value
            if "conf" in boxes[i]:
                boxes[i]["conf"] = min(boxes[i]["conf"], VOTED_CONF_CAP)
            changes.append({"index": i, "old": old, "new": value, "stack_size": len(members)})
    return changes
