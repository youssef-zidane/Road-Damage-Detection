# 🛡️ RoadGuard AI — Automated Road Damage Detection & Inspection System

An end-to-end Computer Vision, MLOps, and Commercial Road Inspection platform powered by **YOLOv11m** and **CLAHE** image enhancement. It detects, classifies, geolocates, and scores road surface hazards (**Longitudinal Cracks**, **Transverse Cracks**, **Alligator Cracks**, and **Potholes**) across live camera feeds, recorded trip videos, and road images—generating actionable maintenance reports for municipalities and infrastructure agencies.

---

## 🌐 Live Cloud Deployment
The entire system is fully deployed in the cloud and ready to use directly in the browser with zero local setup required:
* **Interactive Web Dashboard (Frontend):** [RoadGuard AI Live Demo (GitHub Pages)](https://mohameddokun.github.io/Road_Damage_Detector/)
* **Backup Live Mirror:** [RoadGuard AI Mirror](https://aliaa-mohamed47.github.io/Road-Damage-Detection-System/)
* **Cloud Inference API & Swagger Docs (Backend):** [FastAPI on Microsoft Azure Container Apps](https://road-damage-api.lemoncoast-6fffcba2.uaenorth.azurecontainerapps.io/docs)

---

## ✨ Key Commercial & Technical Features
* **Real-Time Live Drive Co-Pilot:** Streams camera feeds via WebSockets (`/ws/live`) directly to the Azure cloud backend for instant hazard detection with real-time audio alerts and visual edge warnings.
* **Image & Video Trip Inspection:** Processes individual road images and full dashcam trip videos with annotated bounding boxes, confidence scores, and frame-by-frame damage breakdowns.
* **Live GPS Hazard Mapping:** Automatically captures device GPS coordinates and plots color-coded severity pins on an interactive dark-mode map.
* **Weighted Severity Scoring (0–100):** Evaluates road condition (`Good`, `Fair`, `Dangerous`) and severity levels (`LOW`, `MEDIUM`, `HIGH`) using a weighted impact model (`Pothole ×35`, `Alligator Crack ×25`, `Linear Cracks ×10`).
* **Before / After Road Comparison:** Interactive split-screen comparison slider and delta analysis table measuring road deterioration or post-maintenance improvement percentages.
* **Persistent Hazard Log & Official Reporting:** Filterable inspection history (`High Severity`, `Potholes D40`, `Today`) with one-click export to **PDF Inspection Reports** (including annotated imagery and GPS coordinates) and **CSV** datasets.

---

## 🏗️ System Architecture
1. **Deep Learning & Preprocessing:** Fine-tuned **YOLOv11m** (`imgsz=800`) enhanced with **CLAHE** (Contrast Limited Adaptive Histogram Equalization) and **Test-Time Augmentation (TTA)** for low-light and shadow resilience.
2. **Experiment Tracking:** All training iterations and class-level progressions tracked and logged via **MLflow**.
3. **Cloud Backend Inference Engine:** Built with **FastAPI**, **OpenCV**, and WebSockets, containerized using **Docker**, and hosted live on **Microsoft Azure Container Apps** (4 GB RAM) — pre-configured and connected automatically to the frontend.
4. **Frontend Dashboard:** Responsive dark-mode web application hosted on **GitHub Pages** integrating **Leaflet.js**, HTML5 Geolocation, Web Audio & Speech Synthesis APIs, and **jsPDF**. Open the live URL or `frontend/index.html` directly in any browser to start inspecting immediately.

---

## 📊 Model Progression & Performance (MLflow Results)
Trained and evaluated on the **RDD2022** dataset across 4 road damage classes:

| Model Version | Key Enhancements | mAP@50 (Overall) | D00 (Longitudinal) | D10 (Transverse) | D20 (Alligator) | D40 (Pothole) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **YOLOv11n** | Baseline (`640px`) | 57.50% | 58.10% | 55.40% | 73.80% | 42.70% |
| **YOLOv11s** | Scaled Architecture (`640px`) | 63.20% | 62.50% | 60.80% | 76.90% | 52.60% |
| **YOLOv11m (Final)** | **CLAHE + Class Balancing + `800px` + TTA** | **68.85%** | **66.40%** | **65.20%** | **79.90%** | **79.89%** |

---

## 📂 Repository Structure
```text
├── backend/              # FastAPI server, WebSocket stream, YOLO + CLAHE pipeline & Dockerfile (Deployed on Azure)
├── frontend/             # Commercial inspection dashboard UI (HTML, CSS, JS) connected to Azure API
├── training_and_mlflow/  # Model training notebooks, MLflow logging scripts & comparison charts
├── demo_results/         # Real-world inference screenshots on unseen test images
├── index.html            # Root redirect to frontend dashboard
└── README.md             # Project documentation and deployment guide
```