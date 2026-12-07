import math
import threading
import time
from pathlib import Path

import cv2
import numpy as np
import torch
from ultralytics import YOLO

DAMAGE_CLASSES = ("D00", "D10", "D20", "D40")
CRACK_CLASSES = ("D00", "D10", "D20")
POTHOLE_CLASS = "D40"

CLASS_COLORS = {
    "D00": (255, 191, 0),   # Cyan-Blue (BGR) - Longitudinal Crack
    "D10": (0, 215, 255),   # Gold            - Transverse Crack
    "D20": (0, 140, 255),   # Orange          - Alligator Crack
    "D40": (68, 68, 239),   # Red             - Pothole
}

CLASS_TEXT_COLORS = {
    "D00": (15, 15, 15),
    "D10": (15, 15, 15),
    "D20": (15, 15, 15),
    "D40": (255, 255, 255),
}

LABEL_ALIASES = {
    "d00": "D00",
    "longitudinal": "D00",
    "longitudinal crack": "D00",
    "longitudinal_crack": "D00",
    "d10": "D10",
    "transverse": "D10",
    "transverse crack": "D10",
    "transverse_crack": "D10",
    "d20": "D20",
    "alligator": "D20",
    "alligator crack": "D20",
    "alligator_crack": "D20",
    "d40": "D40",
    "pothole": "D40",
    "potholes": "D40",
}

BASE_DIR = Path(__file__).resolve().parent


def _resolve_weight_path(path_like: str | Path) -> str:
    """Resolve weight path relative to CWD or the road_damage_api directory."""
    candidate = Path(path_like)
    if candidate.is_file():
        return str(candidate)
    fallback = BASE_DIR / candidate
    if fallback.is_file():
        return str(fallback)
    raise FileNotFoundError(
        f"Model weights not found at '{candidate}' or '{fallback}'."
    )


