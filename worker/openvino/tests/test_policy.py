import json
from pathlib import Path
import sys
from types import SimpleNamespace

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from openvino_runtime import (
    OpenVINORuntime, bundle_id, check_parity, compile_graph, integrated_gpus, only_npu, select_igpu,
    validate_bundle, verify_execution,
)


@pytest.mark.parametrize("devices", [[], ["CPU"], ["NPU", "CPU"], ["AUTO:NPU"], ["HETERO:NPU,CPU"], ["GPU"], ["NPU.fake"]])
def test_reject_other_execution_devices(devices):
    class Compiled:
        def get_property(self, key):
            assert key == "EXECUTION_DEVICES"
            return devices
    assert not only_npu(devices)
    with pytest.raises(RuntimeError, match="CPU fallback disabled"):
        verify_execution(Compiled(), "NPU")


@pytest.mark.parametrize("devices", [["NPU"], ["NPU.0"], ["NPU.0", "NPU.1"]])
def test_explicit_npu(devices):
    assert only_npu(devices)


def test_no_npu_does_not_read_or_compile_model(tmp_path):
    class Core:
        available_devices = ["CPU", "GPU.0"]
        def read_model(self, *_):
            raise AssertionError("A CPU/GPU model must never load as fallback")
        def compile_model(self, *_):
            raise AssertionError("A CPU/GPU model must never compile as fallback")
    with pytest.raises(RuntimeError, match="Intel NPU not found"):
        OpenVINORuntime(tmp_path / "missing", core=Core())


def test_bad_precision_and_masks_rejected():
    check_parity(np.array([1., 2.]), np.array([1., 2.]), "same")
    for values in ([np.inf, 1], [np.nan, 2], [-1, -2], [10, 20], [0, 0]):
        with pytest.raises(RuntimeError, match="parity failed"):
            check_parity(values, np.array([1., 2.]), "bad")
    with pytest.raises(RuntimeError, match="different mask"):
        check_parity(np.array([True, False]), np.array([True, True]), "mask")


@pytest.mark.parametrize("mapped_device", ["CPU", "", "NPU"])
def test_compile_disables_wrapper_and_rejects_partial_device_support(mapped_device):
    class Op:
        def get_type_name(self): return "MatMul"
        def get_friendly_name(self): return "projection"
    class Model:
        def get_ops(self): return [Op()]
    class Compiled:
        def get_property(self, key): return ["NPU"]
    class Core:
        compiled = False
        def query_model(self, model, device, config):
            assert device == "NPU" and config["NPU_USE_NPUW"] is False
            return {"projection": mapped_device}
        def compile_model(self, model, device, config):
            assert mapped_device == "NPU", "unsupported operations must fail before compilation"
            assert device == "NPU" and config["NPU_USE_NPUW"] is False
            assert config["ENABLE_PROFILING"] is True
            self.compiled = True
            return Compiled()
    core = Core()
    if mapped_device == "NPU":
        compile_graph(core, Model(), "text", "NPU")
        assert core.compiled
    else:
        with pytest.raises(RuntimeError, match="does not support"):
            compile_graph(core, Model(), "text", "NPU")
        assert not core.compiled


def test_openvino_enumeration_pins_the_integrated_intel_gpu():
    hardware_id = "abcdef01" * 4

    class Core:
        ids = ["0", "1", "2", "3", "4", "4.0"]

        def get_property(self, device, key):
            if key == "AVAILABLE_DEVICES":
                assert device == "GPU"
                return self.ids
            assert device != "GPU.4.0", "Subdevices must not be offered as adapters"
            if key == "DEVICE_TYPE":
                return "DISCRETE" if device == "GPU.0" else "Type.INTEGRATED"
            if key == "FULL_DEVICE_NAME":
                return "Intel Arc Graphics"
            return {"GPU.1": bytes.fromhex(hardware_id), "GPU.2": "0" * 32,
                    "GPU.3": "12345678" * 4, "GPU.4": "12345678" * 4}[device]

    core = Core()
    stable_id = "OVGPU-" + hardware_id
    assert integrated_gpus(core) == [{"id": "GPU.1", "name": "Intel Arc Graphics", "stableID": stable_id}]
    assert select_igpu(core, stable_id)["id"] == "GPU.1"
    for invalid in ("GPU", "GPU.0", "CPU", "AUTO:GPU", "OVGPU-" + "12345678" * 4):
        with pytest.raises(RuntimeError, match="selected Intel integrated GPU is unavailable"):
            select_igpu(core, invalid)
    core.ids = ["1"]
    assert select_igpu(core, stable_id)["id"] == "GPU.1"
    core.ids = ["0", "2"]
    with pytest.raises(RuntimeError, match="selected Intel integrated GPU is unavailable"):
        OpenVINORuntime("unused", intel_igpu=stable_id, core=core)


@pytest.mark.parametrize("execution,precision", [
    (["GPU.2"], "f32"), (["GPU.2"], "f16"), (["GPU.0"], "f32"), (["GPU"], "f32"),
    (["GPU.2", "CPU"], "f32"), (["NPU"], "f32"), ([], "f32"),
])
def test_gpu_compilation_enforces_f32_and_checks_exact_execution_device(execution, precision):
    class Op:
        def get_type_name(self): return "MatMul"
        def get_friendly_name(self): return "projection"
    class Model:
        def get_ops(self): return [Op()]
    class Compiled:
        def get_property(self, key):
            if key == "INFERENCE_PRECISION_HINT":
                return SimpleNamespace(get_type_name=lambda: precision)
            assert key == "EXECUTION_DEVICES"
            return execution
    class Core:
        assignment = "GPU.2"
        def query_model(self, model, device, props):
            assert device == "GPU.2" and props == {"INFERENCE_PRECISION_HINT": "f32"}
            return {"projection": self.assignment}
        def compile_model(self, model, device, props):
            assert device == "GPU.2" and props["ENABLE_PROFILING"] and props["INFERENCE_PRECISION_HINT"] == "f32"
            assert self.assignment == "GPU.2"
            return Compiled()

    core = Core()
    if execution == ["GPU.2"] and precision == "f32":
        compile_graph(core, Model(), "vision", "GPU.2")
    else:
        with pytest.raises(RuntimeError, match="Expected exclusive GPU.2 execution|did not retain FP32"):
            compile_graph(core, Model(), "vision", "GPU.2")
    for assignment in ("CPU", "GPU", "GPU.0", "", "AUTO:GPU.2"):
        core.assignment = assignment
        with pytest.raises(RuntimeError, match="does not support vision"):
            compile_graph(core, Model(), "vision", "GPU.2")
    for target in ("CPU", "GPU", "AUTO:GPU.2", "HETERO:GPU.2,CPU"):
        with pytest.raises(ValueError, match="explicit Intel accelerator"):
            compile_graph(core, Model(), "vision", target)


def test_bundle_integrity_and_required_media(tmp_path):
    manifest = {"format": 1, "model": "google/embeddinggemma-2", "dim": 768, "graphs": {}, "files": {}}
    manifest["bundle_id"] = bundle_id(manifest)
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="all image budgets"):
        validate_bundle(tmp_path)
    manifest["dim"] = 512
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="fingerprint"):
        validate_bundle(tmp_path)
