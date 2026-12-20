"""Benchmark initial candidate selection on local 2 fps video samples."""
import argparse
import hashlib
import json
from pathlib import Path
from time import perf_counter

import cv2
import numpy as np
import onnxruntime as ort

from app.highlights import frame_scores, plan_from_scores
from app.media import probe
from app.catch_search import PoseDetector, alternate_scores, budget_windows, letterbox


MODEL_FILES = {
    'nanodet': 'nanodet.onnx',
    'yolox': 'yolox_tiny.onnx',
    'rtmdet': 'rtmdet-tiny-coco.onnx',
    'mediapipe': 'pose_landmarker_full.task',
}


class ObjectDetector:
    def __init__(self, name, path):
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        self.session = ort.InferenceSession(str(path), options, providers=['CPUExecutionProvider'])
        self.input = self.session.get_inputs()[0].name
        self.name = name
        if name == 'yolox':
            levels = [np.indices((416 // stride, 416 // stride))[::-1].reshape(2, -1).T for stride in (8, 16, 32)]
            self.grid = np.concatenate(levels)
            self.strides = np.repeat((8, 16, 32), [len(grid) for grid in levels])[:, None]

    def detect(self, frame):
        if self.name == 'yolox':
            image, transform = letterbox(frame, 416, fill=114)
            predictions, = self.session.run(None, {self.input: image.transpose(2, 0, 1)[None].astype(np.float32)})
            predictions = predictions[0]
            scores = predictions[:, 4] * predictions[:, 5]
            mask = scores >= 0.35
            rows = predictions[mask, :4].copy()
            rows[:, :2] = (rows[:, :2] + self.grid[mask]) * self.strides[mask]
            rows[:, 2:] = np.exp(rows[:, 2:]) * self.strides[mask]
            confidence = scores[mask]
            rows[:, :2] -= rows[:, 2:] / 2
            kept = cv2.dnn.NMSBoxes(rows.tolist(), confidence.tolist(), 0.34999, 0.45)
            rows[:, 2:] += rows[:, :2]
            boxes = rows[np.ravel(kept).astype(int)]
        else:
            image, transform = letterbox(frame, 640, fill=114)
            normalized = (image.astype(np.float32) - np.float32([103.53, 116.28, 123.675])) / np.float32(
                [57.375, 57.12, 58.395])
            detections, labels = self.session.run(None, {self.input: normalized.transpose(2, 0, 1)[None]})
            mask = labels[0] == 0
            scores = detections[0, mask, 4]
            boxes = detections[0, mask, :4][scores >= 0.35]
        scale, x, y = transform
        return float(max(scores, default=0)), (boxes - [x, y, x, y]) / scale


def run_model(name, weights, sources, output):
    model_path = (Path(__file__).resolve().parents[1] / 'app' / 'models' / MODEL_FILES[name]
                  if name == 'nanodet' else weights / MODEL_FILES[name])
    rows = []
    detector = None
    if name != 'nanodet':
        detector = PoseDetector(model_path) if name == 'mediapipe' else ObjectDetector(name, model_path)
    try:
        for source in sources:
            duration = probe(source)['duration']
            start = perf_counter()
            if detector is None:
                scores, people = frame_scores(source), None
            else:
                scores, people = alternate_scores(source, detector)
            elapsed = perf_counter() - start
            windows = plan_from_scores(scores, duration, backtrack_enabled=False)['candidates']
            rows.append(dict(source=source.name, duration_seconds=duration, elapsed_seconds=round(elapsed, 3),
                             frames=len(scores), person_frames=sum(p >= 0.35 for p, _, _ in scores),
                             candidates=windows, fixed_budget_candidates=budget_windows(scores, duration),
                             scores=scores, people=people))
            print(name, source.name, round(elapsed, 2), windows, flush=True)
    finally:
        if name == 'mediapipe':
            detector.model.close()
    with model_path.open('rb') as weights_file:
        checksum = hashlib.file_digest(weights_file, 'sha256').hexdigest()
    result = dict(model=name, weights_bytes=model_path.stat().st_size, weights_sha256=checksum, sources=rows)
    (output / f'{name}.json').write_text(json.dumps(result, indent=2), encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sources', nargs='+', type=Path)
    parser.add_argument('--weights', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--models', nargs='+', choices=MODEL_FILES, default=list(MODEL_FILES))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    for name in args.models:
        run_model(name, args.weights, args.sources, args.output)
