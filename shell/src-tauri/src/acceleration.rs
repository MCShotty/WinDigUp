//! Explicit inference policy, migration and effective storage paths. Discovery never runs a model.
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const SCHEMA: u32 = 2;

const PROFILE_ERROR: &str = "The saved background resource profile is not supported. Choose Quiet, Balanced or Faster in General settings; other preferences were kept.";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ResourceProfile { Quiet, #[default] Balanced, Faster, Unsupported(String) }

impl ResourceProfile {
    pub fn as_str(&self) -> &str {
        match self { Self::Quiet => "quiet", Self::Balanced => "balanced", Self::Faster => "faster", Self::Unsupported(value) => value }
    }
    pub fn is_supported(&self) -> bool { !matches!(self, Self::Unsupported(_)) }
}

impl Serialize for ResourceProfile {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}
impl<'de> Deserialize<'de> for ResourceProfile {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Ok(match value.as_str() {
            "quiet" => Self::Quiet, "balanced" => Self::Balanced, "faster" => Self::Faster,
            _ => Self::Unsupported(value),
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Acceleration {
    #[serde(default)]
    pub version: u32,
    pub backend: String,
    pub gpu: String,
    pub jobs: u8,
    pub resource_profile: ResourceProfile,
    pub python: String,
    pub models: String,
    pub selection_required: bool,
    #[serde(default)]
    pub discovery_pending: bool,
    pub discovery_error: Option<String>,
    pub legacy_vulkan_automatic: bool,
    pub migration_notice: Option<String>,
}

impl Default for Acceleration {
    fn default() -> Self {
        Self { version: SCHEMA, backend: if cfg!(target_os = "macos") { "metal" } else { "vulkan" }.into(),
            gpu: String::new(), jobs:0, resource_profile: ResourceProfile::Balanced, python: String::new(), models: String::new(), selection_required: false,
            discovery_pending: !cfg!(target_os = "macos"), discovery_error: None, legacy_vulkan_automatic: false, migration_notice: None }
    }
}

impl Acceleration {
    pub fn uses_openvino(&self) -> bool {
        matches!(self.backend.as_str(), "openvino-npu" | "openvino-igpu")
    }

    pub fn validate_openvino_paths(&self) -> Result<(), String> {
        let python = Path::new(&self.python);
        if !python.is_absolute() || !python.is_file() {
            return Err("Choose the Python executable from your OpenVINO environment.".into());
        }
        let models = Path::new(&self.models);
        if !models.is_absolute() || !models.join("manifest.json").is_file() {
            return Err("Choose the exported model folder containing manifest.json.".into());
        }
        Ok(())
    }

    /// Only stored settings use migration. Explicit CLI/backend requests cannot execute the removed mode.
    pub fn migrate(&mut self) -> bool {
        if self.version >= SCHEMA { return false; }
        self.version = SCHEMA;
        self.discovery_pending = false;
        self.discovery_error = None;
        match self.backend.as_str() {
            "nvidia-vulkan" => {
                self.backend = "nvidia-cuda".into(); self.gpu.clear();
                self.migration_notice = Some("NVIDIA acceleration now uses CUDA. The old Vulkan device selection was cleared.".into());
            }
            "vulkan" | "amd-vulkan" if !self.gpu.is_empty() => {
                self.selection_required = true;
                self.migration_notice = Some("Re-select your GPU: legacy Vulkan numbers may identify a different adapter after NVIDIA devices are excluded.".into());
            }
            "vulkan" => { self.discovery_pending = true; self.legacy_vulkan_automatic = true; },
            _ => {}
        }
        true
    }

    pub fn confirmed(mut self) -> Self {
        self.version = SCHEMA; self.selection_required = false; self.discovery_pending = false;
        self.discovery_error = None; self.migration_notice = None; self.legacy_vulkan_automatic = false; self
    }

    pub fn ready(&self) -> bool {
        self.version <= SCHEMA && self.resource_profile.is_supported() && !self.discovery_pending && !self.selection_required && self.discovery_error.is_none()
    }

    pub fn validate(&self) -> Result<(), String> {
        if !self.resource_profile.is_supported() { return Err(PROFILE_ERROR.into()); }
        if self.jobs>3{return Err("Concurrent GPU jobs must be automatic, 1, 2, or 3.".into())}
        if self.version > SCHEMA { return Err("These accelerator settings require a newer DigUp.".into()); }
        if self.backend == "nvidia-vulkan" {
            return Err("NVIDIA Vulkan has been removed. Select NVIDIA CUDA for RTX 20-series and newer.".into());
        }
        if !self.uses_openvino() && !["vulkan", "amd-vulkan", "nvidia-cuda", "metal"].contains(&self.backend.as_str()) {
            return Err("Choose a GPU or NPU accelerator. CPU inference is disabled.".into());
        }
        if self.backend == "nvidia-cuda" && (self.gpu.starts_with("Vulkan") || self.gpu.starts_with("VK-"))
            || matches!(self.backend.as_str(), "vulkan" | "amd-vulkan") && (self.gpu.starts_with("CUDA") || self.gpu.starts_with("GPU-")) {
            return Err("The selected GPU identifier belongs to another backend. Re-select the GPU.".into());
        }
        if self.uses_openvino() {
            self.validate_openvino_paths()?;
        }
        if self.backend == "openvino-igpu" && !self.gpu.strip_prefix("OVGPU-").is_some_and(|id| {
            id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && id.bytes().any(|b| b != b'0')
        }) {
            return Err("Check OpenVINO setup and select the Intel integrated GPU.".into());
        }
        Ok(())
    }

    /// Both the CLI and shell receive a base index; scoping is applied once, never guessed from its name.
    pub fn index_directory(&self, base: &Path) -> PathBuf {
        if self.uses_openvino() || self.backend == "nvidia-cuda" { base.join(&self.backend) }
        else { base.to_owned() }
    }

    pub fn background_jobs(&self) -> u8 {
        if !self.resource_profile.is_supported() || self.resource_profile == ResourceProfile::Quiet || self.uses_openvino() || self.backend == "metal" { return 1; }
        if self.jobs == 0 { 3 } else { self.jobs.min(3) }
    }

    pub fn environment(&self) -> Vec<(String, String)> {
        vec![("DIGUP_RESOURCE_PROFILE".into(), self.resource_profile.as_str().into()),("DIGUP_GPU_JOBS".into(),self.jobs.to_string()),("DIGUP_ACCELERATOR".into(), self.backend.clone()), ("DIGUP_GPU".into(), self.gpu.clone()),
            ("DIGUP_OPENVINO_PYTHON".into(), self.python.clone()), ("DIGUP_OPENVINO_MODELS".into(), self.models.clone()),
            ("DIGUP_GPU_SELECTION_REQUIRED".into(), if self.selection_required { "1" } else { "0" }.into()),
            ("DIGUP_ACCELERATOR_DISCOVERY_PENDING".into(), if self.discovery_pending { "1" } else { "0" }.into()),
            ("DIGUP_ACCELERATOR_ERROR".into(), if self.version > SCHEMA {
                "These accelerator settings require a newer DigUp.".into()
            } else if !self.resource_profile.is_supported() { PROFILE_ERROR.into() }
            else { self.discovery_error.clone().unwrap_or_default() })]
    }

    /// A one-time default resolution; never used to recover from an explicit backend's inference failure.
    pub fn resolve_discovery(&mut self, probe: &serde_json::Value) -> Result<(), String> {
        if !self.discovery_pending { return Ok(()); }
        if probe["schemaVersion"] != 1 { return Err("Unsupported accelerator discovery response.".into()); }
        let devices = probe["devices"].as_array().ok_or("Accelerator discovery returned no device list.")?;
        let eligible: Vec<_> = devices.iter().filter(|d| d["available"] == true && d["hardware"] == true).collect();
        let cuda=eligible.iter().find(|d| d["backend"] == "cuda" && d["vendorID"] == 0x10de && [75,86,89,120].contains(&d["computeCapability"].as_u64().unwrap_or(0)));
        let vulkan=eligible.iter().find(|d| d["backend"] == "vulkan" && d["vendorID"] == 0x1002)
            .or_else(|| eligible.iter().find(|d| d["backend"] == "vulkan" && d["vendorID"].as_u64().is_some_and(|v| v != 0 && v != 0x10de)));
        let found=if self.legacy_vulkan_automatic { vulkan.or(cuda) } else { cuda.or(vulkan) };
        let Some(device) = found else { return Err("No supported GPU is available. NVIDIA requires CUDA and an RTX 20-series or newer GPU. Choose an accelerator in Settings; app launching remains available.".into()); };
        self.backend = if device["backend"] == "cuda" { "nvidia-cuda" } else if device["vendorID"] == 0x1002 { "amd-vulkan" } else { "vulkan" }.into();
        self.gpu = device["stableID"].as_str().filter(|s| !s.is_empty()).or_else(|| device["id"].as_str()).unwrap_or("").into();
        self.discovery_pending = false; self.legacy_vulkan_automatic = false;
        self.migration_notice = Some(format!("Selected {} through {}. Model inference is verified separately.", device["name"].as_str().unwrap_or("GPU"), self.backend));
        Ok(())
    }
}

pub fn compatible_update(url: &str) -> bool {
    url.starts_with("https://github.com/MCShotty/WinDigUp/releases/download/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn updates_keep_the_forks_execution_policy() {
        assert!(compatible_update("https://github.com/MCShotty/WinDigUp/releases/download/v1/DigUp.exe"));
        assert!(!compatible_update("https://github.com/ARahim3/DigUp/releases/download/v1/DigUp.exe"));
        assert!(!compatible_update("https://github.com/MCShotty/WinDigUp-other/releases/download/v1/DigUp.exe"));
    }
    #[test]
    fn explicit_backends_never_accept_removed_or_cpu_modes() {
        for backend in ["cpu", "auto", "AUTO:NPU,CPU", "HETERO:NPU,CPU", "nvidia-vulkan", ""] {
            assert!(Acceleration { backend: backend.into(), ..Default::default() }.validate().is_err());
        }
        for backend in ["vulkan", "amd-vulkan", "nvidia-cuda"] {
            assert!(Acceleration { backend: backend.into(), ..Default::default() }.validate().is_ok());
        }
        assert!(Acceleration { backend:"nvidia-cuda".into(),gpu:"Vulkan0".into(),..Default::default() }.validate().is_err());
    }
    #[test]
    fn legacy_migration_is_idempotent_and_does_not_alias_numbered_devices() {
        let mut nv: Acceleration = serde_json::from_value(json!({"backend":"nvidia-vulkan","gpu":"Vulkan1"})).unwrap();
        assert!(nv.migrate()); assert_eq!(nv.backend,"nvidia-cuda"); assert!(nv.gpu.is_empty()); assert!(nv.ready());
        assert!(!nv.migrate());
        for backend in ["vulkan","amd-vulkan"] {
            let mut old: Acceleration = serde_json::from_value(json!({"backend":backend,"gpu":"Vulkan1"})).unwrap();
            old.migrate(); assert!(old.selection_required); assert!(!old.ready());
            assert_eq!(old.backend,backend); assert_eq!(old.gpu,"Vulkan1");
            assert!(!old.migrate()); assert!(old.confirmed().ready());
        }
        for backend in ["metal","openvino-npu","openvino-igpu"] {
            let mut old: Acceleration=serde_json::from_value(json!({"backend":backend,"python":"keep","models":"bundle"})).unwrap();
            old.migrate(); assert_eq!(old.python,"keep"); assert_eq!(old.models,"bundle"); assert!(old.ready());
        }
    }
    #[test]
    fn initial_discovery_filters_unsupported_nvidia_and_never_runs_as_fallback() {
        let explicit:Acceleration=serde_json::from_value(json!({"version":2,"backend":"nvidia-cuda"})).unwrap();
        assert!(!explicit.discovery_pending);
        let probe=json!({"schemaVersion":1,"devices":[
            {"id":"Vulkan0","stableID":"vk-amd","name":"AMD","backend":"vulkan","vendorID":4098,"hardware":true,"available":true},
            {"id":"CUDA0","stableID":"GPU-nv","name":"RTX 2060","backend":"cuda","vendorID":4318,"computeCapability":75,"hardware":true,"available":true}]});
        let mut config=Acceleration { discovery_pending:true,..Default::default() };
        config.resolve_discovery(&probe).unwrap(); assert_eq!(config.backend,"nvidia-cuda"); assert_eq!(config.gpu,"GPU-nv");
        let mut legacy:Acceleration=serde_json::from_value(json!({"backend":"vulkan"})).unwrap();
        legacy.migrate(); legacy.resolve_discovery(&probe).unwrap(); assert_eq!(legacy.backend,"amd-vulkan");
        let no_devices=json!({"schemaVersion":1,"devices":[]});
        config.resolve_discovery(&no_devices).unwrap(); assert_eq!(config.backend,"nvidia-cuda");
        let mut unsupported=Acceleration { discovery_pending:true,..Default::default() };
        assert!(unsupported.resolve_discovery(&json!({"schemaVersion":1,"devices":[{"backend":"vulkan","vendorID":4318,"hardware":true,"available":true}]})).is_err());
    }
    #[test]
    fn index_names_are_base_directories_even_when_named_like_a_backend() {
        let config=Acceleration { backend:"nvidia-cuda".into(),..Default::default() };
        assert_eq!(config.index_directory(Path::new("nvidia-cuda")), Path::new("nvidia-cuda").join("nvidia-cuda"));
    }

    #[test]
    fn openvino_igpu_requires_a_stable_pin_and_has_its_own_index() {
        let root = std::env::temp_dir().join(format!("digup-openvino-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&root).unwrap();
        let python = root.join("python.exe");
        std::fs::write(&python, []).unwrap();
        let pin = "OVGPU-0123456789abcdef0123456789abcdef";
        let mut config = Acceleration {
            backend: "openvino-igpu".into(), gpu: pin.into(),
            python: python.to_string_lossy().into_owned(), models: root.to_string_lossy().into_owned(),
            ..Default::default()
        }.confirmed();
        assert!(config.validate().unwrap_err().contains("manifest.json"));
        std::fs::write(root.join("manifest.json"), b"{}").unwrap();
        assert!(config.validate().is_ok());
        assert_eq!(config.index_directory(Path::new("index")), Path::new("index").join("openvino-igpu"));
        assert!(config.environment().contains(&("DIGUP_GPU".into(), pin.into())));
        for invalid in ["", "GPU.0", "CPU", "OVGPU-00000000000000000000000000000000"] {
            config.gpu = invalid.into();
            assert!(config.validate().unwrap_err().contains("select the Intel integrated GPU"));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn future_settings_cannot_start_inference() {
        let config=Acceleration { version: SCHEMA+1, discovery_pending:false, ..Default::default() };
        assert!(!config.ready()); assert!(config.validate().is_err());
        assert!(config.environment().iter().any(|(key,value)|key == "DIGUP_ACCELERATOR_ERROR" && value.contains("newer DigUp")));
    }
    #[test]
    fn resource_profiles_preserve_saved_limits_and_existing_settings() {
        let original: Acceleration = serde_json::from_value(json!({"version":2,"backend":"amd-vulkan","gpu":"VK-stable","jobs":2})).unwrap();
        assert_eq!(original.resource_profile, ResourceProfile::Balanced);
        assert_eq!(original.background_jobs(), 2);
        for profile in [ResourceProfile::Balanced, ResourceProfile::Faster] {
            for (jobs, expected) in [(0,3),(1,1),(2,2),(3,3)] {
                let config = Acceleration { jobs, resource_profile: profile.clone(), ..original.clone() };
                assert_eq!(config.background_jobs(), expected);
                assert_eq!(config.jobs, jobs);
                assert!(config.environment().contains(&("DIGUP_GPU_JOBS".into(), jobs.to_string())));
                assert!(config.environment().contains(&("DIGUP_RESOURCE_PROFILE".into(), profile.as_str().into())));
            }
        }
        let quiet = Acceleration { resource_profile: ResourceProfile::Quiet, ..original.clone() };
        assert_eq!(quiet.background_jobs(), 1);
        assert_eq!(quiet.jobs, 2);
        assert_eq!(quiet.gpu, "VK-stable");
        assert_eq!(quiet.index_directory(Path::new("base")), original.index_directory(Path::new("base")));
        let unsupported: Acceleration = serde_json::from_value(json!({"resourceProfile":"unbounded"})).unwrap();
        assert_eq!(unsupported.resource_profile.as_str(), "unbounded");
        assert!(unsupported.validate().is_err());
        let roundtrip: Acceleration = serde_json::from_value(serde_json::to_value(&quiet).unwrap()).unwrap();
        assert_eq!(roundtrip.resource_profile, ResourceProfile::Quiet);
        for backend in ["openvino-npu", "openvino-igpu", "metal"] {
            assert_eq!(Acceleration { backend: backend.into(), jobs:3, resource_profile:ResourceProfile::Faster, ..original.clone() }.background_jobs(), 1);
        }
    }

    #[test]
    fn future_profile_roundtrip_preserves_the_original_value_and_other_preferences() {
        let root = std::env::temp_dir().join(format!("digup-future-profile-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("settings.json");
        let mut settings = crate::settings::Settings::default();
        settings.folders = vec!["selected-folder".into()];
        settings.skipped = vec!["selected-folder/private".into()];
        settings.hotkey = "Control+Alt+Space".into();
        settings.applications.enabled = false;
        settings.acceleration = Acceleration { backend:"amd-vulkan".into(), jobs:2, discovery_pending:false,
            resource_profile:ResourceProfile::Unsupported("future-quiet-v7".into()), ..Default::default() };
        settings.save(&path).unwrap();
        let loaded = crate::settings::Settings::load(&path);
        assert_eq!(loaded.folders, settings.folders);
        assert_eq!(loaded.skipped, settings.skipped);
        assert_eq!(loaded.hotkey, settings.hotkey);
        assert!(!loaded.applications.enabled);
        assert_eq!(loaded.acceleration.jobs, 2);
        assert_eq!(loaded.acceleration.resource_profile.as_str(), "future-quiet-v7");
        assert!(!loaded.acceleration.ready());
        assert!(loaded.acceleration.validate().unwrap_err().contains("Choose Quiet, Balanced or Faster"));
        assert!(loaded.acceleration.environment().iter().any(|(key,value)| key == "DIGUP_ACCELERATOR_ERROR" && value.contains("other preferences")));
        loaded.save(&path).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["acceleration"]["resourceProfile"], "future-quiet-v7");
        assert_eq!(crate::settings::Settings::load(&path).folders, settings.folders);
        std::fs::remove_dir_all(root).unwrap();
    }

}
