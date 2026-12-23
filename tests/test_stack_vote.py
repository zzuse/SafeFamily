"""Tests for the lotto stack vote (scripts/lotto/stack_vote.py)."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts" / "lotto"))

from stack_vote import (
    VOTED_CONF_CAP,
    VoteSettings,
    group_stacks,
    stack_vote,
)

W, H = 0.05, 0.035  # one price corner, as a fraction of the photo
STEP = 0.06  # fanned tickets of one game: next corner about one width along
FRONT = 0.35  # the front ticket of a stack is much wider than its corner


def fan(texts, *, x0=0.02, y=0.1, jitter=0.0, conf=0.95):
    """Corners of one fanned stack, left to right."""
    return [
        {
            "x": x0 + i * STEP,
            "y": y + (jitter if i % 2 else -jitter),
            "w": W,
            "h": H,
            "text": text,
            "conf": conf,
        }
        for i, text in enumerate(texts)
    ]


def next_x(stack):
    """Where the next game in the same row starts: after the front ticket."""
    return stack[-1]["x"] + FRONT


def test_fixes_a_minority_misread_and_flags_it_for_review():
    boxes = fan(["7", "7", "7", "5", "7", "7", "7", "7"])
    changes = stack_vote(boxes)
    assert [b["text"] for b in boxes] == ["7"] * 8
    assert changes == [{"index": 3, "old": "5", "new": "7", "stack_size": 8}]
    assert boxes[3]["conf"] == VOTED_CONF_CAP
    assert boxes[0]["conf"] == 0.95  # untouched boxes keep their confidence


def test_two_games_in_one_row_stay_separate():
    sevens = fan(["7"] * 5)
    fives = fan(["5", "5", "5", "5"], x0=next_x(sevens))
    boxes = sevens + fives
    assert group_stacks(boxes) == [list(range(5)), list(range(5, 9))]
    assert stack_vote(boxes) == []
    assert [b["text"] for b in boxes] == ["7"] * 5 + ["5"] * 4


def test_each_game_in_a_row_votes_on_its_own():
    sevens = fan(["7", "7", "3", "7"])
    fours = fan(["4", "5", "4", "4", "4"], x0=next_x(sevens))
    boxes = sevens + fours
    changes = stack_vote(boxes)
    assert [(c["old"], c["new"]) for c in changes] == [("3", "7"), ("5", "4")]


def test_rows_do_not_merge():
    top = fan(["10", "10", "10"], y=0.10)
    bottom = fan(["20", "20", "20"], y=0.10 + H * 1.6)  # next row, overlapping fan
    boxes = top + bottom
    assert len(group_stacks(boxes)) == 2
    assert stack_vote(boxes) == []


def test_slightly_crooked_stack_still_groups():
    boxes = fan(["3", "3", "3", "3", "4"], jitter=H * 0.2)
    assert len(group_stacks(boxes)) == 1
    assert [c["new"] for c in stack_vote(boxes)] == ["3"]


@pytest.mark.parametrize(
    "texts",
    [
        ["3", "3", "4", "4"],  # no clear majority: two games side by side, or a real mix
        ["5", "7"],  # too small to vote
        ["5", "5"],  # agrees already
        ["7", "", "", ""],  # a single read is not a majority
        ["", "", ""],  # nothing to vote with
        ["7", "7", "", "", "", "", "", ""],  # two reads can't decide six unread corners
        ["7", "7", "5", "", ""],  # 2 of 5 is not two thirds of the stack
    ],
)
def test_leaves_unclear_stacks_alone(texts):
    boxes = fan(texts)
    before = [dict(b) for b in boxes]
    assert stack_vote(boxes) == []
    assert boxes == before


def test_two_thirds_is_enough():
    boxes = fan(["50", "50", "5"])
    assert [c["new"] for c in stack_vote(boxes)] == ["50"]


def test_fills_unread_corners_of_an_agreeing_stack():
    boxes = fan(["2", "2", "", "2"])
    changes = stack_vote(boxes)
    assert changes == [{"index": 2, "old": "", "new": "2", "stack_size": 4}]


def test_settings_are_respected():
    boxes = fan(["7", "7", "5"])
    assert stack_vote([dict(b) for b in boxes], VoteSettings(min_stack=4)) == []
    assert stack_vote([dict(b) for b in boxes], VoteSettings(min_share=0.9)) == []
    spread = fan(["7", "7", "5"])
    for i, box in enumerate(spread):
        box["x"] = 0.02 + i * (W + 2 * W)  # gaps of two widths
    assert len(group_stacks(spread)) == 3
    assert len(group_stacks(spread, VoteSettings(max_gap=2.5))) == 1


def test_boxes_without_conf_and_empty_input():
    boxes = fan(["7", "7", "5"])
    for box in boxes:
        del box["conf"]
    stack_vote(boxes)
    assert "conf" not in boxes[2]
    assert boxes[2]["text"] == "7"
    assert stack_vote([]) == []
    assert group_stacks([]) == []
