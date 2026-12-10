# 🛣️ RoadGuard AI: Intelligent Road Damage Detection & Inspection System

An end-to-end computer vision, MLOps, and road inspection platform powered by a **Dual-Model YOLOv11 Routing Architecture**, **LAB-Space CLAHE** image enhancement, and **motion-aware multi-object tracking**. It detects, classifies, tracks, geolocates, scores, and estimates repair budgets for road surface hazards (**Longitudinal Cracks `D00`**, **Transverse Cracks `D10`**, **Alligator Cracks `D20`**, and **Potholes `D40`**) from live camera feeds, recorded trip videos, and road images, generating official maintenance reports for municipalities and infrastructure agencies.

---

## 🌐 Live Cloud Deployment

The entire system is fully deployed in the cloud and runs directly in any web or mobile browser with zero setup required:

* **Interactive Web Dashboard (Frontend):** [RoadGuard AI Live Demo (GitHub Pages)](https://mohameddokun.github.io/Road_Damage_Detector/)
* **Cloud Inference API & Swagger Docs (Backend):** [FastAPI on Microsoft Azure Container Apps](https://road-damage-api.lemoncoast-6fffcba2.uaenorth.azurecontainerapps.io/docs)
* **Graduation Defense Presentation:** [View Presentation Slides (PDF)](presentation/RoadGuard_AI_Graduation_Presentation_Updated.pdf)

---

## 📸 System & Dashboard Preview

| Live Inspection, Severity & EGP Budget | GPS Hazard Map & 5m Spatial Deduplication |
| :---: | :---: |
| ![Repair Budget and Weighted Severity](demo_results/01_repair_budget_severity.png) | ![Mobile GPS Map and Deduplication](demo_results/02_mobile_gps_deduplication.jpg) |
| *Real-time itemized repair cost estimator (EGP), weighted severity gauge (0–100), and one-click PDF/CSV export.* | *Interactive dark-mode Leaflet map with Haversine 5 m spatial clustering (`Confirmed ×N`) during traffic stops.* |

---

## ✨ Key Features

* **Dual-Model Specialist Inference (`RoadDamageDetector`):** Combines a dedicated **Crack Specialist** (`YOLOv11m` at `800 px` with LAB-space CLAHE for `D00`, `D10`, `D20`) and a dedicated **Pothole Specialist** (`YOLOv11s` at `640 px` on raw BGR for `D40` — **88.0% mAP@50**), with cross-model IoU duplicate suppression (`IoU ≥ 0.70`).
* **Motion-Aware Damage Tracking (`DamageTracker`):** Tracks hazards across video and live stream frames using EMA velocity-predicted IoU and size-gated center-distance matching, requiring 2 consecutive hits (`pothole_min_hits=2`) to confirm potholes and eliminate false positives.
* **Real-Time Live Drive Co-Pilot:** Streams camera frames over persistent WebSockets (`/ws/live`) to the Azure backend for instant hazard detection, with spoken voice alerts, audio chimes, and visual screen-edge warnings.
* **Image & Video Trip Inspection:** Processes single road images and full dashcam videos, producing annotated bounding boxes, track IDs, confidence scores, and deduplicated damage counts.
* **Live GPS Hazard Map & 5-Meter Spatial Deduplication:** Captures device GPS coordinates, plots color-coded severity pins (`LOW`, `MEDIUM`, `HIGH`), and applies **Haversine spatial clustering (5 m radius)** so repeated detections of the same hazard merge into one record (`Confirmed ×N`).
* **Weighted Severity Scoring (0–100):** Classifies road condition (`Good`, `Fair`, `Dangerous`) and severity level using a bounding-box-scaled weighted impact model (`Pothole ×35`, `Alligator Crack ×25`, `Linear Cracks ×10`).
* **Automated Repair Cost Estimator (EGP):** Produces real-time, itemized, deduplicated repair budgets in Egyptian Pounds per hazard class, with customizable unit rates.
* **Before / After Verification:** Interactive split-screen slider and delta table measuring road deterioration or post-maintenance improvement (`-100%` severity reduction).
* **Persistent Hazard Log & Official Reporting:** Filterable inspection history (`High Severity`, `Potholes D40`, `Today`) with one-click export to **PDF inspection reports** (annotated photos, GPS, severity scores, EGP costs) and **CSV**.
* **In-App Model & MLOps Insights:** Interactive modal showcasing MLflow progression across all 4 models, Precision-Recall curves, F1-Confidence curves, and normalized confusion matrices.

---

## 🏗️ System Architecture

1. **Dual-Model Deep Learning & Preprocessing (`backend/tracker.py`):**
   * **Crack Specialist (`YOLOv11m`, `imgsz=800`):** Applies **LAB-Space CLAHE** (`clipLimit=2.0`, `tileGridSize=(8,8)`) on the lightness (`L`) channel only to preserve color integrity while revealing thin cracks under shadows and glare.
   * **Pothole Specialist (`YOLOv11s`, `imgsz=640`):** Trained exclusively on `Roboflow Pothole-10` for `D40` pothole detection on raw BGR frames (`88.0% mAP@50`, `0.84 F1`), merged with crack detections via cross-model IoU suppression (`≥ 0.70`).
2. **Temporal Multi-Object Tracking:** Custom `DamageTracker` with smoothed velocity estimation, IoU matching, and multi-hit confirmation for video and live streams.
3. **Experiment Tracking (MLflow):** All 4 training stages, hyperparameters, per-class metrics, and evaluation artifacts are tracked and versioned via **MLflow**.
4. **Cloud Backend (`backend/main.py`):** **FastAPI**, **OpenCV**, and WebSockets (`/ws/live`) with thread-safe tracker state, containerized with **Docker** and hosted on **Microsoft Azure Container Apps** (UAE North, 4 GB RAM).
5. **Frontend Dashboard (`frontend/`):** Responsive dark/light web app hosted on **GitHub Pages** using **Leaflet.js**, HTML5 Geolocation + Haversine deduplication, client-side EGP budgeting, Web Audio / Speech Synthesis APIs, and **jsPDF**.

---

## 📊 Model Progression & Performance (MLflow Results)

Evaluated across 4 iterative experiments tracked on **MLflow**, progressing from a single lightweight baseline (`YOLOv11n`) to a specialized **Dual-Model Architecture** (`YOLOv11m` Crack Specialist on RDD2022 + `YOLOv11s` Pothole Specialist on Roboflow Pothole-10):

| Stage & Model | Dataset & Key Enhancements | Headline / Overall mAP@50 | Pothole (`D40`) | Alligator (`D20`) | Transverse (`D10`) | Longitudinal (`D00`) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **1. YOLOv11n (Baseline)** | RDD2022 (`640 px`) | 57.50% | 42.70% | 65.00% | 52.00% | 53.00% |
| **2. YOLOv11s (Scaled)** | RDD2022 (`640 px`, tuned) | 63.47% | 51.30% | 67.40% | 58.20% | 61.00% |
| **3. YOLOv11m (Crack Specialist)** | RDD2022 (`800 px` + LAB CLAHE + TTA) | **68.85%** *(68.6% Prod)* | 79.89% *(Dev)* | **72.35%** | **61.43%** | **61.73%** |
| **4. YOLOv11s (Pothole Specialist)** | Roboflow Pothole-10 (`640 px`, `D40` Exclusive) | **88.00%** *(F1: 0.84)* | **88.00%** | — | — | — |

* **Pothole (`D40`) Accuracy Gain:** **+45.30 points** mAP@50 (`42.70%` → `88.00%`, `96%` confusion matrix recall).
* **Headline mAP@50 Gain:** **+30.50 points** (`57.50%` → `88.00%`).

### 📈 Training Curves & Evaluation Artifacts

| 4-Model Class Progression (MLflow) | In-App MLOps Insights Dashboard |
| :---: | :---: |
| ![Model Progression Chart](training_and_mlflow/per_class_progression_chart.png) | ![In-App MLOps Insights](demo_results/03_mlops_insights_curves.png) |

| Pothole Specialist PR Curve (`88.0% mAP@50`) | Pothole Specialist Confusion Matrix (`96% Recall`) |
| :---: | :---: |
| ![Pothole PR Curve](training_and_mlflow/pothole_BoxPR_curve.png) | ![Pothole Confusion Matrix](training_and_mlflow/pothole_confusion_matrix_normalized.png) |

| Crack Specialist PR Curve (`YOLOv11m`) | Crack Specialist Normalized Confusion Matrix |
| :---: | :---: |
| ![Crack PR Curve](training_and_mlflow/BoxPR_curve.png) | ![Crack Confusion Matrix](training_and_mlflow/confusion_matrix_normalized.png) |

---

## ⚠️ Limitations & Future Work

* **Hairline Linear Cracks:** Longitudinal and transverse cracks (`D00`/`D10`, ~61.5% mAP@50) visually resemble tar seams and shadows. *Planned:* pixel-level crack segmentation and local fine-tuning on Egyptian road imagery.
* **Edge Inference Speed:** Cloud CPU execution depends on network latency and dual-model inference (~2.7 FPS in live tests). *Planned:* quantized on-device models (`ONNX` / `TFLite`) for real-time mobile Live Drive.
* **GPS Precision:** Pin placement relies on consumer device GPS (±15 m typical accuracy); future integration with RTK/IMU sensors will tighten spatial clustering.
* **Enterprise Fleet Scale:** Connecting multiple municipal vehicles to a centralized spatial database and GIS ticketing workflow.

---

## 📁 Repository Structure

```text
├── backend/              # FastAPI server, WebSocket (/ws/live), Dual-Model detector & DamageTracker, Dockerfile
├── frontend/             # Inspection dashboard UI (HTML, CSS, JS) connected to Azure Container Apps
├── training_and_mlflow/  # Training notebooks, MLflow logging scripts, PR/F1 curves & confusion matrices
├── demo_results/         # Live deployment screenshots (budgeting, GPS map, MLOps insights)
├── presentation/         # Graduation defense slides (PPTX & PDF)
├── index.html            # Root redirect to the frontend dashboard
└── README.md             # Project documentation & deployment guide
```
---

## Team

Youssef Mohamed · Aliaa Mohamed · Mohamed Ahmed · Hany Ashraf