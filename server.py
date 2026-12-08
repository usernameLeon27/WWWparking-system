"""Local computer-vision server for the Campus Parking prototype."""
from __future__ import annotations

import math
import os
import re
import tempfile
import threading
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np
from flask import Flask, Response, jsonify, request, send_from_directory
from ultralytics import YOLO

ROOT = Path(__file__).resolve().parent
MODEL_NAME = "yolo26n.pt"
PARKING_MODEL_PATH = Path(os.environ.get("PARKING_MODEL_PATH", ROOT / "parking_spaces.pt")).resolve()
VEHICLES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
ALLOWED = {".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm"}
DEFAULT_COUNT_LINES = [{
    "id": "C001", "x1": 0.5, "y1": 0.06, "x2": 0.5, "y2": 0.94,
    "entry_side": -1,
}]
MAX_COUNT_LINES = 16
TRACK_MAX_AGE = 12
CAMERA_READ_RETRIES = 30
camera_cache = []
COUNT_LINE_ENGINE_VERSION = "oriented-lines-v2"

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 300 * 1024 * 1024
lock = threading.RLock()
model_lock = threading.Lock()
detector = None
parking_detector = None
parking_upload_detector = None
parking_upload_lock = threading.Lock()
MAX_PARKING_UPLOAD_BYTES = 15 * 1024 * 1024
worker = None
parking_worker = None
stop_event = threading.Event()
parking_stop_event = threading.Event()
parking_model_lock = threading.Lock()
parking_lock = threading.RLock()
state = {
    "capacity": 50, "occupied": 84, "threshold": 90,
    "count_lines": [dict(DEFAULT_COUNT_LINES[0])],
    "camera_index": None,
    "active": False, "source": "none", "status": "Ready", "error": "",
    "jpeg": None, "jpeg_seq": 0, "updated_at": None, "events": [],
}
parking_state = {
    "active": False, "camera_index": None,
    "status": "Ready" if PARKING_MODEL_PATH.is_file() else "Model not trained",
    "error": "", "jpeg": None, "snapshot_jpeg": None, "jpeg_seq": 0,
    "frame_width": 0, "frame_height": 0,
    "detections": [], "free_count": 0, "occupied_count": 0, "partial_count": 0,
}


def get_detector():
    global detector
    if detector is None:
        with model_lock:
            if detector is None:
                detector = YOLO(MODEL_NAME)
    return detector


def get_parking_upload_detector():
    # Separate model instance so uploaded screenshots never share state with the live camera worker.
    global parking_upload_detector
    if not PARKING_MODEL_PATH.is_file():
        raise RuntimeError(
            "Parking-space model not found. Prepare the Kaggle annotations and run "
            "train_parking_detector.py first."
        )
    if parking_upload_detector is None:
        with parking_upload_lock:
            if parking_upload_detector is None:
                parking_upload_detector = YOLO(str(PARKING_MODEL_PATH))
    return parking_upload_detector


def get_parking_detector():
    global parking_detector
    if not PARKING_MODEL_PATH.is_file():
        raise RuntimeError(
            "Parking-space model not found. Prepare the Kaggle annotations and run "
            "train_parking_detector.py first."
        )
    if parking_detector is None:
        with parking_model_lock:
            if parking_detector is None:
                parking_detector = YOLO(str(PARKING_MODEL_PATH))
    return parking_detector


def public_state():
    with lock:
        result = {k: v for k, v in state.items() if k not in {"jpeg", "jpeg_seq"}}
        result["available"] = max(0, state["capacity"] - state["occupied"])
        result["count_line_engine"] = COUNT_LINE_ENGINE_VERSION
        return result


def public_parking_state():
    with parking_lock:
        result = {
            key: value for key, value in parking_state.items()
            if key not in {"jpeg", "snapshot_jpeg", "jpeg_seq"}
        }
        result["model_ready"] = PARKING_MODEL_PATH.is_file()
        return result


def parking_status_for_label(label):
    normalized = str(label).strip().lower().replace("-", "_").replace(" ", "_")
    if "partial" in normalized:
        return "partial"
    if "not_free" in normalized or "occupied" in normalized:
        return "occupied"
    if "free" in normalized:
        return "free"
    return None


