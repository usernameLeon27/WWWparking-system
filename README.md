# Campus Parking Live — local detection prototype

A local dashboard for a campus lot with two independent cameras and an editable top-down map:

1. **Vehicle counting camera** — watches an entrance/exit and counts vehicles crossing editable count lines.
2. **Parking-space occupancy camera** — a separately trained segmentation model that labels each parking space free, occupied or partial.
3. **Layout editor** — a top-down lot plan whose stalls can be filled in from the occupancy camera and recolored as spaces fill.

All detection runs on the computer hosting `server.py`. Camera frames, uploaded clips and screenshots are not sent to a cloud service.

## Run it

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe server.py
```

On macOS/Linux use `python3 -m venv .venv`, `source .venv/bin/activate`, then `python server.py`. Open <http://127.0.0.1:5000>. The first vehicle-camera or video start downloads the YOLO26n weights, so the first run needs internet access; detection itself is local. Press Ctrl+C in the terminal to stop the server.

Run the tests with:

```powershell
.venv\Scripts\python.exe -m unittest test_count_lines.py test_parking_detection.py
```

## Vehicle counting camera (entry/exit)

- Click **Refresh cameras**, pick a camera, and start it, or upload a demo clip. The local server can use any webcam the OS exposes to OpenCV (a phone only if it appears as a webcam). On macOS, allow camera access for Terminal/Python.
- Add up to 16 count lines over the camera image. Drag a line to move it, drag its endpoints to reshape it, and flip its marked **IN** side to match the view. Crossing toward the marked side counts an entry; crossing back counts an exit. Lines are saved in the browser and sent to the local detector. If the page warns about outdated count-line detection, restart `server.py` and reload.
- Supports cars, motorcycles, buses and trucks. It uses a lightweight YOLO model with a position-based tracker; parked vehicles are ignored unless they make a sustained crossing. Overlapping vehicles, low light, fast motion or a camera angle that doesn't show vehicles crossing the line can cause missed or wrong counts.
- **Lot setup** holds the lot capacity, **Cars currently parked** and the alert threshold. The demo buttons add or remove a car manually.

## Train the parking-space detector

The parking detector is separate from the entry/exit counter. Download and extract the [Kaggle parking-space dataset](https://www.kaggle.com/datasets/trainingdatapro/parking-space-detection-dataset) so the folder contains `parking.csv`, `annotations.xml` and `images/`. Check the dataset's license terms before using it. The annotations are polygons labeled free, occupied or partially free.

```powershell
.venv\Scripts\python.exe prepare_parking_dataset.py C:\path\to\parking-dataset --output parking_yolo
.venv\Scripts\python.exe train_parking_detector.py --data parking_yolo\data.yaml
```

Training saves `parking_spaces.pt` in the project folder (model files are git-ignored). Restart `server.py` afterward. The CSV lists 33 images but only 30 have usable annotations, and the preparation script skips the rest. This small, mostly top-down dataset may not generalize to your camera angle, lighting or lot, so validate it on your own camera before relying on counts.

## Parking-space occupancy camera

Pick a camera that isn't used by the vehicle camera and click **Start parking detection** (the same button becomes **Stop detection**). The live feed outlines detected spaces and shows smoothed free/occupied/partial totals.

- **Screenshot → fill layout** builds the layout editor from the current detections: one rectangular stall per detected space, grouped into rows by camera position and ordered left to right. Each stall stays linked to its position in the camera view. This replaces the existing stalls (you are asked to confirm).
- **Edit detections first…** freezes a camera frame so you can fix detections before building the layout: drag on empty space to add a missed spot, drag a box to move it, select a box to mark it free/occupied or delete it, then **Apply to layout**.
- **Upload screenshot…** runs the model on a saved JPG/PNG (up to 15 MB) without the camera running, shows it in the feed area with its detections drawn, and opens the same editor.
- **Update occupancy now** refreshes immediately while the camera runs. With the camera stopped and a layout already captured, it asks for a screenshot, runs the model on it, and updates stall colors and **Cars currently parked**.
- While detection runs, stall colors update automatically by matching live detections to each stall's camera position. Keep the camera fixed after capturing, and recapture if it moves. Screenshots should come from the same fixed view as the captured layout.
- In this camera-linked mode, **Cars currently parked** is set to the number of occupied or partial stalls and the lot capacity to the number of stalls. Entry/exit crossings still adjust the count between camera updates, but the next camera update overwrites it.

## Layout editor

- The default plan has two rows of stalls placed back to back with a drive aisle below and an ENTRY mark. Stalls show car icons when occupied.
- Tools: **Select**, add a parking space, add a drive area, and draw a line. Drag to move items, select one and press **Delete selected** (or the Delete key) to remove it. Deleting or adding stalls updates the lot capacity.
- **Multi-select:** drag on empty space to box-select stalls, or Shift/Ctrl-click to add or remove one. Selected items move and delete together.
- **Snapping:** dragged items snap to neighboring stall edges and gaps, falling back to a 12 px grid. Hold **Alt** to place items freely.
- The layout is saved in the browser (`localStorage`), so it is per browser and per computer. Older layouts saved with a camera background are converted to the clean plan; recapture to relink them to the camera.

## Notes

- This is a class-project prototype, not a production parking system. Validate it with recorded clips and real screenshots before presenting any accuracy figure.
- Dashboard totals from the entry/exit camera and stall status from the occupancy camera are independent measurements and can disagree.
- The built-in Flask server is for local demonstration, not public deployment.
