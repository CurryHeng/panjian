import cv2
import numpy as np
import pytest

from app.motion import motion_score


def scene(height, offset=0):
    field = np.random.default_rng(7).integers(25, 110, (416, 416), dtype=np.uint8)
    x = 180 + offset
    box = (x, 240-height, x+height//2, 240)
    field[box[1]:box[3], box[0]:box[2]] = 200
    return field, [box]


def test_fast_pan_keeps_stationary_player_quiet_and_running_player_active():
    previous, boxes = scene(80)
    def pan(offset):
        frame, current = scene(80, offset)
        moved = cv2.warpAffine(frame, np.float32([[1, 0, 60], [0, 1, 8]]), (416, 416))
        shifted = [(x+60, y+8, r+60, b+8) for x, y, r, b in current]
        return motion_score(previous, moved, boxes, shifted)
    assert pan(0) < 1
    assert pan(15) > 5


def test_equal_body_relative_motion_has_similar_score_at_two_distances():
    def score(height):
        previous, boxes = scene(height)
        current, moved = scene(height, height//5)
        return motion_score(previous, current, boxes, moved)
    assert score(40) == pytest.approx(score(100), rel=0.2)
    assert score(40) > 5


def test_missing_players_or_featureless_background():
    flat = np.zeros((416, 416), dtype=np.uint8)
    assert motion_score(flat, flat, [], []) == 0
    assert motion_score(flat, flat, [], [(0, 0, 12, 22)]) == 0
