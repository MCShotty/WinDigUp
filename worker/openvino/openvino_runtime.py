"""Run each graph on the chosen Intel NPU or integrated GPU.

The tokenizer, image decoder/resizer and audio feature extractor are host preprocessing. No PyTorch model is
loaded by this module. AUTO, HETERO, CPU and software inference are deliberately unavailable.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re

import numpy as np


def digest(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def bundle_id(manifest: dict) -> str:
    return hashlib.sha256(json.dumps({k: v for k, v in manifest.items() if k != "bundle_id"},
                                     sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def only_npu(devices) -> bool:
    return bool(devices) and all(re.fullmatch(r"NPU(?:\.\d+)?", str(d)) for d in devices)


def integrated_gpus(core) -> list[dict]:
    try:
        # Core.available_devices abbreviates a single adapter as GPU. The plugin retains the device number.
        ids = core.get_property("GPU", "AVAILABLE_DEVICES")
    except RuntimeError:
        return []
    devices = []
    for device_id in ids:
        if not re.fullmatch(r"[0-9]+", device_id):
            continue
        target = f"GPU.{device_id}"
        try:
            kind = core.get_property(target, "DEVICE_TYPE")
            if str(getattr(kind, "name", kind)).upper().split(".")[-1] != "INTEGRATED":
                continue
            raw_uuid = core.get_property(target, "DEVICE_UUID")
            uuid = raw_uuid.hex() if isinstance(raw_uuid, bytes) else str(raw_uuid).lower().replace("-", "")
            name = core.get_property(target, "FULL_DEVICE_NAME").strip()
        except RuntimeError:
            continue
        if not re.fullmatch(r"[0-9a-f]{32}", uuid) or not int(uuid, 16) or "intel" not in name.lower():
            continue
        devices.append({"id": target, "name": name, "stableID": f"OVGPU-{uuid}"})
    return [device for device in devices if sum(d["stableID"] == device["stableID"] for d in devices) == 1]


def select_igpu(core, stable_id: str) -> dict:
    for device in integrated_gpus(core):
        if device["stableID"] == stable_id:
            return device
    raise RuntimeError("The selected Intel integrated GPU is unavailable in OpenVINO. Check setup and select it again.")


def verify_execution(compiled, device: str) -> None:
    devices = compiled.get_property("EXECUTION_DEVICES")
    matches = only_npu(devices) if device == "NPU" else bool(devices) and list(devices) == [device]
    if not matches:
        raise RuntimeError(f"Expected exclusive {device} execution, got {devices!r}. CPU fallback disabled.")


def compile_graph(core, model, name: str, device: str):
    if device != "NPU" and not re.fullmatch(r"GPU\.\d+", device):
        raise ValueError(f"An explicit Intel accelerator is required, got {device!r}")
    # The NPU wrapper can partition graphs onto the CPU.
    config = {"NPU_USE_NPUW": False} if device == "NPU" else {"INFERENCE_PRECISION_HINT": "f32"}
    supported = core.query_model(model, device, config)

    def assigned(target):
        return only_npu([target]) if device == "NPU" else target == device

    unsupported = {op.get_type_name() for op in model.get_ops()
        if op.get_type_name() not in ("Parameter", "Result", "Constant")
        and not assigned(supported.get(op.get_friendly_name(), ""))}
    if unsupported:
        raise RuntimeError(f"{device} does not support {name}: {', '.join(sorted(unsupported))}. CPU fallback disabled.")
    compiled = core.compile_model(model, device, {**config, "PERFORMANCE_HINT": "LATENCY", "ENABLE_PROFILING": True})
    verify_execution(compiled, device)
    if device != "NPU" and compiled.get_property("INFERENCE_PRECISION_HINT").get_type_name() != "f32":
        raise RuntimeError(f"{device} did not retain FP32 precision for {name}.")
    return compiled


def read_manifest(folder: Path) -> dict:
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("format") != 1 or manifest.get("model") != "google/embeddinggemma-2":
        raise ValueError("Expected a DigUp EmbeddingGemma 2 OpenVINO bundle, format 1")
    if manifest.get("bundle_id") != bundle_id(manifest):
        raise ValueError("Model manifest fingerprint is invalid; export the bundle again")
    if manifest.get("dim") != 768:
        raise ValueError("EmbeddingGemma 2 output must have 768 dimensions")
    return manifest


def validate_bundle(folder: Path) -> dict:
    manifest = read_manifest(folder)
    for name, expected in manifest["files"].items():
        path = (folder / name).resolve()
        if not path.is_relative_to(folder.resolve()) or not path.is_file() or digest(path) != expected:
            raise ValueError(f"Missing or changed bundle file: {name}")
    required = {"tokens-query", "tokens-index", "text-query", "text-index", "audio"}
    required.update(f"vision-{budget}" for budget in (70, 140, 280, 560, 1120))
    if not required.issubset(manifest["graphs"]):
        raise ValueError("Bundle must contain text, vision and audio graphs, including all image budgets")
    for entry in manifest["graphs"].values():
        for name in (entry["file"], str(Path(entry["file"]).with_suffix(".bin")), entry["fixture"]):
            if name not in manifest["files"]:
                raise ValueError(f"Unverified graph or fixture: {name}")
    return manifest


def check_parity(actual, reference, name: str) -> None:
    a, b = np.asarray(actual), np.asarray(reference)
    if a.shape != b.shape or not np.isfinite(a).all():
        raise RuntimeError(f"OpenVINO parity failed for {name}: invalid shape or non-finite values")
    if a.dtype == np.bool_ or b.dtype == np.bool_:
        if not np.array_equal(a, b):
            raise RuntimeError(f"OpenVINO parity failed for {name}: different mask")
        return
    a, b = a.astype(np.float64).ravel(), b.astype(np.float64).ravel()
    norm_a, norm_b = np.linalg.norm(a), np.linalg.norm(b)
    if not norm_b:
        valid = np.allclose(a, b, atol=1e-5)
    else:
        cosine = np.dot(a, b) / (norm_a * norm_b) if norm_a else 0
        valid = cosine >= 0.999 and np.linalg.norm(a - b) / norm_b <= 0.02
    if not valid:
        raise RuntimeError(f"OpenVINO parity failed for {name}. Check model and driver compatibility.")


class OpenVINORuntime:
    def __init__(self, folder: str | Path, text_only: bool = False, *, intel_igpu: str | None = None, core=None):
        if core is None:
            import openvino as ov
            core = ov.Core()
        self.igpu = select_igpu(core, intel_igpu) if intel_igpu is not None else None
        self.device = self.igpu["id"] if self.igpu is not None else "NPU"
        if self.device == "NPU" and not any(only_npu([device]) for device in core.available_devices):
            raise RuntimeError("Intel NPU not found. Install the Intel NPU driver and check setup again.")
        self.folder = Path(folder).resolve()
        self.manifest = validate_bundle(self.folder)
        self.text_only = text_only
        self.graphs = {}
        role = "query" if text_only else "index"
        names = [f"tokens-{role}", f"text-{role}"]
        if not text_only:
            names += [f"vision-{budget}" for budget in (70, 140, 280, 560, 1120)] + ["audio"]
        for name in names:
            entry = self.manifest["graphs"][name]
            model = core.read_model(str(self.folder / entry["file"]))
            compiled = compile_graph(core, model, name, self.device)
            self.graphs[name] = compiled.create_infer_request()
            with np.load(self.folder / entry["fixture"], allow_pickle=False) as fixture:
                inputs = {key: fixture[f"input-{key}"] for key in entry["inputs"]}
                results = self.run(name, inputs)
                for i, result in enumerate(results):
                    check_parity(result, fixture[f"output-{i}"], f"{name}/{i}")
        from transformers import AutoProcessor
        self.processor = AutoProcessor.from_pretrained(str(self.folder / "processor"), local_files_only=True,
                                                       trust_remote_code=False)
        self.processor.tokenizer.padding_side = "right"
        self.role = role
        self.length = self.manifest["lengths"][role]

    def run(self, name: str, inputs: dict) -> list[np.ndarray]:
        request = self.graphs[name]
        verify_execution(request.get_compiled_model(), self.device)
        result = request.infer(inputs)
        for item in request.profiling_info:
            if "CPU" in item.exec_type.upper():
                raise RuntimeError(f"CPU execution reported for {name}/{item.node_name}; inference rejected")
        return [np.array(result[output], copy=True) for output in request.get_compiled_model().outputs]

    def _text_inputs(self, encoded: dict, features=None, token_id=None) -> dict:
        ids = np.asarray(encoded["input_ids"], dtype=np.int64).copy()
        mask = np.asarray(encoded["attention_mask"], dtype=np.int64)
        placeholders = ids == token_id if token_id is not None else None
        if placeholders is not None:
            ids[placeholders] = self.processor.tokenizer.pad_token_id
        rows = self.run(f"tokens-{self.role}", {"input_ids": ids})[0]
        if features is not None:
            if int(placeholders.sum()) != len(features):
                raise ValueError("Media token count differs from the OpenVINO encoder output. The input was truncated.")
            rows[placeholders] = features  # copy encoder rows, no host embedding/projection/normalization
        return {"inputs_embeds": rows, "attention_mask": mask}

    def _vector(self, encoded, features=None, token_id=None):
        vector = self.run(f"text-{self.role}", self._text_inputs(encoded, features, token_id))[0]
        if vector.shape != (1, 768) or not np.isfinite(vector).all() or abs(np.linalg.norm(vector) - 1) >= 0.005:
            raise RuntimeError("OpenVINO returned an invalid embedding")
        return vector[0]

    def texts(self, texts: list[str]) -> list[np.ndarray]:
        return [self._vector(self.processor.tokenizer(text, padding="max_length", truncation=True,
                    max_length=self.length, return_tensors="np")) for text in texts]

    def image(self, path: str, budget: int):
        if self.text_only:
            raise ValueError("Text-only worker cannot encode images")
        if budget not in (70, 140, 280, 560, 1120):
            raise ValueError("Unsupported image budget")
        from PIL import Image, ImageOps
        with Image.open(path) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
        encoded = self.processor(images=image, return_tensors="np",
            images_kwargs={"max_soft_tokens": budget},
            text_kwargs={"padding": "max_length", "max_length": self.length, "truncation": True})
        features, valid = self.run(f"vision-{budget}", {"pixel_values": np.asarray(encoded["pixel_values"], dtype=np.float32),
            "pixel_position_ids": np.asarray(encoded["image_position_ids"], dtype=np.int64)})
        token_id = self.processor.image_token_id
        return self._vector(encoded, features[valid.astype(bool)], token_id)

    def audio(self, path: str):
        if self.text_only:
            raise ValueError("Text-only worker cannot encode audio")
        import soundfile as sf
        audio, rate = sf.read(path, dtype="float32", always_2d=True, frames=480_000)
        if rate != 16_000 or audio.shape[1] != 1:
            raise ValueError("Expected the helper's mono 16 kHz WAV; resample before inference")
        if not len(audio):
            raise ValueError("Audio is empty")
        encoded = self.processor(audio=audio[:, 0], sampling_rate=rate, return_tensors="np",
            audio_kwargs={"padding": "max_length", "max_length": 480_000, "truncation": True},
            text_kwargs={"padding": "max_length", "max_length": self.length, "truncation": True})
        features, mask = self.run("audio", {
            "input_features": np.asarray(encoded["input_features"], dtype=np.float32),
            "input_features_mask": np.asarray(encoded["input_features_mask"], dtype=np.bool_)})
        return self._vector(encoded, features[mask.astype(bool)], self.processor.audio_token_id)
