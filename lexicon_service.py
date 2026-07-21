"""Real SignSuisse lexicon lookup and browser-ready pose conversion."""

from __future__ import annotations

import csv
import math
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from spoken_to_signed.bin import _text_to_gloss
from spoken_to_signed.gloss_to_pose.concatenate import concatenate_poses
from spoken_to_signed.gloss_to_pose.lookup.lookup import PoseLookup


@dataclass(frozen=True)
class LexiconMatch:
    words: str
    gloss: str
    row: dict[str, Any]
    token_count: int


class SignSuisseLexicon:
    """Thread-safe wrapper around the official pipeline's pose lookup."""

    def __init__(self, directory: Path):
        self.directory = directory
        self.index_path = directory / "index.csv"
        with self.index_path.open(encoding="utf-8", newline="") as handle:
            rows = list(csv.DictReader(handle))
        for row in rows:
            # SignSuisse leaves optional numeric fields blank. The upstream
            # lookup requires integers, so normalize without modifying source data.
            row["start"] = str(int(float(row.get("start") or 0)))
            row["end"] = str(int(float(row.get("end") or 0)))
            row["priority"] = str(int(float(row.get("priority") or 0)))
        self.rows = rows
        self.lookup = PoseLookup(rows=rows, directory=str(directory))
        self.lock = threading.RLock()
        stat = self.index_path.stat()
        self.version = f"signsuisse-{len(rows)}-{stat.st_size}-{int(stat.st_mtime)}"

    def _find_longest(self, pairs: list[tuple[str, str]], start: int, source: str, target: str) -> LexiconMatch | None:
        words_index = self.lookup.words_index.get(source, {}).get(target, {})
        gloss_index = self.lookup.glosses_index.get(source, {}).get(target, {})
        for length in range(min(6, len(pairs) - start), 0, -1):
            span = pairs[start : start + length]
            if any(not re.search(r"\w", word, re.UNICODE) for word, _ in span):
                continue
            words = " ".join(word for word, _ in span).lower()
            gloss = " ".join(lemma for _, lemma in span).lower()
            candidates = words_index.get(words) or gloss_index.get(words) or gloss_index.get(gloss)
            if candidates:
                row = self.lookup.get_best_row(candidates, words)
                return LexiconMatch(words=words, gloss=row["term"], row=row, token_count=length)
        return None

    def translate(self, text: str, source: str, target: str) -> dict[str, Any]:
        sentences = _text_to_gloss(text, source, "simple")
        pairs = [pair for sentence in sentences for pair in sentence]
        matches: list[LexiconMatch] = []
        unsupported: list[str] = []
        index = 0
        while index < len(pairs):
            word, _lemma = pairs[index]
            if not re.search(r"\w", word, re.UNICODE):
                index += 1
                continue
            match = self._find_longest(pairs, index, source, target)
            if match:
                matches.append(match)
                index += match.token_count
            else:
                unsupported.append(word)
                index += 1
        if not matches:
            raise LookupError(f"No SignSuisse poses match {source} → {target} for this text")

        with self.lock:
            poses = [self.lookup.get_pose(match.row) for match in matches]
            pose = concatenate_poses(poses)
        labels = [match.gloss.upper() for match in matches]
        motion = pose_to_canonical_motion(pose, labels)
        return {
            "glosses": labels,
            "unsupported": list(dict.fromkeys(unsupported)),
            "motion": motion,
            "source_files": [match.row["path"] for match in matches],
            "lexicon_version": self.version,
        }


def _point_index(pose, component: str, point: str) -> int | None:
    try:
        return pose.header._get_point_index(component, point)
    except (KeyError, ValueError, IndexError):
        return None


HAND_CHAINS = ((0, 1, 2, 3, 4), (0, 5, 6, 7, 8), (0, 9, 10, 11, 12), (0, 13, 14, 15, 16), (0, 17, 18, 19, 20))
RAW_FACE_POINTS = tuple(dict.fromkeys((
    "10", "338", "297", "332", "284", "251", "389", "356", "454", "323", "361", "288", "397", "365", "379", "378", "400", "377", "152", "148", "176", "149", "150", "136", "172", "58", "132", "93", "234", "127", "162", "21", "54", "103", "67", "109",
    "33", "160", "158", "133", "153", "144", "362", "385", "387", "263", "373", "380",
    "61", "146", "91", "181", "84", "17", "314", "405", "321", "375", "291", "308", "324", "318", "402", "317", "14", "87", "178", "88", "95",
)))


