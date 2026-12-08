"""Train the local parking-space segmentation model from prepared annotations."""
from __future__ import annotations

import argparse
import shutil
from pathlib import Path

from ultralytics import YOLO

ROOT = Path(__file__).resolve().parent


def train(
    dataset_yaml: Path,
    base_model: str,
    epochs: int,
    image_size: int,
    batch_size: int,
    output_dir: Path,
) -> Path:
    dataset_yaml = dataset_yaml.resolve()
    if not dataset_yaml.is_file():
        raise FileNotFoundError(f"Dataset config not found: {dataset_yaml}")
    if epochs < 1 or image_size < 320 or batch_size < 1:
        raise ValueError("Epochs and batch size must be positive; image size must be at least 320.")

    model = YOLO(base_model)
    results = model.train(
        data=str(dataset_yaml),
        epochs=epochs,
        imgsz=image_size,
        batch=batch_size,
        workers=0,
        project=str(output_dir.resolve()),
        name="parking-spaces",
        exist_ok=True,
    )
    run_dir = Path(results.save_dir)
    best_weights = run_dir / "weights" / "best.pt"
    if not best_weights.is_file():
        raise FileNotFoundError(f"Training finished without best weights at {best_weights}.")
    destination = ROOT / "parking_spaces.pt"
    shutil.copy2(best_weights, destination)
    return destination


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path("parking_yolo/data.yaml"))
    parser.add_argument("--base-model", default="yolo26n-seg.pt")
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument("--image-size", type=int, default=960)
    parser.add_argument("--batch-size", type=int, default=4)
    parser.add_argument("--output", type=Path, default=Path("parking_training"))
    args = parser.parse_args()
    weights = train(
        args.data, args.base_model, args.epochs, args.image_size,
        args.batch_size, args.output,
    )
    print(f"Saved parking-space model to {weights}")


if __name__ == "__main__":
    main()
