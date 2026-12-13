"""Player-scale frame differences after compensating for camera movement."""
import cv2
import numpy as np


def player_boxes(outputs, size=416):
    """Decode NanoDet distance distributions in the padded detector image."""
    boxes, scores = [], []
    classes = [out for out in outputs if out.shape[-1] == 80]
    regression = {out.shape[1]: out[0] for out in outputs if out.shape[-1] == 32}
    for level in classes:
        confidence = level[0, :, 0]
        indices = np.flatnonzero(confidence >= 0.35)
        if not len(indices):
            continue
        grid = int(np.sqrt(len(confidence)))
        stride = size / grid
        logits = regression[len(confidence)][indices].reshape(-1, 4, 8)
        weights = np.exp(logits - logits.max(axis=2, keepdims=True))
        distances = (weights @ np.arange(8)) / weights.sum(axis=2) * stride
        for i, (left, top, right, bottom) in zip(indices, distances):
            x = (i % grid + 0.5) * stride - 0.5
            y = (i // grid + 0.5) * stride - 0.5
            x1, y1 = max(0, round(x-left)), max(0, round(y-top))
            x2, y2 = min(size, round(x+right)), min(size, round(y+bottom))
            if x2-x1 >= 3 and y2-y1 >= 8:
                boxes.append([x1, y1, x2-x1, y2-y1])
                scores.append(float(confidence[i]))
    if not boxes:
        return []
    kept = cv2.dnn.NMSBoxes(boxes, scores, 0.34, 0.45)
    return [(x, y, x+w, y+h) for x, y, w, h in (boxes[i] for i in np.ravel(kept))]


def _background(frame, boxes):
    mask = np.full_like(frame, 255)
    for x, y, right, bottom in boxes:
        mask[max(0, y-4):bottom+4, max(0, x-4):right+4] = 0
    return mask


def camera_transform(previous, current, previous_mask, current_mask):
    """Fit the dominant translation, rotation and zoom on unmasked scenery."""
    orb = cv2.ORB_create(nfeatures=800, fastThreshold=10)
    a, da = orb.detectAndCompute(previous, previous_mask)
    b, db = orb.detectAndCompute(current, current_mask)
    if min(len(a), len(b)) >= 8:
        matches = cv2.BFMatcher(cv2.NORM_HAMMING).knnMatch(da, db, k=2)
        good = [m for m, n in matches if m.distance < 0.78 * n.distance]
        if len(good) >= 8:
            matrix = _fit(np.float32([a[m.queryIdx].pt for m in good]),
                          np.float32([b[m.trainIdx].pt for m in good]))
            if matrix is not None:
                return matrix

    # Track weaker field corners in both directions in low-contrast scenes.
    points = cv2.goodFeaturesToTrack(previous, 200, 0.01, 8, mask=previous_mask)
    if points is None or len(points) < 8:
        return None
    tracked, forward, _ = cv2.calcOpticalFlowPyrLK(previous, current, points, None)
    back, reverse, _ = cv2.calcOpticalFlowPyrLK(current, previous, tracked, None)
    ok = (forward & reverse).ravel().astype(bool)
    ok &= np.linalg.norm((back - points).reshape(-1, 2), axis=1) < 1
    x, y = np.rint(tracked.reshape(-1, 2)).astype(int).T
    h, w = current.shape
    ok &= (x >= 0) & (x < w) & (y >= 0) & (y < h)
    ok[ok] = current_mask[y[ok], x[ok]] > 0
    if ok.sum() < 8:
        return None
    return _fit(points[ok, 0], tracked[ok, 0])


def _fit(src, dst):
    matrix, inliers = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC,
                                                 ransacReprojThreshold=2.5)
    if matrix is None or inliers.sum() < max(8, len(src) * 0.5):
        return None
    if not 0.75 <= np.linalg.norm(matrix[:, 0]) <= 1.33:
        return None
    return matrix


def motion_score(previous, current, previous_boxes, boxes):
    if not boxes:
        return 0.0
    mask = _background(current, boxes)
    matrix = camera_transform(previous, current, _background(previous, previous_boxes), mask)
    if matrix is None:
        aligned = previous
        valid = np.ones_like(current, dtype=bool)
    else:
        size = current.shape[::-1]
        aligned = cv2.warpAffine(previous, matrix, size)
        valid = cv2.warpAffine(np.ones_like(previous), matrix, size,
                               flags=cv2.INTER_NEAREST).astype(bool)
    diff = cv2.absdiff(current, aligned)
    # Ignore padding and newly exposed borders. Subtract residual background
    # change (parallax, exposure shifts or an uncertain camera estimate).
    background = diff[valid & (mask > 0) & (current > 0)]
    baseline = float(np.mean(background)) if background.size else 0
    scores = []
    for x, y, right, bottom in boxes:
        region = valid[y:bottom, x:right]
        if region.mean() < 0.6:
            continue
        # A mean per detected body area gives similar weight to a small distant
        # player and a large nearby player moving the same fraction of a body.
        local = diff[y:bottom, x:right][region]
        scores.append(max(0.0, float(local.mean()) - baseline))
    if not scores:
        return 0.0
    # Local differences are larger than whole-frame averages. Keep headroom
    # below the existing 30-point saturation and 12-point transition thresholds.
    score = 0.30 * float(np.mean(sorted(scores, reverse=True)[:3]))
    return score if matrix is not None else min(10.0, score * 0.5)