def box_iou(first, second):
    left = max(first[0], second[0])
    top = max(first[1], second[1])
    right = min(first[2], second[2])
    bottom = min(first[3], second[3])
    intersection = max(0.0, right - left) * max(0.0, bottom - top)
    if intersection <= 0:
        return 0.0
    area_first = max(0.0, first[2] - first[0]) * max(0.0, first[3] - first[1])
    area_second = max(0.0, second[2] - second[0]) * max(0.0, second[3] - second[1])
    return intersection / max(1e-9, area_first + area_second - intersection)


def update_parking_tracks(tracks, detections, frame_no, next_track_id):
    pairs = []
    for detection_index, detection in enumerate(detections):
        for track_id, track in tracks.items():
            if frame_no - track["seen"] > 8:
                continue
            overlap = box_iou(detection["box"], track["box"])
            if overlap >= 0.2:
                pairs.append((overlap, detection_index, track_id))
    pairs.sort(reverse=True)
    detection_tracks, used_tracks = {}, set()
    for _, detection_index, track_id in pairs:
        if detection_index in detection_tracks or track_id in used_tracks:
            continue
        detection_tracks[detection_index] = track_id
        used_tracks.add(track_id)

    for detection_index, detection in enumerate(detections):
        track_id = detection_tracks.get(detection_index)
        if track_id is None:
            track_id = next_track_id
            next_track_id += 1
            tracks[track_id] = {"history": [], "stable_status": None}
        track = tracks[track_id]
        history = (track["history"] + [detection["status"]])[-5:]
        votes = Counter(history)
        candidate, count = votes.most_common(1)[0]
        stable = track["stable_status"]
        if (stable is None and count >= 2) or count >= 3:
            stable = candidate
        track.update(
            box=detection["box"], polygon=detection["polygon"],
            confidence=detection["confidence"], seen=frame_no,
            history=history, candidate_status=candidate, stable_status=stable,
        )

    tracks = {
        track_id: track for track_id, track in tracks.items()
        if frame_no - track["seen"] <= 8
    }
    return tracks, next_track_id


def count_vehicle(direction, label, track_id=None):
    now = datetime.now().astimezone()
    with lock:
        if direction == "in":
            state["occupied"] = min(state["capacity"], state["occupied"] + 1)
        else:
            state["occupied"] = max(0, state["occupied"] - 1)
        state["updated_at"] = now.isoformat(timespec="seconds")
        state["events"].insert(0, {
            "direction": direction, "label": label, "track_id": track_id,
            "time": now.strftime("%I:%M:%S %p").lstrip("0"),
        })
        del state["events"][10:]


