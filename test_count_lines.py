from copy import deepcopy
import unittest

from server import app, normalize_count_lines, state, update_count_line_crossing


class CountLineCrossingTests(unittest.TestCase):
    def setUp(self):
        self.line = {
            "id": "C001", "x1": 0.5, "y1": 0.06, "x2": 0.5, "y2": 0.94,
            "entry_side": -1,
        }
        self.state = {}

    def update(self, x, frame):
        return update_count_line_crossing(
            self.state, self.line, x * 1000, 250, width=1000, height=500, frame_no=frame
        )

    def test_one_track_can_count_entry_then_reverse_exit(self):
        self.assertIsNone(self.update(0.40, 1))
        self.assertIsNone(self.update(0.45, 2))
        self.assertIsNone(self.update(0.52, 3))
        self.assertEqual(self.update(0.56, 4), "in")
        self.assertIsNone(self.update(0.60, 5))

        self.assertIsNone(self.update(0.48, 13))
        self.assertEqual(self.update(0.44, 14), "out")

    def test_flipping_entry_side_reverses_crossing_meaning(self):
        self.line["entry_side"] = 1
        self.assertIsNone(self.update(0.40, 1))
        self.assertIsNone(self.update(0.45, 2))
        self.assertIsNone(self.update(0.52, 3))
        self.assertEqual(self.update(0.56, 4), "out")
        self.assertIsNone(self.update(0.48, 13))
        self.assertEqual(self.update(0.44, 14), "in")

    def test_count_line_geometry_is_validated(self):
        lines = normalize_count_lines([self.line, {
            "id": "C002", "x1": 0.2, "y1": 0.1, "x2": 0.8, "y2": 0.1,
            "entry_side": 1,
        }])
        self.assertEqual([line["id"] for line in lines], ["C001", "C002"])
        with self.assertRaises(ValueError):
            normalize_count_lines([{
                "id": "C001", "x1": 0.5, "y1": 0.5, "x2": 0.51, "y2": 0.5,
                "entry_side": 1,
            }])


class CountLineSettingsTests(unittest.TestCase):
    def test_api_accepts_multiple_lines_and_rejects_invalid_updates(self):
        original = deepcopy(state["count_lines"])
        self.addCleanup(state.update, count_lines=original)
        client = app.test_client()
        lines = [
            {"id": "C001", "x1": 0.5, "y1": 0.06, "x2": 0.5, "y2": 0.94, "entry_side": -1},
            {"id": "C002", "x1": 0.2, "y1": 0.1, "x2": 0.8, "y2": 0.1, "entry_side": 1},
        ]
        response = client.post("/api/settings", json={"count_lines": lines})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["count_lines"], lines)

        invalid = [dict(lines[0], x2=0.51, y2=0.06)]
        response = client.post("/api/settings", json={"count_lines": invalid})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(state["count_lines"], lines)


if __name__ == "__main__":
    unittest.main()
