#!/usr/bin/env python3
"""DigUp JSON-lines embedding worker for Intel OpenVINO accelerators."""
import argparse
import base64
import hashlib
from importlib.util import find_spec
import json
from pathlib import Path
import sys
import time

# -I intentionally excludes the script directory. Add only our bundled code, never the current directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))


def reply(value):
    print(json.dumps(value, ensure_ascii=True, allow_nan=False), flush=True)


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--models", required=True)
    parser.add_argument("--text-only", action="store_true")
    parser.add_argument("--intel-igpu")
    parser.add_argument("--check", choices=("openvino-npu", "openvino-igpu"))
    args = parser.parse_args()
    started = time.monotonic()
    try:
        import openvino as ov
        from openvino_runtime import OpenVINORuntime, integrated_gpus, only_npu, read_manifest
        core = ov.Core()
        if args.check:
            for dependency in ("transformers", "PIL", "soundfile", "torch", "torchvision"):
                if find_spec(dependency) is None:
                    raise ModuleNotFoundError(name=dependency)
            read_manifest(Path(args.models))
            devices = integrated_gpus(core) if args.check == "openvino-igpu" else [
                {"id": device, "name": "Intel NPU"} for device in core.available_devices if only_npu([device])
            ]
            reply({"schemaVersion": 1, "probeOnly": True, "devices": devices})
            return 0
        runtime = OpenVINORuntime(args.models, args.text_only, intel_igpu=args.intel_igpu, core=core)
        info = {"model": runtime.manifest["model"], "revision": runtime.manifest["revision"],
                "runtime": "openvino-npu-v1-" + runtime.manifest["bundle_id"], "dtype": "fp32-ir-npu-verified",
                "dim": 768, "text_only": args.text_only, "load_seconds": time.monotonic() - started,
                "device": "NPU", "execution_policy": "accelerator-only"}
        if runtime.igpu is not None:
            precision = "openvino-igpu-fp32-v1"
            profile = json.dumps([runtime.manifest["bundle_id"], runtime.igpu["stableID"], ov.__version__, precision])
            identity = hashlib.sha256(profile.encode()).hexdigest()
            info.update(backend="openvino-igpu", device=runtime.igpu["name"], device_id=runtime.igpu["stableID"],
                        runtime="openvino-igpu-v1-" + identity, dtype="fp32-ir-igpu-verified",
                        precision_profile=precision, build_identity=ov.__version__)
        reply({"ready": True, "info": info})
    except ModuleNotFoundError as error:
        reply({"ready": False, "error": f"The selected Python environment needs {error.name}. Install the OpenVINO requirements using the setup guide."})
        return 1
    except Exception as error:
        reply({"ready": False, "error": str(error)[:1500]})
        return 1
    import numpy as np
    for line in sys.stdin:
        request = {}
        try:
            request = json.loads(line)
            op, inputs = request.get("op"), request.get("inputs", [])
            if op == "quit":
                reply({"id": request.get("id"), "ok": True})
                return 0
            if op == "info":
                reply({"id": request.get("id"), "ok": True, "info": info})
                continue
            errors = [None] * len(inputs)
            if op == "text":
                vectors = runtime.texts(inputs)
            elif op in ("image", "audio"):
                vectors = []
                for i, path in enumerate(inputs):
                    try:
                        vectors.append(runtime.image(path, request.get("budget", 280)) if op == "image" else runtime.audio(path))
                    except Exception as error:
                        vectors.append(np.zeros(768, dtype=np.float32))
                        errors[i] = str(error)[:500]
            else:
                raise ValueError(f"Unknown operation: {op!r}")
            reply({"id": request.get("id"), "ok": True, "dim": 768, "count": len(inputs), "errors": errors,
                   "vectors": base64.b64encode(np.asarray(vectors, dtype="<f4").tobytes()).decode("ascii")})
        except Exception as error:
            reply({"id": request.get("id"), "ok": False, "error": str(error)[:1500]})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
