import csv
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from prepare_parking_dataset import CLASS_NAMES, prepare_dataset, read_samples
import server
from server import parking_status_for_label, update_parking_tracks


class ParkingDatasetPreparationTests(unittest.TestCase):
    def create_dataset(self, root):
        image_dir = root / "images"
        image_dir.mkdir()
        for index in range(3):
            (image_dir / f"{index}.png").write_bytes(b"test image")

        annotations = ET.Element("annotations")
        for index in range(3):
            image = ET.SubElement(
                annotations, "image",
                {"name": f"images/{index}.png", "width": "100", "height": "50"},
            )
            polygon = ET.SubElement(image, "polygon", {
                "label": CLASS_NAMES[index],
                "points": "10,5;50,5;50,25;10,25",
                "occluded": "0",
            })
            if index == 2:
                ET.SubElement(polygon, "attribute", {"name": "not_visible"}).text = "true"
                ET.SubElement(image, "polygon", {
                    "label": CLASS_NAMES[index],
                    "points": "20,10;70,10;70,40;20,40",
                    "occluded": "0",
                })
        ET.ElementTree(annotations).write(root / "annotations.xml", encoding="utf-8")
        with (root / "parking.csv").open("w", newline="", encoding="utf-8") as file:
            writer = csv.DictWriter(file, fieldnames=["id", "image", "mask"])
            writer.writeheader()
            for index in range(3):
                writer.writerow({
                    "id": index, "image": f"images/{index}.png", "mask": f"boxes/{index}.png",
                })

    def test_reads_csv_images_and_xml_segmentation_polygons(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            self.create_dataset(root)
            samples = read_samples(root)
            self.assertEqual(len(samples), 3)
            self.assertEqual(samples[0][1][0].split()[0], "0")
            partial_label = samples[2][1][0].split()
            self.assertEqual(partial_label[0], "2")
            self.assertEqual(partial_label[1:], [
                "0.200000", "0.200000", "0.700000", "0.200000",
                "0.700000", "0.800000", "0.200000", "0.800000",
            ])

    def test_prepares_reproducible_train_and_validation_splits(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            source = root / "source"
            source.mkdir()
            self.create_dataset(source)
            output = root / "prepared"
            train_count, validation_count = prepare_dataset(source, output, seed=7)
            repeated_counts = prepare_dataset(source, output, seed=7)
            self.assertEqual(train_count + validation_count, 3)
            self.assertEqual(repeated_counts, (train_count, validation_count))
            self.assertTrue((output / "data.yaml").is_file())
            self.assertTrue(list((output / "labels" / "train").glob("*.txt")))
            self.assertTrue(list((output / "labels" / "val").glob("*.txt")))


class ParkingDetectionStateTests(unittest.TestCase):
    def test_maps_dataset_labels_to_display_states(self):
        self.assertEqual(parking_status_for_label("free_parking_space"), "free")
        self.assertEqual(parking_status_for_label("not_free_parking_space"), "occupied")
        self.assertEqual(parking_status_for_label("partially_free_parking_space"), "partial")
        self.assertIsNone(parking_status_for_label("car"))

    def test_detections_keep_stable_ids_and_smooth_classification(self):
        tracks = {}
        detection = {
            "box": (10, 10, 50, 30), "polygon": [(10, 10), (50, 10), (50, 30)],
            "status": "free", "confidence": 0.9,
        }
        tracks, next_id = update_parking_tracks(tracks, [detection], 1, 1)
        tracks, next_id = update_parking_tracks(tracks, [detection], 2, next_id)
        self.assertEqual(next_id, 2)
        self.assertEqual(tracks[1]["stable_status"], "free")

        changed = dict(detection, status="occupied")
        tracks, next_id = update_parking_tracks(tracks, [changed], 3, next_id)
        self.assertEqual(tracks[1]["stable_status"], "free")
        tracks, next_id = update_parking_tracks(tracks, [changed], 4, next_id)
        tracks, next_id = update_parking_tracks(tracks, [changed], 5, next_id)
        self.assertEqual(tracks[1]["stable_status"], "occupied")

    def test_api_reports_missing_model_instead_of_starting_camera(self):
        original_model_path = server.PARKING_MODEL_PATH
        server.PARKING_MODEL_PATH = Path("missing-parking-model-for-test.pt")
        self.addCleanup(setattr, server, "PARKING_MODEL_PATH", original_model_path)
        client = server.app.test_client()
        status = client.get("/api/parking/status")
        self.assertFalse(status.get_json()["model_ready"])
        response = client.post("/api/parking/start", json={"camera_index": 1})
        self.assertEqual(response.status_code, 400)
        self.assertIn("train_parking_detector.py", response.get_json()["error"])

    def test_parking_screenshot_requires_active_camera_and_is_not_in_status_json(self):
        original = dict(server.parking_state)
        self.addCleanup(server.parking_state.update, original)
        client = server.app.test_client()

        missing = client.get("/api/parking/snapshot")
        self.assertEqual(missing.status_code, 409)

        server.parking_state.update(active=True, snapshot_jpeg=b"jpeg-data")
        snapshot = client.get("/api/parking/snapshot")
        self.assertEqual(snapshot.status_code, 200)
        self.assertEqual(snapshot.mimetype, "image/jpeg")
        self.assertEqual(snapshot.data, b"jpeg-data")
        self.assertNotIn("snapshot_jpeg", client.get("/api/parking/status").get_json())

    def test_analyze_upload_returns_normalized_detections(self):
        import io
        import cv2
        import numpy as np

        class FakeTensor:
            def __init__(self, values):
                self.values = values

            def __getitem__(self, index):
                return self

            def item(self):
                return self.values[0]

            def tolist(self):
                return self.values

        class FakeBox:
            cls = FakeTensor([0])
            conf = FakeTensor([0.9])
            xyxy = FakeTensor([10.0, 20.0, 50.0, 60.0])

        class FakeResult:
            names = {0: "free_parking_space"}
            boxes = [FakeBox()]

        class FakeModel:
            def predict(self, *args, **kwargs):
                return [FakeResult()]

        original = server.parking_upload_detector
        server.parking_upload_detector = FakeModel()
        self.addCleanup(setattr, server, "parking_upload_detector", original)
        original_path = server.PARKING_MODEL_PATH
        server.PARKING_MODEL_PATH = Path(__file__)
        self.addCleanup(setattr, server, "PARKING_MODEL_PATH", original_path)
        client = server.app.test_client()

        ok, jpeg = cv2.imencode(".jpg", np.zeros((100, 200, 3), dtype=np.uint8))
        response = client.post(
            "/api/parking/analyze",
            data={"image": (io.BytesIO(jpeg.tobytes()), "lot.jpg")},
            content_type="multipart/form-data",
        )
        self.assertEqual(response.status_code, 200)
        detection = response.get_json()["detections"][0]
        self.assertEqual(detection["status"], "free")
        self.assertAlmostEqual(detection["x"], 0.05)
        self.assertAlmostEqual(detection["h"], 0.4)

        bad = client.post(
            "/api/parking/analyze",
            data={"image": (io.BytesIO(b"not an image"), "lot.jpg")},
            content_type="multipart/form-data",
        )
        self.assertEqual(bad.status_code, 400)

    def test_vehicle_camera_cannot_claim_parking_camera_device(self):
        original = dict(server.parking_state)
        self.addCleanup(server.parking_state.update, original)
        server.parking_state.update(active=True, camera_index=2)
        response = server.app.test_client().post(
            "/api/camera/start", json={"camera_index": 2}
        )
        self.assertEqual(response.status_code, 409)


if __name__ == "__main__":
    unittest.main()