class DamageTracker:
    """Motion-aware IoU + size-gated center-distance tracker for road damages."""

    def __init__(
        self,
        iou_threshold: float = 0.15,
        max_lost: int = 8,
        default_min_hits: int = 1,
        pothole_min_hits: int = 2,
        velocity_alpha: float = 0.4,
    ):
        self.iou_threshold = iou_threshold
        self.max_lost = max_lost
        self.default_min_hits = default_min_hits
        self.pothole_min_hits = pothole_min_hits
        self.velocity_alpha = velocity_alpha

        self.next_id = 1
        self.tracks: dict[int, dict] = {}
        self.counted_ids: set[int] = set()
        self.unique_counts = {cls: 0 for cls in DAMAGE_CLASSES}

    def reset(self) -> None:
        self.next_id = 1
        self.tracks.clear()
        self.counted_ids.clear()
        self.unique_counts = {cls: 0 for cls in DAMAGE_CLASSES}

    def get_counts(self) -> dict[str, int]:
        return dict(self.unique_counts)

    @staticmethod
    def _iou(box_a: tuple, box_b: tuple) -> float:
        x1 = max(box_a[0], box_b[0])
        y1 = max(box_a[1], box_b[1])
        x2 = min(box_a[2], box_b[2])
        y2 = min(box_a[3], box_b[3])
        inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
        if inter <= 0.0:
            return 0.0
        area_a = max(0.0, box_a[2] - box_a[0]) * max(0.0, box_a[3] - box_a[1])
        area_b = max(0.0, box_b[2] - box_b[0]) * max(0.0, box_b[3] - box_b[1])
        denom = area_a + area_b - inter
        return inter / denom if denom > 0.0 else 0.0

    @staticmethod
    def _box_center(box: tuple) -> tuple[float, float]:
        return (box[0] + box[2]) / 2.0, (box[1] + box[3]) / 2.0

    @staticmethod
    def _predict_bbox(track: dict) -> tuple[float, float, float, float]:
        """Project a track's last box forward using its smoothed velocity."""
        step = min(track["lost"] + 1, 4)
        dx = track["vx"] * step
        dy = track["vy"] * step
        x1, y1, x2, y2 = track["bbox"]
        return (x1 + dx, y1 + dy, x2 + dx, y2 + dy)

    @staticmethod
    def _center_match_score(box_a: tuple, box_b: tuple, lost: int = 0) -> float:
        """Size-gated center-distance fallback for fast-moving or briefly lost damages."""
        cx1, cy1 = (box_a[0] + box_a[2]) / 2.0, (box_a[1] + box_a[3]) / 2.0
        cx2, cy2 = (box_b[0] + box_b[2]) / 2.0, (box_b[1] + box_b[3]) / 2.0
        dist = math.hypot(cx1 - cx2, cy1 - cy2)

        size_a = max(box_a[2] - box_a[0], box_a[3] - box_a[1], 1.0)
        size_b = max(box_b[2] - box_b[0], box_b[3] - box_b[1], 1.0)

        # Reject implausible matches between vastly different box scales
        scale_ratio = max(size_a, size_b) / min(size_a, size_b)
        if scale_ratio > 3.0:
            return 0.0

        dist_factor = 1.5 + 0.25 * min(lost, 4)
        max_dist = dist_factor * ((size_a + size_b) / 2.0)

        if dist <= max_dist:
            return 0.01 + 0.14 * (1.0 - dist / max_dist)
        return 0.0

    def _pair_score(self, track: dict, det_bbox: tuple) -> float:
        """Score a track-detection pair against both predicted and last-seen boxes."""
        pred_bbox = self._predict_bbox(track)
        last_bbox = track["bbox"]

        best_iou = max(self._iou(pred_bbox, det_bbox), self._iou(last_bbox, det_bbox))
        if best_iou >= self.iou_threshold:
            return 1.0 + best_iou

        return max(
            self._center_match_score(pred_bbox, det_bbox, lost=track["lost"]),
            self._center_match_score(last_bbox, det_bbox, lost=track["lost"]),
        )

    def _required_hits(self, label: str) -> int:
        return self.pothole_min_hits if label == POTHOLE_CLASS else self.default_min_hits

    def update(self, detections: list[dict]) -> list[dict]:
        candidates = []
        for tid, track in self.tracks.items():
            for d_idx, det in enumerate(detections):
                if track["label"] != det["label"]:
                    continue
                score = self._pair_score(track, det["bbox"])
                if score > 0.0:
                    candidates.append((score, tid, d_idx))

        candidates.sort(key=lambda x: x[0], reverse=True)
        matched_tracks: set[int] = set()
        matched_dets: set[int] = set()

        for _, tid, d_idx in candidates:
            if tid in matched_tracks or d_idx in matched_dets:
                continue
            matched_tracks.add(tid)
            matched_dets.add(d_idx)

            det = detections[d_idx]
            track = self.tracks[tid]

            old_cx, old_cy = self._box_center(track["bbox"])
            new_cx, new_cy = self._box_center(det["bbox"])
            dt = track["lost"] + 1
            inst_vx = (new_cx - old_cx) / dt
            inst_vy = (new_cy - old_cy) / dt

            alpha = self.velocity_alpha
            if track["hits"] == 1:
                track["vx"] = inst_vx
                track["vy"] = inst_vy
            else:
                track["vx"] = alpha * inst_vx + (1.0 - alpha) * track["vx"]
                track["vy"] = alpha * inst_vy + (1.0 - alpha) * track["vy"]

            track["bbox"] = det["bbox"]
            track["score"] = det["score"]
            track["max_score"] = max(track["max_score"], det["score"])
            track["hits"] += 1
            track["lost"] = 0

            if track["hits"] >= self._required_hits(track["label"]):
                track["confirmed"] = True
                if tid not in self.counted_ids:
                    self.counted_ids.add(tid)
                    if track["label"] in self.unique_counts:
                        self.unique_counts[track["label"]] += 1

        # Age out unmatched tracks
        for tid in list(self.tracks.keys()):
            if tid not in matched_tracks:
                self.tracks[tid]["lost"] += 1
                if self.tracks[tid]["lost"] > self.max_lost:
                    del self.tracks[tid]

        # Register new tracks for unmatched detections
        for d_idx, det in enumerate(detections):
            if d_idx in matched_dets:
                continue
            tid = self.next_id
            self.next_id += 1
            confirmed = 1 >= self._required_hits(det["label"])

            self.tracks[tid] = {
                "id": tid,
                "label": det["label"],
                "bbox": det["bbox"],
                "score": det["score"],
                "max_score": det["score"],
                "vx": 0.0,
                "vy": 0.0,
                "hits": 1,
                "lost": 0,
                "confirmed": confirmed,
            }
            if confirmed:
                self.counted_ids.add(tid)
                if det["label"] in self.unique_counts:
                    self.unique_counts[det["label"]] += 1

        return [
            t for t in self.tracks.values()
            if t["lost"] == 0 and t["confirmed"]
        ]