def normalize_count_lines(lines):
    if not isinstance(lines, list) or not lines:
        raise ValueError("Keep at least one count line.")
    if len(lines) > MAX_COUNT_LINES:
        raise ValueError(f"You can add up to {MAX_COUNT_LINES} count lines.")

    normalized = []
    seen_ids = set()
    for line in lines:
        if not isinstance(line, dict):
            raise ValueError("Each count line must be an object.")
        line_id = line.get("id")
        if not isinstance(line_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", line_id):
            raise ValueError("Each count line needs a valid ID.")
        if line_id in seen_ids:
            raise ValueError("Count line IDs must be unique.")
        seen_ids.add(line_id)

        values = [line.get(key) for key in ("x1", "y1", "x2", "y2")]
        if any(isinstance(value, bool) or not isinstance(value, (int, float))
               or not math.isfinite(value) or not 0 <= value <= 1 for value in values):
            raise ValueError("Count line coordinates must be between 0 and 1.")
        x1, y1, x2, y2 = values
        if math.hypot(x2 - x1, y2 - y1) < 0.05:
            raise ValueError("Count lines must be at least 5% of the frame long.")
        entry_side = line.get("entry_side")
        if isinstance(entry_side, bool) or entry_side not in (-1, 1):
            raise ValueError("Each count line must have an entry side of -1 or 1.")
        normalized.append({
            "id": line_id, "x1": float(x1), "y1": float(y1),
            "x2": float(x2), "y2": float(y2), "entry_side": entry_side,
        })
    return normalized


def update_count_line_crossing(track_line, line, x, y, width, height, frame_no):
    x1, y1 = line["x1"] * width, line["y1"] * height
    x2, y2 = line["x2"] * width, line["y2"] * height
    vx, vy = x2 - x1, y2 - y1
    length = math.hypot(vx, vy)
    if length == 0:
        return None

    geometry = (line["x1"], line["y1"], line["x2"], line["y2"], line["entry_side"])
    if track_line.get("geometry") != geometry:
        track_line.clear()
        track_line["geometry"] = geometry

    distance = (vx * (y - y1) - vy * (x - x1)) / length
    projection = ((x - x1) * vx + (y - y1) * vy) / (length * length)
    margin = max(6, min(width, height) * 0.012)
    side = -1 if distance < -margin else 1 if distance > margin else 0
    if side == 0:
        return None

    previous_side = track_line.get("side")
    if previous_side is None:
        track_line.update(side=side, anchor_distance=distance, anchor_projection=projection)
        return None
    if side == previous_side:
        track_line.update(
            anchor_distance=distance, anchor_projection=projection,
            candidate_side=None, candidate_frames=0,
        )
        return None

    if track_line.get("candidate_side") == side:
        track_line["candidate_frames"] += 1
    else:
        track_line.update(candidate_side=side, candidate_frames=1)
    if track_line["candidate_frames"] < 2:
        return None

    direction = None
    enough_travel = abs(distance - track_line["anchor_distance"]) >= max(12, min(width, height) * 0.025)
    if enough_travel and track_line["candidate_frames"] >= 2:
        start_distance = track_line["anchor_distance"]
        fraction = start_distance / (start_distance - distance)
        crossing_projection = track_line["anchor_projection"] + (
            projection - track_line["anchor_projection"]
        ) * fraction
        if -margin / length <= crossing_projection <= 1 + margin / length:
            last_count_frame = track_line.get("last_count_frame", -1000)
            if frame_no - last_count_frame >= 8:
                direction = "in" if side == line["entry_side"] else "out"
                track_line["last_count_frame"] = frame_no

    track_line.update(
        side=side, anchor_distance=distance, anchor_projection=projection,
        candidate_side=None, candidate_frames=0,
    )
    return direction


def stop_source():
    global worker
    stop_event.set()
    old_worker = worker
    if old_worker and old_worker.is_alive() and old_worker is not threading.current_thread():
        old_worker.join(timeout=2)
    with lock:
        state.update(active=False, source="none", camera_index=None, status="Stopped", jpeg=None, jpeg_seq=0, error="")


def start_source(source, kind, name):
    global worker, stop_event
    stop_source()
    stop_event = threading.Event()
    with lock:
        state.update(
            active=True, source=kind, camera_index=source if kind == "camera" else None,
            status="Loading local detector…", error="", jpeg=None, jpeg_seq=0, events=[],
        )
    worker = threading.Thread(
        target=process_source, args=(source, kind, name, stop_event),
        daemon=True, name="parking-detection",
    )
    worker.start()


def process_source(source, kind, name, local_stop):
    capture = None
    try:
        model = get_detector()
        capture = cv2.VideoCapture(int(source) if kind == "camera" else str(source))
        if not capture.isOpened():
            raise RuntimeError("Could not open the selected camera or video.")
        if kind == "camera":
            capture.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        fps = capture.get(cv2.CAP_PROP_FPS) or 30.0
        frame_stride = max(1, min(4, math.ceil(fps / 15.0))) if kind == "video" else 1
        with lock:
            state["status"] = "Detecting locally" if kind == "camera" else "Analyzing video locally"

        tracks = {}
        next_id = 1
        frame_no = 0
        source_frame_no = 0
        failed_reads = 0
        frame_interval = frame_stride / fps if kind == "video" else 0.0
        next_frame_time = time.monotonic()
        while not local_stop.is_set():
            ok, frame = capture.read()
            if not ok:
                # Cameras can drop a few frames; a video read failure means the end.
                failed_reads += 1
                if kind == "video" or failed_reads >= CAMERA_READ_RETRIES:
                    break
                time.sleep(0.05)
                continue
            failed_reads = 0
            source_frame_no += 1
            if kind == "video" and source_frame_no % frame_stride:
                continue
            # Large 4K stock clips are expensive to decode, infer on, and stream.
            # Keep enough detail for vehicle detection while limiting each side to 1280 px.
            raw_height, raw_width = frame.shape[:2]
            scale = min(1.0, 1280 / max(raw_width, raw_height))
            if scale < 1.0:
                frame = cv2.resize(frame, (int(raw_width * scale), int(raw_height * scale)), interpolation=cv2.INTER_AREA)
            frame_no += 1
            height, width = frame.shape[:2]
            with lock:
                count_lines = [dict(line) for line in state["count_lines"]]
            result = model.predict(
                frame, imgsz=640, conf=0.30, classes=list(VEHICLES), verbose=False
            )[0]
            detections = []
            if result.boxes is not None:
                for box in result.boxes:
                    class_id = int(box.cls[0].item())
                    x1, y1, x2, y2 = (int(value) for value in box.xyxy[0].tolist())
                    detections.append({
                        "x": (x1 + x2) / 2, "y": (y1 + y2) / 2,
                        "box": (x1, y1, x2, y2), "label": VEHICLES[class_id],
                        "class_id": class_id, "score": float(box.conf[0].item()),
                    })

            # Greedy global matching against each track's *predicted* position
            # (last position + velocity). Closest pairs are assigned first, so a
            # nearby parked car cannot steal the track of a moving vehicle.
            max_distance = max(80, int(width * 0.15))
            pairs = []
            for det_index, item in enumerate(detections):
                for track_id, track in tracks.items():
                    gap = frame_no - track["seen"]
                    if gap > TRACK_MAX_AGE or track["class_id"] != item["class_id"]:
                        continue
                    px = track["x"] + track["vx"] * gap
                    py = track["y"] + track["vy"] * gap
                    distance = math.hypot(item["x"] - px, item["y"] - py)
                    if distance < max_distance:
                        pairs.append((distance, det_index, track_id))
            pairs.sort()
            det_to_track, used_tracks = {}, set()
            for _, det_index, track_id in pairs:
                if det_index in det_to_track or track_id in used_tracks:
                    continue
                det_to_track[det_index] = track_id
                used_tracks.add(track_id)

            for det_index, item in enumerate(detections):
                best_id = det_to_track.get(det_index)
                if best_id is None:
                    best_id = next_id
                    next_id += 1
                    tracks[best_id] = {
                        "x": item["x"], "y": item["y"], "seen": frame_no,
                        "class_id": item["class_id"], "vx": 0.0, "vy": 0.0,
                        "origin_x": item["x"], "origin_y": item["y"], "moving": False,
                        "line_states": {}, "age": 1,
                    }
                track = tracks[best_id]
                gap = max(1, frame_no - track["seen"])
                if track["age"] > 1:
                    # Smoothed per-frame velocity.
                    track["vx"] = 0.6 * track["vx"] + 0.4 * (item["x"] - track["x"]) / gap
                    track["vy"] = 0.6 * track["vy"] + 0.4 * (item["y"] - track["y"]) / gap
                track["age"] += 1
                track["moving"] = track["moving"] or math.hypot(
                    item["x"] - track["origin_x"], item["y"] - track["origin_y"]
                ) >= math.hypot(width, height) * 0.02
                for line in count_lines:
                    line_state = track["line_states"].setdefault(line["id"], {})
                    direction = update_count_line_crossing(
                        line_state, line, item["x"], item["y"], width, height, frame_no
                    )
                    if direction:
                        count_vehicle(direction, item["label"], best_id)

                track.update(x=item["x"], y=item["y"], seen=frame_no)
                # Parked vehicles remain available to the tracker but are
                # omitted from the live overlay until they visibly move.
                if not track["moving"]:
                    continue
                x1, y1, x2, y2 = item["box"]
                color = (88, 224, 177)
                cv2.rectangle(frame, (x1, y1), (x2, y2), color, 2)
                caption = f"{item['label']} #{best_id} {item['score']:.0%}"
                cv2.rectangle(frame, (x1, max(0, y1 - 24)), (x1 + 150, y1), color, -1)
                cv2.putText(frame, caption, (x1 + 5, max(16, y1 - 7)), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (10, 30, 22), 2)

            tracks = {key: value for key, value in tracks.items() if frame_no - value["seen"] <= TRACK_MAX_AGE}
            info = public_state()
            cv2.rectangle(frame, (0, 0), (width, 40), (15, 25, 39), -1)
            cv2.putText(frame, f"{info['occupied']} / {info['capacity']} vehicles  |  {info['available']} spaces", (12, 27), cv2.FONT_HERSHEY_SIMPLEX, 0.68, (240, 245, 250), 2)
            ok, jpeg = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            if ok:
                with lock:
                    state["jpeg"] = jpeg.tobytes()
                    state["jpeg_seq"] += 1
            if frame_interval:
                # Play uploaded video at its real speed instead of as fast as the CPU allows.
                next_frame_time += frame_interval
                delay = next_frame_time - time.monotonic()
                if delay > 0:
                    local_stop.wait(delay)
                else:
                    next_frame_time = time.monotonic()

        with lock:
            if not local_stop.is_set():
                state.update(active=False, status="Video complete" if kind == "video" else "Camera ended")
    except Exception as exc:
        with lock:
            state.update(active=False, status="Error", error=str(exc))
    finally:
        if capture is not None:
            capture.release()
        if kind == "video":
            try:
                os.unlink(str(source))
            except OSError:
                pass


def stop_parking_source():
    global parking_worker
    parking_stop_event.set()
    old_worker = parking_worker
    if old_worker and old_worker.is_alive() and old_worker is not threading.current_thread():
        old_worker.join(timeout=5)
        if old_worker.is_alive():
            raise RuntimeError("Parking camera is still stopping; try again in a moment.")
    with parking_lock:
        parking_state.update(active=False, camera_index=None, status="Stopped", error="")


def start_parking_source(camera_index):
    global parking_worker, parking_stop_event
    if not PARKING_MODEL_PATH.is_file():
        raise RuntimeError(
            "Parking-space model not found. Prepare the Kaggle annotations and run "
            "train_parking_detector.py first."
        )
    with lock:
        if state["active"] and state["source"] == "camera" and state["camera_index"] == camera_index:
            raise ValueError("Choose a different camera from the vehicle-counting camera.")
    with parking_lock:
        if parking_state["active"] and parking_state["camera_index"] == camera_index:
            raise ValueError("That camera is already used by the parking detector.")
    stop_parking_source()
    parking_stop_event = threading.Event()
    with parking_lock:
        parking_state.update(
            active=True, camera_index=camera_index, status="Loading parking model…",
            error="", jpeg=None, snapshot_jpeg=None, jpeg_seq=0, detections=[],
            frame_width=0, frame_height=0,
            free_count=0, occupied_count=0, partial_count=0,
        )
    parking_worker = threading.Thread(
        target=process_parking_source, args=(camera_index, parking_stop_event),
        daemon=True, name="parking-space-detection",
    )
    parking_worker.start()


def process_parking_source(camera_index, local_stop):
    capture = None
    try:
        model = get_parking_detector()
        capture = cv2.VideoCapture(camera_index)
        if not capture.isOpened():
            raise RuntimeError("Could not open the selected parking camera.")
        capture.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        with parking_lock:
            parking_state.update(active=True, status="Detecting parking spaces")

        tracks = {}
        next_track_id = 1
        frame_no = 0
        failed_reads = 0
        last_snapshot_at = 0.0
        while not local_stop.is_set():
            ok, frame = capture.read()
            if not ok:
                failed_reads += 1
                if failed_reads >= CAMERA_READ_RETRIES:
                    raise RuntimeError("Parking camera stopped returning frames.")
                time.sleep(0.05)
                continue
            failed_reads = 0
            raw_height, raw_width = frame.shape[:2]
            scale = min(1.0, 1280 / max(raw_width, raw_height))
            if scale < 1.0:
                frame = cv2.resize(
                    frame, (int(raw_width * scale), int(raw_height * scale)),
                    interpolation=cv2.INTER_AREA,
                )
            frame_no += 1
            height, width = frame.shape[:2]
            result = model.predict(
                frame, imgsz=960, conf=0.15, iou=0.5, max_det=500, verbose=False
            )[0]
            names = result.names
            detections = []
            if result.boxes is not None:
                for index, box in enumerate(result.boxes):
                    class_id = int(box.cls[0].item())
                    label = names.get(class_id, str(class_id)) if isinstance(names, dict) else names[class_id]
                    status = parking_status_for_label(label)
                    if status is None:
                        continue
                    x1, y1, x2, y2 = (int(value) for value in box.xyxy[0].tolist())
                    if x2 <= x1 or y2 <= y1:
                        continue
                    mask_points = []
                    if result.masks is not None and index < len(result.masks.xy):
                        mask_points = [
                            (int(x), int(y)) for x, y in result.masks.xy[index]
                        ]
                    detections.append({
                        "box": (x1, y1, x2, y2),
                        "polygon": mask_points,
                        "status": status,
                        "confidence": float(box.conf[0].item()),
                    })

            tracks, next_track_id = update_parking_tracks(
                tracks, detections, frame_no, next_track_id
            )
            raw_jpeg = None
            now = time.monotonic()
            if now - last_snapshot_at >= 0.5:
                encoded_raw, raw_buffer = cv2.imencode(
                    ".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 78]
                )
                if encoded_raw:
                    raw_jpeg = raw_buffer.tobytes()
                    last_snapshot_at = now
            current_tracks = [
                (track_id, track) for track_id, track in tracks.items()
                if frame_no - track["seen"] <= 3
            ]
            api_detections = []
            overlay = frame.copy()
            status_colors = {
                "free": (88, 224, 177),
                "occupied": (75, 100, 255),
                "partial": (0, 198, 255),
            }
            status_labels = {"free": "FREE", "occupied": "OCCUPIED", "partial": "PARTIAL"}
            for track_id, track in current_tracks:
                status = track["stable_status"] or track["candidate_status"]
                color = status_colors[status]
                box = track["box"]
                polygon = track["polygon"]
                if len(polygon) >= 3:
                    points = np.array(polygon, dtype="int32")
                    cv2.fillPoly(overlay, [points], color)
                    cv2.polylines(frame, [points], True, color, 2)
                else:
                    cv2.rectangle(frame, (box[0], box[1]), (box[2], box[3]), color, 2)
                label = f"{status_labels[status]} {track['confidence']:.0%}"
                cv2.putText(
                    frame, label, (box[0], max(18, box[1] - 6)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.48, color, 2,
                )
                api_detections.append({
                    "id": track_id,
                    "status": status,
                    "confidence": round(track["confidence"], 4),
                    "x": round(box[0] / width, 6),
                    "y": round(box[1] / height, 6),
                    "w": round((box[2] - box[0]) / width, 6),
                    "h": round((box[3] - box[1]) / height, 6),
                })
            frame = cv2.addWeighted(overlay, 0.18, frame, 0.82, 0)
            counts = Counter(item["status"] for item in api_detections)
            cv2.rectangle(frame, (0, 0), (width, 40), (15, 25, 39), -1)
            cv2.putText(
                frame,
                f"{len(api_detections)} spaces | {counts['free']} free | "
                f"{counts['occupied']} occupied | {counts['partial']} partial",
                (12, 27), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (240, 245, 250), 2,
            )
            encoded, jpeg = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
            if encoded:
                with parking_lock:
                    if raw_jpeg is not None:
                        parking_state["snapshot_jpeg"] = raw_jpeg
                    parking_state.update(
                        detections=api_detections,
                        frame_width=width,
                        frame_height=height,
                        free_count=counts["free"],
                        occupied_count=counts["occupied"],
                        partial_count=counts["partial"],
                        jpeg=jpeg.tobytes(),
                        jpeg_seq=parking_state["jpeg_seq"] + 1,
                    )

        with parking_lock:
            parking_state.update(active=False, status="Stopped")
    except Exception as exc:
        with parking_lock:
            parking_state.update(active=False, status="Error", error=str(exc))
    finally:
        if capture is not None:
            capture.release()


@app.get("/")
def home():
    return send_from_directory(ROOT, "index.html")


@app.get("/client.js")
def client_script():
    return send_from_directory(ROOT, "client.js")


@app.get("/api/status")
def api_status():
    return jsonify(public_state())


@app.get("/api/parking/status")
def api_parking_status():
    return jsonify(public_parking_state())


@app.get("/api/parking/snapshot")
def api_parking_snapshot():
    with parking_lock:
        snapshot = parking_state["snapshot_jpeg"] if parking_state["active"] else None
    if snapshot is None:
        return jsonify(error="Start parking detection and wait for a camera frame before capturing a screenshot."), 409
    return Response(snapshot, mimetype="image/jpeg", headers={"Cache-Control": "no-store"})


@app.post("/api/parking/analyze")
def api_parking_analyze():
    upload = request.files.get("image")
    if upload is None:
        return jsonify(error="Choose an image to analyze."), 400
    raw = upload.read(MAX_PARKING_UPLOAD_BYTES + 1)
    if len(raw) > MAX_PARKING_UPLOAD_BYTES:
        return jsonify(error="That image is too large (limit 15 MB)."), 413
    frame = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None:
        return jsonify(error="Could not read that image. Use a JPG or PNG file."), 400
    try:
        model = get_parking_upload_detector()
    except RuntimeError as exc:
        return jsonify(error=str(exc)), 400
    height, width = frame.shape[:2]
    scale = min(1.0, 1280 / max(width, height))
    if scale < 1.0:
        frame = cv2.resize(
            frame, (int(width * scale), int(height * scale)), interpolation=cv2.INTER_AREA
        )
    with parking_upload_lock:
        result = model.predict(frame, imgsz=960, conf=0.15, iou=0.5, max_det=500, verbose=False)[0]
    height, width = frame.shape[:2]
    names = result.names
    detections = []
    for box in (result.boxes if result.boxes is not None else []):
        class_id = int(box.cls[0].item())
        label = names.get(class_id, str(class_id)) if isinstance(names, dict) else names[class_id]
        status = parking_status_for_label(label)
        if status is None:
            continue
        x1, y1, x2, y2 = box.xyxy[0].tolist()
        if x2 <= x1 or y2 <= y1:
            continue
        detections.append({
            "status": status,
            "confidence": round(float(box.conf[0].item()), 4),
            "x": round(x1 / width, 6),
            "y": round(y1 / height, 6),
            "w": round((x2 - x1) / width, 6),
            "h": round((y2 - y1) / height, 6),
        })
    return jsonify(detections=detections)


@app.get("/api/parking/cameras")
def api_parking_cameras():
    global camera_cache
    with lock:
        main_index = state["camera_index"] if state["active"] and state["source"] == "camera" else None
    with parking_lock:
        parking_index = parking_state["camera_index"] if parking_state["active"] else None
    busy_indices = {index for index in (main_index, parking_index) if index is not None}
    cameras = [
        {"index": index, "label": f"Camera {index} (in use)", "in_use": True}
        for index in sorted(busy_indices)
    ]
    for index in range(6):
        if index in busy_indices:
            continue
        capture = cv2.VideoCapture(index)
        if capture.isOpened():
            cameras.append({"index": index, "label": f"Camera {index}", "in_use": False})
        capture.release()
    camera_cache = [{"index": camera["index"], "label": camera["label"]} for camera in cameras]
    return jsonify(cameras=cameras)


@app.post("/api/parking/start")
def api_parking_start():
    data = request.get_json(silent=True) or {}
    try:
        index = max(0, min(12, int(data.get("camera_index", 1))))
        start_parking_source(index)
    except (TypeError, ValueError, RuntimeError) as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(ok=True, status="Starting parking-space detection.")


@app.post("/api/parking/stop")
def api_parking_stop():
    try:
        stop_parking_source()
    except RuntimeError as exc:
        return jsonify(error=str(exc)), 409
    return jsonify(ok=True)


@app.post("/api/settings")
def api_settings():
    data = request.get_json(silent=True) or {}
    try:
        count_lines = normalize_count_lines(data["count_lines"]) if "count_lines" in data else None
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    try:
        capacity = max(1, min(5000, int(data["capacity"]))) if "capacity" in data else None
        occupied = int(data["occupied"]) if "occupied" in data else None
        threshold = max(1, min(100, int(data["threshold"]))) if "threshold" in data else None
    except (TypeError, ValueError):
        return jsonify(error="Settings must contain valid numbers."), 400
    with lock:
        if capacity is not None:
            state["capacity"] = capacity
            state["occupied"] = min(state["occupied"], capacity)
        if occupied is not None:
            state["occupied"] = max(0, min(state["capacity"], occupied))
        if count_lines is not None:
            state["count_lines"] = count_lines
        if threshold is not None:
            state["threshold"] = threshold
    return jsonify(public_state())


@app.post("/api/upload")
def api_upload():
    upload = request.files.get("video")
    if not upload or not upload.filename:
        return jsonify(error="Choose a video file first."), 400
    extension = Path(upload.filename).suffix.lower()
    if extension not in ALLOWED:
        return jsonify(error="Use MP4, MOV, M4V, AVI, MKV, or WebM."), 400
    handle = tempfile.NamedTemporaryFile(delete=False, suffix=extension, prefix="parking_demo_")
    handle.close()
    upload.save(handle.name)
    start_source(handle.name, "video", Path(upload.filename).name)
    return jsonify(ok=True, status="Uploaded to this computer for local detection.")


@app.post("/api/camera/start")
def api_camera_start():
    data = request.get_json(silent=True) or {}
    try:
        index = max(0, min(12, int(data.get("camera_index", 0))))
    except (TypeError, ValueError):
        return jsonify(error="Camera index must be a number."), 400
    with parking_lock:
        if parking_state["active"] and parking_state["camera_index"] == index:
            return jsonify(error="Choose a different camera from the parking-space detector."), 409
    start_source(index, "camera", f"Camera {index}")
    return jsonify(ok=True, status="Starting local camera detection.")


@app.get("/api/cameras")
def api_cameras():
    global camera_cache
    with lock:
        main_busy = state["active"] and state["source"] == "camera"
    with parking_lock:
        parking_busy = parking_state["active"]
    if main_busy or parking_busy:
        # Probing would fight the running capture for the device; reuse the last result.
        return jsonify(cameras=camera_cache, note="Camera in use; showing the previous list.")
    cameras = []
    for index in range(6):
        cap = cv2.VideoCapture(index)
        if cap.isOpened():
            cameras.append({"index": index, "label": f"Camera {index}"})
        cap.release()
    camera_cache = cameras
    return jsonify(cameras=cameras)


@app.post("/api/stop")
def api_stop():
    stop_source()
    return jsonify(ok=True)


@app.post("/api/reset")
def api_reset():
    with lock:
        state["occupied"] = 0
        state["events"] = []
        state["updated_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
    return jsonify(public_state())


@app.post("/api/manual")
def api_manual():
    direction = (request.get_json(silent=True) or {}).get("direction")
    if direction not in {"in", "out"}:
        return jsonify(error="Direction must be 'in' or 'out'."), 400
    count_vehicle(direction, "demo vehicle")
    return jsonify(public_state())


@app.post("/api/events/clear")
def api_clear_events():
    with lock:
        state["events"] = []
    return jsonify(ok=True)


@app.get("/video_feed")
def video_feed():
    def generate():
        last_sent = -1
        while True:
            with lock:
                jpeg, sequence, active = state["jpeg"], state["jpeg_seq"], state["active"]
            if jpeg and sequence != last_sent:
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n"
                last_sent = sequence
            elif not active and (jpeg is None or sequence == last_sent):
                # Source stopped or finished and the last frame was delivered:
                # end the stream so this thread isn't held open forever.
                return
            else:
                time.sleep(0.025)
    return Response(generate(), mimetype="multipart/x-mixed-replace; boundary=frame")


@app.get("/parking_video_feed")
def parking_video_feed():
    def generate():
        last_sent = -1
        while True:
            with parking_lock:
                jpeg = parking_state["jpeg"]
                sequence = parking_state["jpeg_seq"]
                active = parking_state["active"]
            if jpeg and sequence != last_sent:
                yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n"
                last_sent = sequence
            elif not active and (jpeg is None or sequence == last_sent):
                return
            else:
                time.sleep(0.025)
    return Response(generate(), mimetype="multipart/x-mixed-replace; boundary=frame")


if __name__ == "__main__":
    # Local-only server: uploaded videos and camera frames remain on this machine.
    app.run(host="127.0.0.1", port=5000, debug=False, threaded=True)