"""Convert the Kaggle parking-space polygons into a YOLO segmentation dataset."""
from __future__ import annotations

import argparse
import csv
import random
import shutil
import warnings
import xml.etree.ElementTree as ET
from pathlib import Path


CLASS_NAMES = (
    "free_parking_space",
    "not_free_parking_space",
    "partially_free_parking_space",
)
CLASS_IDS = {name: index for index, name in enumerate(CLASS_NAMES)}


def _read_csv_images(dataset_root: Path) -> set[str] | None:
    csv_path = dataset_root / "parking.csv"
    if not csv_path.exists():
        return None
    with csv_path.open(newline="", encoding="utf-8-sig") as file:
        reader = csv.DictReader(file)
        if not reader.fieldnames or "image" not in reader.fieldnames:
            raise ValueError("parking.csv must contain an 'image' column.")
        return {row["image"].replace("\\", "/") for row in reader if row.get("image")}


def _polygon_points(polygon: ET.Element, width: int, height: int) -> list[tuple[float, float]]:
    raw_points = polygon.get("points", "")
    points = []
    for pair in raw_points.split(";"):
        try:
            x, y = (float(value) for value in pair.split(",", 1))
        except (ValueError, TypeError):
            continue
        x = min(max(x, 0.0), float(width))
        y = min(max(y, 0.0), float(height))
        points.append((x / width, y / height))
    if len(set(points)) < 3:
        return []
    area = sum(
        x1 * y2 - x2 * y1
        for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1])
    )
    return points if abs(area) > 1e-8 else []


def read_samples(dataset_root: Path) -> list[tuple[Path, list[str]]]:
    dataset_root = dataset_root.resolve()
    annotation_path = dataset_root / "annotations.xml"
    if not annotation_path.is_file():
        raise ValueError(f"Dataset annotation file not found: {annotation_path}")
    csv_images = _read_csv_images(dataset_root)
    root = ET.parse(annotation_path).getroot()
    samples = []
    annotated_images = set()

    for image in root.findall("image"):
        image_name = (image.get("name") or "").replace("\\", "/")
        if not image_name or (csv_images is not None and image_name not in csv_images):
            continue
        image_path = (dataset_root / image_name).resolve()
        if not image_path.is_relative_to(dataset_root):
            raise ValueError(f"Image path escapes the dataset directory: {image_name}")
        if not image_path.is_file():
            raise ValueError(f"Image referenced by annotations is missing: {image_name}")
        try:
            width, height = int(image.get("width", "0")), int(image.get("height", "0"))
        except ValueError as exc:
            raise ValueError(f"Invalid image dimensions for {image_name}.") from exc
        if width <= 0 or height <= 0:
            raise ValueError(f"Invalid image dimensions for {image_name}.")

        labels = []
        for polygon in image.findall("polygon"):
            class_id = CLASS_IDS.get(polygon.get("label", ""))
            if class_id is None or polygon.get("occluded") == "1":
                continue
            not_visible = next((attribute.text for attribute in polygon.findall("attribute")
                                if attribute.get("name") == "not_visible"), "false")
            if (not_visible or "").strip().lower() == "true":
                continue
            points = _polygon_points(polygon, width, height)
            if points:
                coordinates = " ".join(
                    f"{value:.6f}" for point in points for value in point
                )
                labels.append(f"{class_id} {coordinates}")
        if labels:
            samples.append((image_path, labels))
            annotated_images.add(image_name)

    if csv_images is not None and csv_images - annotated_images:
        warnings.warn(
            f"Skipping {len(csv_images - annotated_images)} CSV images without usable "
            "parking-space polygons.",
            RuntimeWarning,
            stacklevel=2,
        )
    if len(samples) < 2:
        raise ValueError("At least two annotated images are required for train/validation splits.")
    return samples


def prepare_dataset(
    dataset_root: Path,
    output_root: Path,
    validation_fraction: float = 0.2,
    seed: int = 42,
) -> tuple[int, int]:
    if not 0.05 <= validation_fraction <= 0.5:
        raise ValueError("Validation fraction must be between 0.05 and 0.5.")
    samples = read_samples(dataset_root)
    random.Random(seed).shuffle(samples)
    validation_count = max(1, round(len(samples) * validation_fraction))
    validation_samples = samples[:validation_count]
    training_samples = samples[validation_count:]

    output_root = output_root.resolve()
    for split, split_samples in (("train", training_samples), ("val", validation_samples)):
        image_dir = output_root / "images" / split
        label_dir = output_root / "labels" / split
        image_dir.mkdir(parents=True, exist_ok=True)
        label_dir.mkdir(parents=True, exist_ok=True)
        used_names = set()
        for image_path, labels in split_samples:
            destination = image_dir / image_path.name
            if image_path.name in used_names:
                raise ValueError(f"Duplicate image filename in dataset: {image_path.name}")
            used_names.add(image_path.name)
            shutil.copy2(image_path, destination)
            (label_dir / f"{image_path.stem}.txt").write_text(
                "\n".join(labels) + "\n", encoding="utf-8"
            )

    yaml_names = "\n".join(f"  {index}: {name}" for index, name in enumerate(CLASS_NAMES))
    dataset_yaml = (
        f"path: '{output_root.as_posix()}'\n"
        "train: images/train\n"
        "val: images/val\n"
        f"names:\n{yaml_names}\n"
    )
    (output_root / "data.yaml").write_text(dataset_yaml, encoding="utf-8")
    return len(training_samples), len(validation_samples)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path, help="Extracted Kaggle dataset directory")
    parser.add_argument("--output", type=Path, default=Path("parking_yolo"))
    parser.add_argument("--validation-fraction", type=float, default=0.2)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    training_count, validation_count = prepare_dataset(
        args.dataset, args.output, args.validation_fraction, args.seed
    )
    print(
        f"Prepared {training_count} training and {validation_count} validation images "
        f"in {args.output.resolve()}."
    )
    print(f"Dataset config: {(args.output.resolve() / 'data.yaml')}")


if __name__ == "__main__":
    main()
