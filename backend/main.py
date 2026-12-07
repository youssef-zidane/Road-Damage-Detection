import base64
import json
import os
import shutil
import uuid

import cv2
import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from tracker import RoadDamageDetector

app = FastAPI(title="Road Damage Detection API", version="0.2.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

os.makedirs("outputs", exist_ok=True)
os.makedirs("temp_uploads", exist_ok=True)
app.mount("/outputs", StaticFiles(directory="outputs"), name="outputs")

detector = RoadDamageDetector(
    crack_weights_path="weights/best.pt",
    pothole_weights_path="weights/best_pothole.pt",
)


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/predict/image")
async def predict_image(
    file: UploadFile = File(...),
    conf: float = Form(0.33),
):
    raw = await file.read()
    arr = np.frombuffer(raw, np.uint8)
    frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if frame is None:
        raise HTTPException(status_code=400, detail="Invalid image file.")

    annotated, counts, fps, road_condition = detector.predict_frame(frame, conf=conf)
    out_name = f"{uuid.uuid4().hex}.jpg"
    out_path = os.path.join("outputs", out_name)
    cv2.imwrite(out_path, annotated)

    return {
        "counts": counts,
        "fps": fps,
        "road_condition": road_condition,
        "conf": round(max(0.05, min(0.95, float(conf))), 2),
        "output_url": f"/outputs/{out_name}",
    }


@app.post("/predict/video")
async def predict_video(
    file: UploadFile = File(...),
    conf: float = Form(0.33),
):
    ext = os.path.splitext(file.filename or "video.mp4")[1] or ".mp4"
    temp_in = os.path.join("temp_uploads", f"{uuid.uuid4().hex}{ext}")
    out_name = f"{uuid.uuid4().hex}.mp4"
    out_path = os.path.join("outputs", out_name)

    try:
        with open(temp_in, "wb") as buf:
            shutil.copyfileobj(file.file, buf)

        stats = detector.process_video(temp_in, out_path, conf=conf)
        return {
            **stats,
            "video_url": f"/outputs/{out_name}",
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    finally:
        if os.path.exists(temp_in):
            os.remove(temp_in)


@app.websocket("/ws/live")
async def ws_live(websocket: WebSocket, conf: float = Query(0.33)):
    await websocket.accept()
    current_conf = max(0.05, min(0.95, float(conf)))
    tracker = detector.create_tracker(pothole_min_hits=2)
    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break

            # Allow live threshold updates without restarting the camera
            if message.get("text"):
                try:
                    data = json.loads(message["text"])
                    if "conf" in data:
                        current_conf = max(0.05, min(0.95, float(data["conf"])))
                except (ValueError, TypeError):
                    pass
                continue

            frame_bytes = message.get("bytes")
            if not frame_bytes:
                continue

            arr = np.frombuffer(frame_bytes, np.uint8)
            frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            if frame is None:
                continue

            annotated, counts, fps, road_condition = detector.predict_frame(frame, conf=current_conf, tracker=tracker)
            _, encoded = cv2.imencode(".jpg", annotated, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
            b64_frame = base64.b64encode(encoded.tobytes()).decode("utf-8")

            await websocket.send_json({
                "counts": counts,
                "fps": fps,
                "road_condition": road_condition,
                "conf": round(current_conf, 2),
                "frame": b64_frame,
            })
    except WebSocketDisconnect:
        pass