def _smooth_point(current: np.ndarray, previous: np.ndarray, point_confidence: float) -> np.ndarray:
    speed = float(np.linalg.norm(current - previous))
    alpha = float(np.clip((0.3 + min(0.5, speed * 1.8)) * (0.45 + 0.55 * point_confidence), 0.18, 0.82))
    return previous + (current - previous) * alpha


def _soft_torso_contact(point: np.ndarray) -> np.ndarray:
    output = point.copy()
    if 0.62 <= output[1] <= 1.64 and abs(output[0]) <= 0.43:
        contact_depth = 0.09 + 0.055 * (1 - abs(output[0]) / 0.43)
        output[2] = max(output[2], contact_depth)
    return output


def _neutral_hand(wrist: np.ndarray, side: float) -> np.ndarray:
    """Return a small, non-degenerate open hand anchored to ``wrist``.

    SignSuisse legitimately omits hand landmarks while a hand is relaxed or
    occluded.  A repeated wrist point is not a safe fallback: it has no palm
    basis, so the hand skeleton disappears.  This neutral shape keeps every
    frame visible until measured landmarks are available.
    """
    wrist = np.asarray(wrist, dtype=float)
    points = np.tile(wrist, (21, 1))
    points[1:5] = wrist + np.asarray([
        [-side * 0.030, -0.022, 0.010],
        [-side * 0.055, -0.045, 0.016],
        [-side * 0.078, -0.069, 0.019],
        [-side * 0.096, -0.091, 0.020],
    ])
    # Index through pinky.  The MCP offsets make a stable palm plane and the
    # slightly different lengths avoid the artificial "all fingers equal" look.
    finger_specs = (
        (5, -side * 0.036, 0.172),
        (9, -side * 0.012, 0.188),
        (13, side * 0.014, 0.178),
        (17, side * 0.038, 0.150),
    )
    for start, x_offset, length in finger_specs:
        for joint in range(4):
            progress = (joint + 1) / 4
            points[start + joint] = wrist + np.asarray([
                x_offset * (0.72 + 0.28 * progress),
                -0.044 - length * progress,
                0.004 * math.sin(progress * math.pi),
            ])
    return points


def _finger_articulation(hand: np.ndarray, fallback_joints: list[list[float]], fallback_spreads: list[float]) -> tuple[list[list[float]], list[float]]:
    joints: list[list[float]] = []
    for finger_index, chain in enumerate(HAND_CHAINS):
        rotations: list[float] = []
        for joint in range(1, 4):
            first = hand[chain[joint - 1]] - hand[chain[joint]]
            second = hand[chain[joint + 1]] - hand[chain[joint]]
            denominator = np.linalg.norm(first) * np.linalg.norm(second)
            if denominator < 1e-6:
                rotations.append(fallback_joints[finger_index][joint - 1])
                continue
            angle = math.acos(float(np.clip(np.dot(first, second) / denominator, -1, 1)))
            rotations.append(float(np.clip(1 - angle / math.pi, 0, 0.96)))
        joints.append(rotations)

    wrist, middle = hand[0], hand[9] - hand[0]
    middle_length = np.linalg.norm(middle[:2])
    spreads = fallback_spreads.copy()
    if middle_length > 1e-5:
        middle_2d = middle[:2] / middle_length
        for finger_index, mcp_index in enumerate((1, 5, 9, 13, 17)):
            direction = hand[mcp_index][:2] - wrist[:2]
            length = np.linalg.norm(direction)
            if length < 1e-5:
                continue
            direction /= length
            signed_angle = math.atan2(middle_2d[0] * direction[1] - middle_2d[1] * direction[0], np.dot(middle_2d, direction))
            spreads[finger_index] = float(np.clip(signed_angle * 0.32, -0.38, 0.38))
    return joints, spreads


