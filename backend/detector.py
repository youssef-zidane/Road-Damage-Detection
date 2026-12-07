"""Compatibility shim exporting the dual-model RoadDamageDetector and DamageTracker."""

from tracker import (
    CLASS_COLORS,
    CRACK_CLASSES,
    DAMAGE_CLASSES,
    POTHOLE_CLASS,
    DamageTracker,
    RoadDamageDetector,
)

__all__ = [
    "CLASS_COLORS",
    "CRACK_CLASSES",
    "DAMAGE_CLASSES",
    "POTHOLE_CLASS",
    "DamageTracker",
    "RoadDamageDetector",
]


if __name__ == "__main__":
    detector = RoadDamageDetector(
        crack_weights_path="weights/best.pt",
        pothole_weights_path="weights/best_pothole.pt",
    )
    print(
        "RoadDamageDetector initialized successfully!",
        f"crack_classes={detector.crack_class_ids}",
        f"device={detector.device}",
    )