class RoadDamageDetector:
    """
    Dual-model road damage detector + tracker:
      - Crack specialist (`weights/best.pt`): D00, D10, D20 with CLAHE at imgsz=800
      - Pothole specialist (`weights/best_pothole.pt`): D40 on raw BGR at imgsz=640
    """

    def __init__(
        self,
        crack_weights_path: str = "weights/best.pt",
        pothole_weights_path: str = "weights/best_pothole.pt",
        use_clahe: bool = True,
        pothole_use_clahe: bool = False,
        crack_imgsz: int = 800,
        pothole_imgsz: int = 640,
        pothole_conf_offset: float = 0.12,
        nms_iou: float = 0.5,
        cross_model_iou: float = 0.7,
        device: str | int | None = None,
    ):
        resolved_crack = _resolve_weight_path(crack_weights_path)
        resolved_pothole = _resolve_weight_path(pothole_weights_path)

        self.crack_weights_path = resolved_crack
        self.pothole_weights_path = resolved_pothole
        self.crack_model = YOLO(resolved_crack)
        self.pothole_model = YOLO(resolved_pothole)
        # Backward-compatible attribute alias
        self.model = self.crack_model

        self.use_clahe = use_clahe
        self.pothole_use_clahe = pothole_use_clahe
        self.crack_imgsz = crack_imgsz
        self.pothole_imgsz = pothole_imgsz
        self.pothole_conf_offset = pothole_conf_offset
        self.nms_iou = nms_iou
        self.cross_model_iou = cross_model_iou

        if device is None:
            self.device = 0 if torch.cuda.is_available() else "cpu"
        else:
            self.device = device

        self.clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        self._infer_lock = threading.Lock()

        # Restrict crack model strictly to D00, D10, D20 (exclude D40 from best.pt)
        self.crack_class_ids = [
            int(cls_id)
            for cls_id, raw_name in self.crack_model.names.items()
            if self._normalize_label(raw_name) in CRACK_CLASSES
        ]

    def create_tracker(
        self,
        pothole_min_hits: int = 2,
        default_min_hits: int = 1,
        max_lost: int = 8,
        iou_threshold: float = 0.15,
    ) -> DamageTracker:
        return DamageTracker(
            iou_threshold=iou_threshold,
            max_lost=max_lost,
            default_min_hits=default_min_hits,
            pothole_min_hits=pothole_min_hits,
        )

    def _preprocess(self, frame: np.ndarray) -> np.ndarray:
        lab = cv2.cvtColor(frame, cv2.COLOR_BGR2LAB)
        l_channel, a_channel, b_channel = cv2.split(lab)
        l_enhanced = self.clahe.apply(l_channel)
        merged = cv2.merge((l_enhanced, a_channel, b_channel))
        return cv2.cvtColor(merged, cv2.COLOR_LAB2BGR)

    @staticmethod
    def _clamp_conf(conf: float) -> float:
        return max(0.05, min(0.95, float(conf)))

    def _resolve_pothole_conf(self, conf: float, pothole_conf: float | None = None) -> float:
        if pothole_conf is not None:
            return self._clamp_conf(pothole_conf)
        # Align best_pothole.pt (peak F1 ~0.47) with best.pt (default 0.33)
        # while staying monotonic and respecting high user thresholds.
        calibrated = max(conf, min(0.50, conf + self.pothole_conf_offset))
        return self._clamp_conf(calibrated)

    @staticmethod
    def _normalize_label(raw_name: str) -> str:
        key = str(raw_name).strip().lower()
        for prefix in ("d00", "d10", "d20", "d40"):
            if key.startswith(prefix):
                return prefix.upper()
        return LABEL_ALIASES.get(key, str(raw_name))

    @staticmethod
    def _sanitize_box(
        xyxy,
        frame_w: int,
        frame_h: int,
        min_side: int = 4,
    ) -> tuple[int, int, int, int] | None:
        x1 = max(0, min(frame_w - 1, int(round(float(xyxy[0])))))
        y1 = max(0, min(frame_h - 1, int(round(float(xyxy[1])))))
        x2 = max(0, min(frame_w - 1, int(round(float(xyxy[2])))))
        y2 = max(0, min(frame_h - 1, int(round(float(xyxy[3])))))
        if (x2 - x1) < min_side or (y2 - y1) < min_side:
            return None
        return (x1, y1, x2, y2)

    @staticmethod
    def _assess_condition(counts: dict) -> str:
        total = sum(counts.values())
        if total == 0:
            return "Good"
        if counts.get("D40", 0) >= 1 or counts.get("D20", 0) >= 2 or total >= 5:
            return "Dangerous"
        return "Fair"

    def _suppress_crack_pothole_duplicates(
        self,
        crack_dets: list[dict],
        pothole_dets: list[dict],
    ) -> list[dict]:
        """Drop crack boxes that tightly duplicate a higher-confidence D40 pothole."""
        if not crack_dets or not pothole_dets:
            return crack_dets + pothole_dets

        kept_cracks = []
        for c_det in crack_dets:
            duplicate = False
            for p_det in pothole_dets:
                iou = DamageTracker._iou(c_det["bbox"], p_det["bbox"])
                if iou >= self.cross_model_iou and p_det["score"] >= c_det["score"]:
                    duplicate = True
                    break
            if not duplicate:
                kept_cracks.append(c_det)

        return kept_cracks + pothole_dets

    def _detect_raw(
        self,
        frame: np.ndarray,
        conf: float,
        apply_crack_clahe: bool,
        pothole_conf: float,
    ) -> list[dict]:
        frame_h, frame_w = frame.shape[:2]
        crack_inp = self._preprocess(frame) if apply_crack_clahe else frame
        pothole_inp = crack_inp if (self.pothole_use_clahe and apply_crack_clahe) else (
            self._preprocess(frame) if self.pothole_use_clahe else frame
        )

        with self._infer_lock:
            # 1) Crack specialist: D00, D10, D20 from weights/best.pt
            crack_results = self.crack_model.predict(
                crack_inp,
                imgsz=self.crack_imgsz,
                conf=conf,
                iou=self.nms_iou,
                classes=self.crack_class_ids if self.crack_class_ids else None,
                device=self.device,
                verbose=False,
            )[0]

            # 2) Pothole specialist: D40 from weights/best_pothole.pt
            pothole_results = self.pothole_model.predict(
                pothole_inp,
                imgsz=self.pothole_imgsz,
                conf=pothole_conf,
                iou=self.nms_iou,
                device=self.device,
                verbose=False,
            )[0]

        crack_detections: list[dict] = []
        if crack_results.boxes is not None:
            for box in crack_results.boxes:
                cls_id = int(box.cls[0])
                raw_name = crack_results.names.get(cls_id, str(cls_id))
                label = self._normalize_label(raw_name)
                if label not in CRACK_CLASSES:
                    continue
                bbox = self._sanitize_box(box.xyxy[0], frame_w, frame_h)
                if bbox is None:
                    continue
                crack_detections.append({
                    "id": None,
                    "label": label,
                    "bbox": bbox,
                    "score": float(box.conf[0]),
                })

        pothole_detections: list[dict] = []
        if pothole_results.boxes is not None:
            for box in pothole_results.boxes:
                cls_id = int(box.cls[0])
                raw_name = pothole_results.names.get(cls_id, str(cls_id))
                label = self._normalize_label(raw_name)
                # Ensure all outputs from the dedicated pothole model map to D40
                if label != POTHOLE_CLASS:
                    label = POTHOLE_CLASS
                bbox = self._sanitize_box(box.xyxy[0], frame_w, frame_h)
                if bbox is None:
                    continue
                pothole_detections.append({
                    "id": None,
                    "label": label,
                    "bbox": bbox,
                    "score": float(box.conf[0]),
                })

        return self._suppress_crack_pothole_duplicates(crack_detections, pothole_detections)

    @staticmethod
    def _draw_annotations(frame: np.ndarray, items: list[dict]) -> tuple[np.ndarray, dict[str, int]]:
        frame_h, frame_w = frame.shape[:2]
        counts = {cls: 0 for cls in DAMAGE_CLASSES}
        annotated = frame.copy()

        for item in items:
            label = item["label"]
            score = item["score"]
            x1, y1, x2, y2 = map(int, item["bbox"])
            tid = item.get("id")

            if label in counts:
                counts[label] += 1

            color = CLASS_COLORS.get(label, (0, 255, 0))
            text_color = CLASS_TEXT_COLORS.get(label, (15, 15, 15))
            cv2.rectangle(annotated, (x1, y1), (x2, y2), color, 2)

            tag = f"{label} #{tid} {score:.2f}" if tid is not None else f"{label} {score:.2f}"
            (tw, th), _ = cv2.getTextSize(tag, cv2.FONT_HERSHEY_SIMPLEX, 0.55, 2)

            tag_w = tw + 6
            tag_h = th + 8
            tag_x1 = max(0, min(x1, frame_w - tag_w))
            tag_x2 = min(frame_w, tag_x1 + tag_w)

            if y1 - tag_h >= 0:
                tag_y1 = y1 - tag_h
                tag_y2 = y1
            else:
                tag_y1 = y1
                tag_y2 = min(frame_h, y1 + tag_h)

            cv2.rectangle(annotated, (tag_x1, tag_y1), (tag_x2, tag_y2), color, -1)
            cv2.putText(
                annotated,
                tag,
                (tag_x1 + 3, tag_y2 - 4),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.55,
                text_color,
                2,
                cv2.LINE_AA,
            )

        return annotated, counts

    def predict_frame(
        self,
        frame: np.ndarray,
        conf: float = 0.33,
        use_clahe: bool | None = None,
        tracker: DamageTracker | None = None,
        pothole_conf: float | None = None,
    ):
        conf = self._clamp_conf(conf)
        eff_pothole_conf = self._resolve_pothole_conf(conf, pothole_conf)
        apply_clahe = self.use_clahe if use_clahe is None else use_clahe
        start = time.perf_counter()

        raw_detections = self._detect_raw(
            frame=frame,
            conf=conf,
            apply_crack_clahe=apply_clahe,
            pothole_conf=eff_pothole_conf,
        )

        # Single photos (tracker=None) draw every detection immediately;
        # Video/Live pass through DamageTracker (potholes require pothole_min_hits frames).
        final_items = tracker.update(raw_detections) if tracker is not None else raw_detections
        annotated, counts = self._draw_annotations(frame, final_items)

        elapsed = max(time.perf_counter() - start, 1e-6)
        fps = round(1.0 / elapsed, 2)
        road_condition = self._assess_condition(counts)

        return annotated, counts, fps, road_condition

    def process_video(
        self,
        input_path: str,
        output_path: str,
        conf: float = 0.33,
        pothole_conf: float | None = None,
    ):
        conf = self._clamp_conf(conf)
        cap = cv2.VideoCapture(input_path)
        if not cap.isOpened():
            raise ValueError("Could not open uploaded video file.")

        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)) or 640
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)) or 480
        src_fps = cap.get(cv2.CAP_PROP_FPS) or 24.0

        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        writer = cv2.VideoWriter(output_path, fourcc, src_fps, (width, height))

        tracker = self.create_tracker(pothole_min_hits=2)
        frames_processed = 0
        start_total = time.perf_counter()

        try:
            while True:
                ret, frame = cap.read()
                if not ret:
                    break

                annotated, _, _, _ = self.predict_frame(
                    frame,
                    conf=conf,
                    tracker=tracker,
                    pothole_conf=pothole_conf,
                )
                writer.write(annotated)
                frames_processed += 1
        finally:
            cap.release()
            writer.release()

        total_elapsed = max(time.perf_counter() - start_total, 1e-6)
        avg_fps = round(frames_processed / total_elapsed, 2) if frames_processed > 0 else 0.0
        unique_counts = tracker.get_counts()
        road_condition = self._assess_condition(unique_counts)

        return {
            "counts": unique_counts,
            "fps": avg_fps,
            "road_condition": road_condition,
            "frames_processed": frames_processed,
            "conf": conf,
        }