def pose_to_canonical_motion(pose, labels: list[str]) -> dict[str, Any]:
    data = np.ma.filled(pose.body.data, np.nan)[:, 0].astype(float)
    confidence = np.asarray(pose.body.confidence)[:, 0].astype(float)
    fps = float(pose.body.fps or 24)
    frame_count = len(data)
    indices = {
        name: _point_index(pose, "POSE_LANDMARKS", name)
        for name in ("LEFT_SHOULDER", "RIGHT_SHOULDER", "LEFT_ELBOW", "RIGHT_ELBOW", "LEFT_WRIST", "RIGHT_WRIST", "LEFT_HIP", "RIGHT_HIP")
    }
    if any(index is None for index in indices.values()):
        raise ValueError("Pose is missing required shoulder, elbow, or wrist landmarks")

    wrist_depths = []
    for frame in range(frame_count):
        shoulder_depth = float(np.nanmean([data[frame, indices["LEFT_SHOULDER"], 2], data[frame, indices["RIGHT_SHOULDER"], 2]]))
        for name in ("LEFT_WRIST", "RIGHT_WRIST"):
            index = indices[name]
            if confidence[frame, index] > 0.1 and np.isfinite(data[frame, index, 2]):
                wrist_depths.append(shoulder_depth - float(data[frame, index, 2]))
    depth_span = float(np.percentile(wrist_depths, 95) - np.percentile(wrist_depths, 5)) if wrist_depths else 1.0
    depth_scale = float(np.clip(0.32 / max(0.5, depth_span), 0.08, 0.28))

    neutral_left = np.array([0.42, 1.15, 0.1])
    neutral_right = np.array([-0.42, 1.15, 0.1])
    previous = {
        "left": np.array([0.42, 1.15, 0.08]), "right": np.array([-0.42, 1.15, 0.08]),
        "left_elbow": np.array([0.52, 1.34, 0.0]), "right_elbow": np.array([-0.52, 1.34, 0.0]),
        "left_hand": _neutral_hand(neutral_left, 1.0), "right_hand": _neutral_hand(neutral_right, -1.0),
        "left_joints": [[0.12] * 3 for _ in range(5)], "right_joints": [[0.12] * 3 for _ in range(5)],
        "left_spreads": [0.0] * 5, "right_spreads": [0.0] * 5,
    }
    keyframes: list[dict[str, Any]] = []
    for frame in range(frame_count):
        left_shoulder, right_shoulder = data[frame, indices["LEFT_SHOULDER"]], data[frame, indices["RIGHT_SHOULDER"]]
        centre = (left_shoulder + right_shoulder) / 2
        shoulder_width = max(20.0, float(np.linalg.norm(left_shoulder[:2] - right_shoulder[:2])))
        shoulder_z = float(centre[2])
        x_axis = (left_shoulder[:2] - right_shoulder[:2]) / shoulder_width
        left_hip, right_hip = data[frame, indices["LEFT_HIP"]], data[frame, indices["RIGHT_HIP"]]
        hip_centre = (left_hip + right_hip) / 2
        down = hip_centre[:2] - centre[:2]
        down -= x_axis * np.dot(down, x_axis)
        if np.linalg.norm(down) < 1e-5:
            down = np.array([-x_axis[1], x_axis[0]])
        y_axis = down / max(1e-5, np.linalg.norm(down))
        if y_axis[1] < 0:
            y_axis *= -1

        def convert(raw: np.ndarray, contact: bool = False) -> np.ndarray:
            delta = raw[:2] - centre[:2]
            converted = np.array([
                np.clip(np.dot(delta, x_axis) / shoulder_width * 0.76, -1.02, 1.02),
                np.clip(1.55 - np.dot(delta, y_axis) / shoulder_width * 0.70, 0.34, 1.95),
                np.clip((shoulder_z - raw[2]) * depth_scale, -0.3, 0.52),
            ])
            return _soft_torso_contact(converted) if contact else converted

        def canonical_point(point_name: str, fallback_key: str) -> np.ndarray:
            point_index = indices[point_name]
            raw = data[frame, point_index]
            if confidence[frame, point_index] < 0.08 or not np.all(np.isfinite(raw)):
                return previous[fallback_key]
            converted = convert(raw, contact="WRIST" in point_name)
            smoothed = _smooth_point(converted, previous[fallback_key], float(confidence[frame, point_index]))
            previous[fallback_key] = smoothed
            return smoothed

        def canonical_hand(component: str, fallback_key: str, wrist: np.ndarray) -> tuple[np.ndarray, float]:
            fallback = previous[fallback_key]
            fallback_offsets = fallback - fallback[0]
            points = []
            point_confidences = []
            component_points = next(item.points for item in pose.header.components if item.name == component)
            for local_index, point_name in enumerate(component_points):
                global_index = _point_index(pose, component, point_name)
                raw = data[frame, global_index]
                point_confidence = float(confidence[frame, global_index])
                if point_confidence < 0.08 or not np.all(np.isfinite(raw)):
                    points.append(wrist + fallback_offsets[local_index])
                else:
                    fallback_point = wrist + fallback_offsets[local_index]
                    points.append(_smooth_point(convert(raw, contact=True), fallback_point, point_confidence))
                point_confidences.append(point_confidence)
            output = np.asarray(points)
            # Attach the palm to the body wrist so held fallback shapes follow
            # the visible arm instead of remaining behind at an old position.
            output += wrist - output[0]
            previous[fallback_key] = output
            return output, float(np.mean(point_confidences))

        left = canonical_point("LEFT_WRIST", "left")
        right = canonical_point("RIGHT_WRIST", "right")
        source_left_elbow = canonical_point("LEFT_ELBOW", "left_elbow")
        source_right_elbow = canonical_point("RIGHT_ELBOW", "right_elbow")
        canonical_left_shoulder, canonical_right_shoulder = convert(left_shoulder), convert(right_shoulder)
        left_elbow, right_elbow = source_left_elbow, source_right_elbow
        left_hand, left_hand_confidence = canonical_hand("LEFT_HAND_LANDMARKS", "left_hand", left)
        right_hand, right_hand_confidence = canonical_hand("RIGHT_HAND_LANDMARKS", "right_hand", right)
        left_joints, left_spreads = _finger_articulation(left_hand, previous["left_joints"], previous["left_spreads"])
        right_joints, right_spreads = _finger_articulation(right_hand, previous["right_joints"], previous["right_spreads"])
        previous["left_joints"], previous["right_joints"] = left_joints, right_joints
        previous["left_spreads"], previous["right_spreads"] = left_spreads, right_spreads

        shoulder_angle = math.atan2(left_shoulder[1] - right_shoulder[1], left_shoulder[0] - right_shoulder[0])
        sign_index = min(len(labels) - 1, int(frame / max(1, frame_count) * len(labels)))
        left_curls = [float(np.mean(joints)) for joints in left_joints]
        right_curls = [float(np.mean(joints)) for joints in right_joints]
        mean_curl = float(np.mean(left_curls + right_curls))
        raw_face = {}
        for face_name in RAW_FACE_POINTS:
            face_index = _point_index(pose, "FACE_LANDMARKS", face_name)
            if face_index is not None and confidence[frame, face_index] > 0.05 and np.all(np.isfinite(data[frame, face_index])):
                raw_face[face_name] = np.round(convert(data[frame, face_index]), 4).tolist()
        face_centre = np.mean(np.asarray(list(raw_face.values())), axis=0) if raw_face else np.array([0.0, 1.82, 0.02])
        raw_body = {
            "left_shoulder": canonical_left_shoulder.round(4).tolist(), "right_shoulder": canonical_right_shoulder.round(4).tolist(),
            "left_elbow": np.round(source_left_elbow, 4).tolist(), "right_elbow": np.round(source_right_elbow, 4).tolist(),
            "left_wrist": np.round(left, 4).tolist(), "right_wrist": np.round(right, 4).tolist(),
            "left_hip": convert(left_hip).round(4).tolist(), "right_hip": convert(right_hip).round(4).tolist(),
            "neck": [0.0, 1.66, 0.01], "head": np.round(face_centre, 4).tolist(),
        }
        keyframes.append({
            "t": round(frame / fps, 4), "sign": sign_index,
            "hands": {"left": np.round(left, 4).tolist(), "right": np.round(right, 4).tolist()},
            "elbows": {"left": np.round(left_elbow, 4).tolist(), "right": np.round(right_elbow, 4).tolist()},
            "finger_curls": {"left": [round(value, 4) for value in left_curls], "right": [round(value, 4) for value in right_curls]},
            "finger_joints": {"left": [[round(value, 4) for value in joints] for joints in left_joints], "right": [[round(value, 4) for value in joints] for joints in right_joints]},
            "finger_spreads": {"left": [round(value, 4) for value in left_spreads], "right": [round(value, 4) for value in right_spreads]},
            "raw_pose": {"body": raw_body, "hands": {"left": np.round(left_hand, 4).tolist(), "right": np.round(right_hand, 4).tolist()}, "face": raw_face, "confidence": {"left_hand": round(left_hand_confidence, 3), "right_hand": round(right_hand_confidence, 3)}},
            "head": 0.0, "torso": round(float(np.clip(-shoulder_angle, -0.16, 0.16)), 4), "finger": round(mean_curl, 4),
            "face": {"brow": 0.0, "smile": 0.0, "mouth": 0.0, "blink": 0.0},
        })
    return {
        "schema": "signa.canonical-pose/1.2",
        "fps": fps,
        "duration": round(max(1 / fps, frame_count / fps), 4),
        "keyframes": keyframes,
        "coordinate_space": "pose-centred-y-up-metres",
        "source_schema": "pose-format-holistic",
    }
