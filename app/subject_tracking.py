"""Corroborate an external subject box using consecutive local person detections."""


def _iou(first, second):
    left, top, right, bottom = first
    x1, y1, x2, y2 = second
    intersection = max(0, min(right, x2) - max(left, x1)) * max(0, min(bottom, y2) - max(top, y1))
    area = (right - left) * (bottom - top) + (x2 - x1) * (y2 - y1) - intersection
    return intersection / area if area > 0 else 0


def _unique_match(box, players, threshold):
    matches = sorted(((_iou(box, player), player) for player in players), reverse=True)
    if not matches or matches[0][0] < threshold:
        return None, 'no_match'
    if len(matches) > 1 and matches[0][0] - matches[1][0] < 0.12:
        return None, 'ambiguous'
    return matches[0][1], None


def validate_subject(observations, canvas, contact_ms, subject_box):
    """Return a locally measured box only when the match persists on both sides."""
    if not observations or not canvas:
        return dict(status='missing_local_detections')
    width, height = canvas
    local_index = min(range(len(observations)), key=lambda i: abs(observations[i]['source_ms'] - contact_ms))
    center = observations[local_index]
    if abs(center['source_ms'] - contact_ms) > 60:
        return dict(status='missing_contact_frame')
    proposed = [value * scale for value, scale in zip(subject_box, (width, height, width, height))]
    seed, error = _unique_match(proposed, center['players'], 0.30)
    if error:
        return dict(status='api_box_' + error)

    if local_index < 2 or local_index + 2 >= len(observations):
        return dict(status='insufficient_track_context')
    for step in (-1, 1):
        previous_box, previous_ms = seed, center['source_ms']
        for distance in (1, 2):
            row = observations[local_index + step * distance]
            if not 0 < abs(row['source_ms'] - previous_ms) <= 120:
                return dict(status='insufficient_track_context')
            tracked, error = _unique_match(previous_box, row['players'], 0.25)
            if error:
                return dict(status='track_' + error)
            previous_box, previous_ms = tracked, row['source_ms']
    normalized = [value / scale for value, scale in zip(seed, (width, height, width, height))]
    return dict(status='matched', local_frame_ms=center['source_ms'], matched_frames=5,
                subject_box=normalized)
