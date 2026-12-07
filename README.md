# RoadGuard AI: Automated Road Damage Detection & Inspection System

An end-to-end computer vision, MLOps and road inspection platform powered by **YOLOv11m** and **CLAHE** image enhancement. It detects, classifies, geolocates, scores and estimates repair budgets for road surface hazards (**Longitudinal Cracks**, **Transverse Cracks**, **Alligator Cracks** and **Potholes**) from live camera feeds, recorded trip videos and road images, and generates maintenance reports for municipalities and infrastructure agencies.

---

## Live Cloud Deployment

The system is deployed in the cloud and runs directly in the browser with no local setup:

- **Interactive Web Dashboard (Frontend):** [RoadGuard AI Live Demo (GitHub Pages)](https://mohameddokun.github.io/Road_Damage_Detector/)
- **Cloud Inference API and Swagger Docs (Backend):** [FastAPI on Microsoft Azure Container Apps](https://road-damage-api.lemoncoast-6fffcba2.uaenorth.azurecontainerapps.io/docs)
- **Project Presentation:** [View Presentation Slides (PDF)](presentation/RoadGuard_AI_Graduation_Presentation_Updated.pdf)

---

## Key Features

- **Real-Time Live Drive Co-Pilot:** streams camera frames over WebSockets (`/ws/live`) to the Azure backend for instant hazard detection, with audio alerts and visual edge warnings.
- **Image and Video Trip Inspection:** processes single road images and full dashcam videos, with annotated bounding boxes, confidence scores and frame-by-frame damage breakdowns.
- **Live GPS Hazard Map and 5-Meter Spatial Deduplication:** captures device GPS coordinates, plots color-coded severity pins on an interactive dark-mode map, and applies **Haversine spatial clustering (5 m radius)** so repeated detections of the same hazard merge into one record (`Confirmed ×N`) during traffic stops.
- **Weighted Severity Scoring (0-100):** classifies road condition (`Good`, `Fair`, `Dangerous`) and severity (`LOW`, `MEDIUM`, `HIGH`) with a weighted impact model (`Pothole ×35`, `Alligator Crack ×25`, `Linear Cracks ×10`).
- **Automated Repair Cost Estimator (EGP):** produces real-time, itemized, deduplicated repair budgets in Egyptian Pounds per hazard class (`D00`, `D10`, `D20`, `D40`), with editable unit rates.
- **Before / After Comparison:** split-screen slider and delta table that measure deterioration or post-maintenance improvement.
- **Persistent Hazard Log and Official Reporting:** filterable history (`High Severity`, `Potholes D40`, `Today`) with one-click export to **PDF inspection reports** (annotated images, GPS, severity scores, itemized EGP repair costs) and **CSV**.
- **Model and MLOps Insights Panel:** in-app view of MLflow progression, F1-Confidence, Precision-Confidence and Precision-Recall curves, and the normalized confusion matrix.

---

## System Architecture

1. **Deep learning and preprocessing:** fine-tuned **YOLOv11m** (`imgsz=800`) with **CLAHE** (`clipLimit=2.0`, `tileGridSize=(8,8)` on the LAB lightness channel) for low-light and shadow robustness. Test-Time Augmentation (TTA) is used in the final run.
2. **Experiment tracking:** all training iterations and per-class results are logged with **MLflow**.
3. **Cloud backend:** **FastAPI**, **OpenCV** and WebSockets (`/ws/live`), containerized with **Docker** and hosted on **Microsoft Azure Container Apps** (UAE North, 4 GB RAM).
4. **Frontend dashboard:** responsive dark-mode web app on **GitHub Pages** using **Leaflet.js**, HTML5 Geolocation (with Haversine deduplication), client-side cost budgeting, Web Audio and Speech Synthesis APIs, and **jsPDF**.

---

## Model Progression and Performance (MLflow Results)

Trained and evaluated on the **RDD2022** dataset (4 damage classes). Final model values are from epoch 60 and match the Precision-Recall curve in `training_and_mlflow/`.

| Model Version | Key Enhancements | mAP@50 (Overall) | D00 (Longitudinal) | D10 (Transverse) | D20 (Alligator) | D40 (Pothole) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **YOLOv11n** | Baseline (`640 px`) | 57.50% | 58.10% | 55.40% | 73.80% | 42.70% |
| **YOLOv11s** | Scaled architecture (`640 px`) | 63.20% | 62.50% | 60.80% | 76.90% | 52.60% |
| **YOLOv11m (Final)** | **CLAHE + class balancing + `800 px` + TTA** | **68.85%** | **61.70%** | **61.43%** | **72.35%** | **79.89%** |

Overall improvement: +11.35 points mAP@50; pothole improvement: +37.19 points.

---

## Local Setup

Requirements: Python 3.10+ and the trained weights available to the backend.

```bash
git clone https://github.com/mohameddokun/Road_Damage_Detector.git
cd Road_Damage_Detector/backend
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000
```

- API docs: http://localhost:8000/docs
- Frontend: open `frontend/index.html` in a browser, or use the live URL above. To use your local API, point the frontend's API base URL to `http://localhost:8000`.
- Docker: build from `backend/Dockerfile` (`docker build -t roadguard-api backend/`).

---

## Limitations and Future Work

- **Thin cracks:** longitudinal and transverse cracks (D00/D10, about 61.5% mAP@50) are harder than potholes and alligator cracks; they resemble tar seams and shadows. Planned: pixel-level crack segmentation and Egyptian road data.
- **Training data:** RDD2022 covers six countries; local fine-tuning on Egyptian roads is expected to improve accuracy.
- **Speed:** cloud inference depends on network quality (about 2.7 FPS in our live test). Planned: on-device model (ONNX/TFLite) for real-time Live Drive.
- **GPS accuracy:** pin position depends on the device fix (about ±15 m in our test), so the 5 m deduplication works best with a good fix.
- **Cost estimates:** repair budgets use configurable unit rates and are planning estimates, not contractor quotes.
- **Scale:** a central database so a whole fleet feeds one city map, plus integration with municipal GIS and ticketing systems.

---

## Repository Structure

```text
backend/              FastAPI server, WebSocket stream, YOLO + CLAHE pipeline, Dockerfile (deployed on Azure)
frontend/             Inspection dashboard UI (HTML, CSS, JS) connected to the Azure API
training_and_mlflow/  Training notebooks, MLflow logging scripts, evaluation curves (F1, PR, confusion matrix)
demo_results/         Inference screenshots and UI captures from the live deployment
presentation/         Final graduation defense slides (PDF & PPTX)
index.html            Root redirect to the frontend dashboard
README.md             Project documentation and deployment guide
```

---

## Team

Youssef Mohamed · Aliaa Mohamed · Mohamed Ahmed · Hany Ashraf