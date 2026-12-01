// DigUp's Settings window, its tabs after the Mac app's (Sources/DigUpApp/SettingsWindow.swift). General: opening at
// login, centering the search panel where the desktop places windows itself (it costs memory, so it's a choice), where
// the shortcut lives, and updates. Folders: how indexing goes (with Pause), each folder searched and how far along it is, the
// folders and file types skipped, and the set hours. Code: code search's folders (added in setup's folder list for code),
// the editor its results open in, turning it off. Storage: the model, the index, privacy.
"use strict";

const tauri = window.__TAURI__;
const invoke = (command, args) => tauri.core.invoke(command, args);
const ask = (request) => invoke("ask", { request });
const isWindows = /Win/.test(navigator.platform);
const $ = (id) => document.getElementById(id);

const notes = {
  gnome: "DigUp added it to GNOME's keyboard shortcuts. To change it: Settings → Keyboard → View and Customize " +
    "Shortcuts → Custom Shortcuts.",
  kde: "DigUp added it to KDE's shortcuts. To change it: System Settings → Shortcuts → DigUp.",
  by_hand: "This desktop doesn't let apps set their own shortcuts. To open the panel with one, add a shortcut in its " +
    "keyboard settings that runs:",
};

let info = {};
let accelerationDirty = false;
let accelerationRevision = 0;
let personalizationPending = false;
let personalizationRevision = 0;
let displayedBackend = null;
let deviceProbe = null;
let deviceProbeStarted = false;
let deviceProbeBusy = false;
let openvinoCheckKey = null;
let checkingOpenVINO = false;
let applyingAcceleration = false;
const gpuDrafts = new Map();
const priorityPending = new Set();
let summaries = null;        // what's indexed under each folder (search-service's summaries)
let removing = null;         // the folder whose removal is being confirmed
let codeSummaries = null;    // what's indexed under each code folder
let removingCode = null;     // the code folder whose removal is being confirmed
const activityView = new ActivityUI.View($("settings-activity"), { onSettings: showSettingsDestination });
const settingsScroll = document.querySelector("main.settings");
const settingsSection = $("settings-section");
const tabButtons = [...$("tabs").querySelectorAll("button")];
const compactSettings = matchMedia("(max-width: 579px)");
const tabScroll = new Map();
let activeTab = null;

// MARK: Tabs

function showTab(name, target = null) {
  if (!tabButtons.some(button => button.dataset.tab === name && !button.hidden)) name = "general";
  const changed = activeTab !== name;
  const oldTab = $(activeTab);
  const focusWasInPanel = changed && oldTab?.contains(document.activeElement);
  if (changed && activeTab) tabScroll.set(activeTab, settingsScroll.scrollTop);
  activeTab = name;
  let selectedTab;
  if (name === "activity") activityView.show(); else activityView.hide();
  for (const button of tabButtons) {
    const selected = button.dataset.tab === name;
    button.setAttribute("aria-selected", String(selected)); button.tabIndex = selected ? 0 : -1;
    if (selected) selectedTab = button;
  }
  settingsSection.value = name;
  settingsSection.setAttribute("aria-controls", name);
  for (const tab of document.querySelectorAll(".tab")) tab.hidden = tab.id !== name;
  if (name === "folders") loadSummaries();
  if (name === "code") loadCodeSummaries();
  if (name === "apps") { loadApplicationSettings(); DiscoverySettings.render(); }
  if (name === "drives") { DiscoverySettings.render(); DiscoverySettings.refreshVolumes(); }
  if (name === "executable-review") { DiscoverySettings.render(); DiscoverySettings.candidates(); }
  if (name === "windows-settings") DiscoverySettings.render();
  if (changed) settingsScroll.scrollTop = tabScroll.get(name) ?? 0;
  selectedTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (target && $(name).contains(target)) {
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  } else if (focusWasInPanel) (compactSettings.matches ? settingsSection : selectedTab)?.focus({ preventScroll: true });
}

function showSettingsDestination(tab) {
  showTab(tab, tab === "general" ? $("acceleration-title") : null);
}

for (const button of tabButtons) {
  button.id ||= "settings-tab-" + button.dataset.tab;
  button.setAttribute("aria-controls", button.dataset.tab);
  $(button.dataset.tab)?.setAttribute("aria-labelledby", button.id);
  button.onclick = () => showTab(button.dataset.tab);
}
const sectionOptions = new Map();
for (const section of $("tabs").querySelectorAll(".settings-tab-group")) {
  const group = document.createElement("optgroup");
  group.label = section.firstElementChild.textContent.trim();
  for (const button of section.querySelectorAll("button")) {
    const option = new Option(button.textContent.trim(), button.dataset.tab);
    option.hidden = button.hidden;
    sectionOptions.set(option.value, option);
    group.append(option);
  }
  settingsSection.append(group);
}
settingsSection.onchange = () => showTab(settingsSection.value);
const tabVisibility = new MutationObserver(changes => {
  for (const { target } of changes) {
    sectionOptions.get(target.dataset.tab).hidden = target.hidden;
  }
  if (activeTab && tabButtons.find(button => button.dataset.tab === activeTab)?.hidden) showTab("general");
});
for (const button of tabButtons) tabVisibility.observe(button, { attributes: true, attributeFilter: ["hidden"] });
compactSettings.addEventListener("change", () => {
  const focused = document.activeElement;
  if (focused !== settingsSection && !tabButtons.includes(focused)) return;
  const next = compactSettings.matches ? settingsSection : tabButtons.find(button => button.dataset.tab === activeTab);
  next?.focus({ preventScroll: true });
});
$("tabs").onkeydown = event => {
  const tabs = tabButtons.filter(button => !button.hidden), current = tabs.indexOf(event.target);
  if (current < 0 || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
    : (current + (["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1) + tabs.length) % tabs.length;
  showTab(tabs[next].dataset.tab); tabs[next].focus();
};
$("open-drives").onclick = $("folders-drives").onclick = () => showTab("drives");
$("drive-file-settings").onclick = () => showTab("folders");
$("open-app-review").onclick = () => showTab("executable-review");
$("review-drive-settings").onclick = () => showTab("drives");
$("win-settings-activity").onclick = () => showTab("activity");

// MARK: General

function renderGeneral() {
  const acceleration = info.acceleration || { backend: "vulkan" };
  if (!accelerationDirty) {
    $("accelerator").value = acceleration.backend;
    $("gpu-device").value = acceleration.selectionRequired ? "" : acceleration.gpu || "";
    displayedBackend = acceleration.backend;
    gpuDrafts.set(displayedBackend, $("gpu-device").value);
    $("openvino-python").value = acceleration.python || "";
    $("openvino-models").value = acceleration.models || "";
    $("gpu-jobs").value=String(acceleration.jobs||0);
    renderResourceProfile(acceleration.resourceProfile);
  }
  $("accelerator").querySelector('option[value="metal"]').hidden = !/Mac/.test(navigator.platform);
  showAcceleratorOptions();
  $("login-option").hidden = !info.canOpenAtLogin;
  $("login").checked = info.openAtLogin;
  $("tray-click-option").hidden = !info.canChooseTrayClick;
  for (const choice of document.querySelectorAll('input[name="tray-click"]')) choice.checked = choice.value === info.trayClick;
  $("center-option").hidden = !info.canCenter;
  $("center").checked = info.centered;
  $("startup").hidden = !(info.canOpenAtLogin || info.canChooseTrayClick || info.canCenter);
  $("keys").replaceChildren(...info.hotkey.split("+").filter(Boolean).map((key) => element("kbd", "key keycap", key)));
  const note = notes[info.shortcut.method];
  $("shortcut-note").hidden = !note;
  $("shortcut-note").textContent = note || "";
  $("shortcut-command").hidden = info.shortcut.method !== "by_hand";
  $("shortcut-command").textContent = info.shortcut.command;
  $("change-shortcut").hidden = info.shortcut.method !== "grab" || recording;
  $("recording").hidden = !recording;
  renderPersonalization();
  renderUpdates();
}

function unsupportedResourceProfile(value) {
  return !["quiet", "balanced", "faster"].includes(value);
}
function renderResourceProfile(value) {
  const select=$("resource-profile"),raw=value === undefined ? "balanced" : String(value);
  let unknown=select.querySelector("[data-unsupported-profile]");
  const unsupported=unsupportedResourceProfile(raw);
  if (unsupported) {
    if (!unknown) { unknown=document.createElement("option"); unknown.dataset.unsupportedProfile="true"; unknown.disabled=true; select.prepend(unknown); }
    unknown.value=raw;unknown.textContent="Unsupported saved profile";
  } else unknown?.remove();
  select.value=raw;
  $("resource-profile-message").textContent=unsupported
    ? "This saved resource profile is unsupported. Inference is blocked until you choose Quiet, Balanced or Faster. Other settings are kept." : "";
  $("resource-profile-message").hidden=!unsupported;
}

function showAcceleratorOptions() {
  const backend = $("accelerator").value;
  const openvino = usesOpenVINO(backend), gpu = !openvino && backend !== "metal";
  const unsupportedProfile = unsupportedResourceProfile($("resource-profile").value);
  $("openvino-options").hidden = !openvino;
  $("gpu-options").hidden = $("gpu-jobs-control").hidden = !gpu;
  $("gpu-resource-options").hidden = $("resource-profile").disabled = !gpu && !unsupportedProfile;
  $("resource-profile-note").hidden = !gpu;
  $("resource-profile-label").textContent = gpu ? "Background GPU resource use" : "Saved GPU resource profile";
  if (openvino) {
    const driver = backend === "openvino-npu" ? "NPU" : "graphics";
    $("openvino-prerequisites").textContent = `Install the Intel ${driver} driver, set up Python with OpenVINO, and export the model bundle. Open the guide for the steps.`;
  }
  if (openvinoCheckKey && openvinoCheckKey !== JSON.stringify(openvinoDraft())) clearOpenVINOCheck();
  const saved = info.acceleration;
  const notice = saved?.backend === backend
    ? saved.discoveryError || saved.migrationNotice || (saved.discoveryPending ? "Checking available accelerators. App names and launching are ready." : "")
    : "";
  $("accelerator-migration").textContent = notice;
  $("accelerator-migration").hidden = !notice;
  $("gpu-device").placeholder = backend === "nvidia-cuda" ? "Automatic, CUDA0, or a discovered GPU UUID" : "Automatic, or a discovered non-NVIDIA GPU";
  if (gpu && !deviceProbeStarted) { deviceProbeStarted = true; refreshGPUDevices(); }
  renderGPUDevices();
  updateAccelerationActions();
}
$("accelerator").onchange = () => {
  if (displayedBackend && !usesOpenVINO(displayedBackend)) gpuDrafts.set(displayedBackend, $("gpu-device").value);
  displayedBackend = $("accelerator").value;
  $("gpu-device").value = gpuDrafts.get(displayedBackend) || "";
  editAcceleration();
  clearOpenVINOCheck();
  clearSaveFeedback("acceleration-feedback");
  showAcceleratorOptions();
};

function renderGPUDevices() {
  if ($("gpu-options").hidden) return;
  const backend = $("accelerator").value === "nvidia-cuda" ? "cuda" : $("accelerator").value === "metal" ? "metal" : "vulkan";
  const devices = (deviceProbe?.devices || []).filter(d => d.backend === backend && d.available && (backend !== "vulkan" || d.vendorID !== 0x10de)
    && ($("accelerator").value !== "amd-vulkan" || d.vendorID === 0x1002));
  $("gpu-devices").replaceChildren(...devices.map(d => {
    const option = document.createElement("option"); option.value = d.stableID || d.id; option.label = `${d.name} · ${d.id}`; return option;
  }));
  if (deviceProbeBusy) { $("gpu-discovery").textContent = "Checking device availability…"; return; }
  if (!deviceProbe) return;
  const problem = deviceProbe.backends?.find(b => b.backend === backend && b.state !== "available");
  const detected = (deviceProbe.windowsAdapters || []).filter(d => !d.software && (backend !== "cuda" || d.vendorID === 0x10de));
  $("gpu-discovery").textContent = devices.length
    ? `${devices.map(d => d.name).join(", ")}. Device available; model execution is verified separately.`
    : `${detected.length ? `Windows detects ${detected.map(d => d.name).join(", ")}. ` : ""}${problem?.message || "No eligible device was found for this backend."}`;
}

async function refreshGPUDevices() {
  if (deviceProbeBusy) return;
  deviceProbeBusy = true; $("refresh-gpus").disabled = true; renderGPUDevices();
  try {
    const result = await invoke("accelerator_devices");
    if (result?.schemaVersion !== 1) throw new Error("Device discovery is unavailable for this build.");
    deviceProbe = result;
  } catch (error) { $("gpu-discovery").textContent = error?.message || String(error); }
  finally {
    deviceProbeBusy = false; $("refresh-gpus").disabled = false;
    if (deviceProbe) renderGPUDevices();
  }
}
$("refresh-gpus").onclick = refreshGPUDevices;
window.__TAURI__.event.listen("acceleration", ({ payload }) => {
  if (!accelerationDirty && info.shortcut) { info.acceleration = payload; renderGeneral(); }
});
function editAcceleration() {
  accelerationDirty = true;
  accelerationRevision++;
}
for (const id of ["gpu-device", "gpu-jobs", "resource-profile"]) $(id).oninput = editAcceleration;
$("resource-profile").onchange = () => { renderResourceProfile($("resource-profile").value); showAcceleratorOptions(); };

function usesOpenVINO(backend) { return backend === "openvino-npu" || backend === "openvino-igpu"; }

function openvinoDraft() {
  return { backend: $("accelerator").value, python: $("openvino-python").value.trim(), models: $("openvino-models").value.trim() };
}

function updateAccelerationActions() {
  const { backend, python, models } = openvinoDraft();
  const needsDevice = backend === "openvino-igpu" && !$("openvino-device-option").hidden && !$("openvino-device").value;
  $("check-openvino").disabled = !python || !models || checkingOpenVINO || applyingAcceleration;
  $("apply-accelerator").disabled = applyingAcceleration || (usesOpenVINO(backend) && (!python || !models || checkingOpenVINO || needsDevice));
  if (usesOpenVINO(backend) && (!python || !models)) setOpenVINOStatus("Choose the Python executable and model folder to continue.");
}

function setOpenVINOStatus(message, problem = false) {
  const status = $("openvino-status");
  if (status.textContent !== message) status.textContent = message;
  status.classList.toggle("problem", problem);
}

function clearOpenVINOCheck() {
  openvinoCheckKey = null;
  $("openvino-device-option").hidden = true;
  $("openvino-device").replaceChildren();
  setOpenVINOStatus("");
}

function editOpenVINOPaths() {
  editAcceleration();
  clearOpenVINOCheck();
  updateAccelerationActions();
}

async function checkOpenVINO(refresh = false) {
  const draft = openvinoDraft(), key = JSON.stringify(draft);
  if (!refresh && key === openvinoCheckKey) return true;
  const revision = accelerationRevision;
  checkingOpenVINO = true;
  clearOpenVINOCheck();
  setOpenVINOStatus("Checking the Python environment, model manifest and Intel device…");
  updateAccelerationActions();
  try {
    const reply = await invoke("check_openvino", draft);
    if (revision !== accelerationRevision || key !== JSON.stringify(openvinoDraft())) return false;
    if (reply?.schemaVersion !== 1 || reply.probeOnly !== true || !Array.isArray(reply.devices)) {
      throw new Error("OpenVINO setup could not be checked. Try Check setup again.");
    }
    const igpu = draft.backend === "openvino-igpu";
    if (!reply.devices.length) throw new Error(igpu
      ? "OpenVINO found no Intel integrated GPU with a stable device ID. Check the Intel graphics driver and OpenVINO setup."
      : "OpenVINO found no Intel NPU. Check the Intel NPU driver and OpenVINO setup.");
    if (igpu) {
      const input = $("openvino-device"), previous = gpuDrafts.get(draft.backend);
      input.replaceChildren(new Option("Choose an Intel integrated GPU", ""),
        ...reply.devices.map(device => new Option(device.name, device.stableID)));
      input.value = reply.devices.some(device => device.stableID === previous) ? previous
        : !previous && reply.devices.length === 1 ? reply.devices[0].stableID : "";
      if (input.value) gpuDrafts.set(draft.backend, input.value);
      $("openvino-device-option").hidden = false;
    }
    openvinoCheckKey = key;
    setOpenVINOStatus(igpu && !$("openvino-device").value
      ? "Choose the Intel integrated GPU DigUp should use."
      : "OpenVINO found the device and read the model manifest. DigUp verifies model execution after restart.");
    return true;
  } catch (error) {
    if (revision === accelerationRevision && key === JSON.stringify(openvinoDraft())) setOpenVINOStatus(error?.message || String(error), true);
    return false;
  } finally {
    checkingOpenVINO = false;
    updateAccelerationActions();
  }
}

for (const field of ["python", "models"]) {
  const input = $("openvino-" + field);
  input.oninput = editOpenVINOPaths;
  $("browse-openvino-" + field).onclick = async () => {
    try {
      const path = await invoke("choose_openvino_path", { field });
      if (path && usesOpenVINO($("accelerator").value)) {
        input.value = path;
        editOpenVINOPaths();
        input.focus();
      }
    } catch (error) { setOpenVINOStatus(error?.message || String(error), true); }
  };
}
$("check-openvino").onclick = () => checkOpenVINO(true);
$("open-openvino-guide").onclick = () => invoke("open_openvino_guide").catch(error => setOpenVINOStatus(error?.message || String(error), true));
$("openvino-device").onchange = () => {
  gpuDrafts.set("openvino-igpu", $("openvino-device").value);
  editAcceleration();
  setOpenVINOStatus($("openvino-device").value ? "DigUp will verify the model on this GPU after restart." : "Choose the Intel integrated GPU DigUp should use.");
  updateAccelerationActions();
};

async function applyAcceleration() {
  const button = $("apply-accelerator");
  if (button.disabled) return;
  const revision = accelerationRevision;
  const hadFocus = document.activeElement === button;
  const draft = openvinoDraft();
  const openvino = usesOpenVINO(draft.backend);
  clearSaveFeedback("acceleration-feedback");
  applyingAcceleration = true;
  updateAccelerationActions();
  try {
    if (openvino && (!await checkOpenVINO() || revision !== accelerationRevision)) return;
    const igpu = draft.backend === "openvino-igpu";
    if (igpu && !$("openvino-device").value) { $("openvino-device").focus(); return; }
    await invoke("set_acceleration", { acceleration: {
      ...draft,
      gpu: igpu ? $("openvino-device").value : openvino ? "" : $("gpu-device").value.trim(),
      jobs:Number($("gpu-jobs").value),
      resourceProfile: $("resource-profile").value,
    } });
  } catch (error) {
    if (revision === accelerationRevision) showSaveFailure("acceleration-feedback", button, error, applyAcceleration);
  } finally {
    applyingAcceleration = false;
    updateAccelerationActions();
    if (hadFocus && activeTab === "general" && document.activeElement === document.body) button.focus({ preventScroll: true });
  }
}
$("apply-accelerator").onclick = applyAcceleration;

function renderPersonalization() {
  const preference = info.personalization;
  const available = preference?.version === 1;
  if (!personalizationPending) $("personalization-enabled").checked = available && preference.enabled;
  $("personalization-enabled").disabled = personalizationPending || !available;
  $("clear-personalization").disabled = personalizationPending || !available || !preference.entries;
  if (!personalizationPending) $("personalization-status").textContent = !available
    ? "Local relevance history has not been reported by this build."
    : preference.enabled ? "Local result history is on." : "Consistent ranking is on; local history is not used.";
}
async function changePersonalization(command, args) {
  if (personalizationPending) return;
  personalizationRevision++; personalizationPending = true; $("personalization-status").textContent = "Updating local relevance history…";
  renderPersonalization();
  try {
    info.personalization = await invoke(command, args);
    $("personalization-status").textContent = command === "clear_personalization" ? "Local relevance history cleared." : "Result-order preference saved.";
  } catch (error) { $("personalization-status").textContent = error?.message || String(error); }
  finally {
    personalizationPending = false; personalizationRevision++;
    const message = $("personalization-status").textContent;
    renderPersonalization(); $("personalization-status").textContent = message;
  }
}
$("personalization-enabled").onchange = () => changePersonalization("set_personalization", { enabled: $("personalization-enabled").checked });
$("clear-personalization").onclick = () => changePersonalization("clear_personalization");

/// Updates: the daily check, and this version or the one waiting (updates.rs).
function renderUpdates() {
  $("update-checks").checked = info.updateChecks;
  $("update-info").textContent = "Once a day DigUp asks GitHub for its newest version; nothing about your files is sent. "
    + (info.installsUpdates ? "Updates install with one click."
      : "A new version is downloaded from its release page and installed as this one was.");
  const update = info.state && info.state.update;
  const version = $("update-version");
  version.classList.toggle("available", Boolean(update));
  version.textContent = !update ? `DigUp ${info.version}`
    : update.state === "downloading" ? `Downloading DigUp ${update.version}…` + (update.percent != null ? ` ${update.percent}%` : "")
    : update.state === "installing" ? `Installing DigUp ${update.version}…` : `DigUp ${update.version} is available`;
}

$("licenses").onclick = () => invoke("open_licenses").catch(fail);

$("update-version").onclick = () => {
  if (info.state && info.state.update) invoke("offer_update").catch(fail);
};
$("check-now").onclick = async () => {
  $("problem").hidden = true;
  $("check-now").disabled = true;
  try {
    await invoke("check_for_updates");
  } catch (error) {
    fail(error);
  }
  $("check-now").disabled = false;
};

/// A switch: the shell does it, or the box goes back and says why.
function wire(box, command) {
  box.addEventListener("change", async () => {
    $("problem").hidden = true;
    try {
      await invoke(command, { on: box.checked });
    } catch (error) {
      box.checked = !box.checked;
      fail(error);
    }
  });
}

wire($("login"), "set_open_at_login");
wire($("center"), "set_center_panel");
wire($("update-checks"), "set_update_checks");
for (const choice of document.querySelectorAll('input[name="tray-click"]')) {
  choice.addEventListener("change", () => {
    $("problem").hidden = true;
    invoke("set_tray_click", { click: choice.value }).then(() => { info.trayClick = choice.value; }).catch(fail);
  });
}

// MARK: The shortcut (where DigUp grabs it itself: Windows, X11; shortcut.js)

let recording = false;

$("change-shortcut").onclick = () => {
  recording = true;
  $("problem").hidden = true;
  renderGeneral();
  recordShortcut((text) => { $("recording").textContent = text; }, (shown, problem) => {
    recording = false;
    if (shown) info.hotkey = shown;
    if (problem) fail(problem);
    renderGeneral();
  });
};

// MARK: Folders

/// How indexing goes: the status line, a bar while something's under way, the counts, and Pause or Resume.
function renderStatus() {
  const state = info.state || {};
  $("status-line").textContent = state.line || "";
  $("status-bar").hidden = state.progress == null;
  $("status-fill").style.width = `${Math.round(100 * (state.progress || 0))}%`;
  const scanning = state.activity === "scanning" || state.scan?.event === "scan_progress" && state.activity !== "idle";
  const preparing = scanning || !state.files && !state.searchable && (state.activity === "starting" || state.measuring || state.model?.state !== "ready");
  const parts = preparing ? [state.searchable ? `${state.searchable.toLocaleString()} files remain searchable` : "Preparing the first file index"]
    : [state.files ? `${(state.searchable || 0).toLocaleString()} of ${state.files.toLocaleString()} files searchable` : "No searchable local files"];
  $("status-bar").hidden = !scanning && state.progress == null;
  $("status-bar").classList.toggle("busy", scanning);
  if (state.pending) parts.push(`${state.pending.toLocaleString()} waiting`);
  if (state.unfinished) parts.push(`${state.unfinished.toLocaleString()} long ${state.unfinished === 1 ? "file" : "files"} to finish`);
  const scan = state.scan || {};
  if (scanning) {
    if (scan.visited != null) parts.push(`${scan.visited.toLocaleString()} entries checked`);
    if (scan.candidates != null) parts.push(`${scan.candidates.toLocaleString()} candidates so far`);
    parts.push("Eligible totals are known after discovery");
  }
  if (scan.path) parts.push(shown(scan.path));
  if (scan.event === "sync") {
    if (scan.visited != null) parts.push(`${scan.visited.toLocaleString()} entries checked`);
    const skipped = Object.entries(scan.skipped || {}).map(([reason, count]) => `${count.toLocaleString()} ${reason}`);
    const folders = Object.entries(scan.skippedFolders || {}).map(([reason, count]) => `${count.toLocaleString()} folders: ${reason}`);
    parts.push(...skipped, ...folders);
  }
  $("status-detail").textContent = parts.join(" · ");
  $("index-now").disabled = Boolean(state.busy);
  $("pause").hidden = !info.folders?.length;
  $("pause").textContent = state.paused ? "Resume" : "Pause";
}

$("pause").onclick = () => invoke("pause_indexing", { paused: !(info.state || {}).paused }).catch(fail);
$("index-now").onclick = async () => {
  $("index-now").disabled = true;
  try { await invoke("index_now"); } catch (error) { fail(error); }
  finally { renderStatus(); }
};

function showIndexingDiagnostics() {
  showTab("activity");
  activityView.setTab("diagnostics");
  activityView.host.querySelector('[data-tab="diagnostics"]').focus();
}
$("index-diagnostics").onclick = $("apps-diagnostics").onclick = showIndexingDiagnostics;

async function loadSummaries() {
  try {
    summaries = (await ask({ op: "summaries" })).roots || [];
  } catch {
    summaries = summaries || [];
  }
  renderFolders();
}

function renderFolders() {
  const rows = $("folder-rows");
  rows.replaceChildren();
  if (!info.folders?.length) rows.append(element("div", "empty", "No folders yet. Add the ones DigUp should search."));
  for (const folder of info.folders || []) {
    const summary = (summaries || []).find((item) => samePath(item.path, folder)) || null;
    rows.append(folderRow(folder, summary));
    if (removing && samePath(removing, folder)) rows.append(confirmRemoval(folder, summary));
  }
  const skipped = $("skipped-rows");
  skipped.replaceChildren();
  if (!info.skipped?.length) {
    skipped.append(element("div", "empty", "None. Code projects, app bundles and caches are skipped anyway."));
  }
  for (const folder of info.skipped || []) {
    const row = element("div", "row");
    const text = element("div", "text");
    text.append(element("div", "path", shown(folder)));
    row.append(text, removeButton("Search this folder again", () => {
      setSkipped(info.skipped.filter((path) => path !== folder));
    }));
    skipped.append(row);
  }
}

/// The fields: set from the settings when the window opens or they change, never while you're editing them.
function renderFields() {
  if (!typesDraft.dirty) $("types").value = (info.skipTypes || []).join(", ");
  if (!hoursDraft.dirty) {
    const hours = info.indexHours || { on: false, start: 60, end: 420 };
    $("hours").checked = hours.on;
    $("times").hidden = !hours.on;
    $("hours-start").value = clock(hours.start);
    $("hours-end").value = clock(hours.end);
  }
}

/// A folder searched (with `code`, a code folder): its name, where it is, what's in it, how much of it is indexed, and
/// Remove.
function folderRow(folder, summary, code = false) {
  const row = element("div", "row");
  const text = element("div", "text");
  const name = element("div", "name", nameOf(folder));
  if (summary?.missing || summary?.unreadable) name.append(element("span", "flag", summary.missing ? "Not connected" : "No access"));
  text.append(name, element("div", "path", shown(folder)));
  if (summary && Object.keys(summary.kinds || {}).length) text.append(element("div", "counts", countsText(summary.kinds)));
  const side = element("div", "side");
  if (summary) {
    side.append(element("div", "indexed", summary.missing || summary.unreadable ? "Kept for when it's back"
      : `${summary.indexed.toLocaleString()} of ${summary.files.toLocaleString()} indexed`));
    const states = [
      summary.pending ? `${summary.pending.toLocaleString()} waiting` : null,
      summary.unfinished ? `${summary.unfinished.toLocaleString()} long ${summary.unfinished === 1 ? "file" : "files"} to finish` : null,
      summary.skipped ? `${summary.skipped.toLocaleString()} skipped` : null,
      summary.failed ? `${summary.failed.toLocaleString()} couldn't be read` : null,
    ].filter(Boolean).join(" · ");
    if (states) side.append(element("div", "states", states));
  }
  const priority = element("button", "link folder-priority", "Index this first");
  const priorityKey = (code ? "code:" : "files:") + folder;
  priority.type = "button";
  priority.dataset.priorityKey = priorityKey;
  priority.dataset.unavailable = String(Boolean(summary?.missing || summary?.unreadable));
  priority.setAttribute("aria-label", "Index this first: " + nameOf(folder));
  priority.disabled = priorityPending.has(priorityKey) || Boolean(summary?.missing || summary?.unreadable);
  priority.onclick = async () => {
    if (priorityPending.has(priorityKey)) return;
    priorityPending.add(priorityKey); priority.disabled = true;
    const message = $(code ? "code-priority-status" : "folder-priority-status");
    message.textContent = "Saving folder priority…";
    try {
      const result = await invoke("index_folder_first", { path: folder, code });
      message.textContent = result?.active
        ? "Folder prioritized. The current operation can finish before it takes effect."
        : "Priority saved for the next indexing batch. Pause and schedule settings are unchanged.";
    } catch (error) { message.textContent = error?.message || String(error); }
    finally {
      priorityPending.delete(priorityKey);
      for (const button of document.querySelectorAll(".folder-priority"))
        if (button.dataset.priorityKey === priorityKey) button.disabled = button.dataset.unavailable === "true";
    }
  };
  side.append(priority);
  row.append(text, side, removeButton(code ? "Stop searching the code in this folder" : "Stop searching this folder", () => {
    if (code) {
      removingCode = folder;
      renderCode();
    } else {
      removing = folder;
      renderFolders();
    }
  }));
  return row;
}

/// "Stop searching “Pictures”?", in place, as the Mac app asks.
function confirmRemoval(folder, summary, code = false) {
  const box = element("div", "confirm");
  const files = summary ? `Its ${summary.files.toLocaleString()} ${summary.files === 1 ? "file leaves" : "files leave"}` : "Its files leave";
  const last = code && (info.code?.folders || []).length === 1;
  box.append(element("p", "", code
    ? `Stop searching the code in “${nameOf(folder)}”? ${files} the code index.${last ? " That turns code search off." : ""}`
    : `Stop searching “${nameOf(folder)}”? ${files} the index. Adding it back later indexes them again.`));
  const actions = element("div", "actions");
  const cancel = element("button", "", "Cancel");
  cancel.onclick = () => {
    removing = removingCode = null;
    renderFolders();
    renderCode();
  };
  const remove = element("button", "danger", "Remove");
  remove.onclick = async () => {
    removing = removingCode = null;
    try {
      await invoke(code ? "remove_code_folder" : "remove_folder", { folder });
    } catch (error) {
      fail(error);
    }
    await refresh();
  };
  actions.append(cancel, remove);
  box.append(actions);
  return box;
}

function removeButton(title, action) {
  const button = element("button", "remove", "−");
  button.title = title;
  button.setAttribute("aria-label", title);
  button.onclick = action;
  return button;
}

async function setSkipped(skipped) {
  try {
    await invoke("set_skipped", { skipped });
  } catch (error) {
    fail(error);
  }
  await refresh();
}

$("add-folders").onclick = () => invoke("choose_folders").catch(fail);
$("skip-folder").onclick = async () => {
  const picked = await invoke("pick_folders");
  if (picked.length) setSkipped([...(info.skipped || []), ...picked.filter((path) => !info.skipped.includes(path))]);
};

const typesDraft = settingDraft("types-feedback", $("types"), "set_skip_types",
  () => ({ types: $("types").value }), list => {
    info.skipTypes = list;
    $("types").value = list.join(", ");
  });
$("types").addEventListener("input", typesDraft.edit);
$("types").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.isComposing) typesDraft.save(true);
});
$("types").addEventListener("blur", event => {
  if (!$("types-feedback").contains(event.relatedTarget)) typesDraft.save();
});

const hoursDraft = settingDraft("hours-feedback", $("hours"), "set_index_hours",
  () => ({ on: $("hours").checked, start: minutes($("hours-start").value, 60), end: minutes($("hours-end").value, 420) }),
  (_, hours) => { info.indexHours = hours; });
for (const id of ["hours", "hours-start", "hours-end"]) {
  $(id).addEventListener("input", hoursDraft.edit);
  $(id).addEventListener("change", event => {
    $("times").hidden = !$("hours").checked;
    hoursDraft.save(false, event.currentTarget);
  });
}

// MARK: Code

async function loadCodeSummaries() {
  if (!(info.code?.folders || []).length) {
    codeSummaries = [];
  } else {
    try {
      codeSummaries = (await ask({ op: "summaries", code: true })).roots || [];
    } catch {
      codeSummaries = codeSummaries || [];
    }
  }
  renderCode();
}

function renderCode() {
  const code = info.code || { folders: [], editors: [], editor: "default" };
  const on = code.folders.length > 0;
  // How far the code index is, over all code folders.
  const total = { files: 0, indexed: 0, pending: 0 };
  for (const summary of codeSummaries || []) {
    for (const name of Object.keys(total)) total[name] += summary[name] || 0;
  }
  $("code-status").hidden = !on || codeSummaries == null;
  $("code-status-line").textContent = total.pending
    ? `Reading code: ${total.indexed.toLocaleString()} of ${total.files.toLocaleString()} files`
    : `${total.indexed.toLocaleString()} ${total.indexed === 1 ? "file" : "files"} of code searchable`;
  const size = info.storage?.codeBytes;
  $("code-status-detail").textContent = size ? `The code index takes ${bytes(size)}` : "";

  const rows = $("code-rows");
  rows.replaceChildren();
  if (!on) rows.append(element("div", "empty", "Code search is off. Choose the folders that hold your code to turn it on."));
  for (const folder of code.folders) {
    const summary = (codeSummaries || []).find((item) => samePath(item.path, folder)) || null;
    rows.append(folderRow(folder, summary, true));
    if (removingCode && samePath(removingCode, folder)) rows.append(confirmRemoval(folder, summary, true));
  }
  $("add-code").textContent = on ? "Add Folders…" : "Choose Code Folders…";

  const select = $("code-editor");
  if (!editorDraft.dirty) {
    const options = [...code.editors, { id: "default", name: "The file's default app" }];
    select.replaceChildren(...options.map((editor) => {
      const option = element("option", "", editor.name);
      option.value = editor.id;
      return option;
    }));
    select.value = code.editor;
  }
  $("code-off").hidden = !on || !$("code-off-confirm").hidden;
}

$("add-code").onclick = () => invoke("choose_code_folders").catch(fail);
const editorDraft = settingDraft("editor-feedback", $("code-editor"), "set_code_editor",
  () => ({ editor: $("code-editor").value }), (_, { editor }) => { info.code.editor = editor; });
$("code-editor").addEventListener("change", () => {
  editorDraft.edit();
  editorDraft.save();
});
$("code-off").onclick = () => {
  const size = info.storage?.codeBytes;
  $("code-off-text").textContent = "Turn off code search? Its index" + (size ? ` (${bytes(size)})` : "")
    + " is deleted, and turning it on again reads the code again.";
  $("code-off-confirm").hidden = false;
  $("code-off").hidden = true;
};
$("code-off-cancel").onclick = () => {
  $("code-off-confirm").hidden = true;
  renderCode();
};
$("code-off-go").onclick = async () => {
  $("code-off-confirm").hidden = true;
  try {
    await invoke("turn_off_code");
  } catch (error) {
    fail(error);
  }
  await refresh();
};

// MARK: Storage

function renderStorage() {
  const storage = info.storage || {}, model = (info.state || {}).model || {};
  const backend = info.acceleration?.backend;
  const openvino = usesOpenVINO(backend);
  const device = backend === "openvino-igpu" ? "Intel integrated GPU" : "Intel NPU";
  const states = { ready: openvino ? `Verified on ${device}` : "Downloaded", checking: openvino ? `Verifying ${device} execution…` : "Checking…",
    waiting: "Waiting for the network", failed: "Model unavailable" };
  $("model-status").textContent = model.state === "downloading"
    ? `Downloading · ${model.total ? Math.floor((100 * model.bytes) / model.total) : 0}%` : states[model.state] || "";
  $("model-package").textContent = "Google · Apache 2.0 · " + (openvino ? "OpenVINO bundle" : "865 MB");
  pathButton($("model-path"), storage.models);
  $("index-size").textContent = bytes(storage.indexBytes || 0) + (storage.codeBytes ? ` (code ${bytes(storage.codeBytes)})` : "");
  pathButton($("index-path"), storage.index);
  $("version").textContent = `DigUp ${info.version || ""} · EmbeddingGemma 2 by Google (Apache 2.0), `
    + (openvino ? `run by OpenVINO on ${device} (Apache 2.0).` : "run by llama.cpp on GPU (MIT).");
  $("licenses").hidden = !info.licenses;
}

/// A folder's path; a click shows it in the file manager.
function pathButton(button, path) {
  button.replaceChildren();
  if (!path) return;
  const inner = document.createElement("bdi");
  inner.textContent = shown(path);
  button.append(inner);
  button.title = isWindows ? "Show in Explorer" : "Show in Files";
  button.onclick = () => invoke("reveal", { path }).catch(fail);
}

// MARK: Words

function countsText(kinds) {
  const part = (count, one, many) => (count > 0 ? `${count.toLocaleString()} ${count === 1 ? one : many}` : null);
  return [
    part((kinds.image || 0) + (kinds.screenshot || 0), "picture", "pictures"),
    part(kinds.pdf, "PDF", "PDFs"),
    part(kinds.doc, "document", "documents"),
    part(kinds.audio, "recording", "recordings"),
    part(kinds.video, "video", "videos"),
    part(kinds.code, "file of code", "files of code"),
  ].filter(Boolean).join(" · ");
}

/// Sizes the way file managers count them: "62 KB", "2.1 MB".
function bytes(count) {
  if (count < 1000) return `${count} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = count / 1000, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1; }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function clock(minute) {
  return `${String(Math.trunc(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function minutes(text, fallback) {
  const match = /^(\d{1,2}):(\d{2})/.exec(text || "");
  return match ? Number(match[1]) * 60 + Number(match[2]) : fallback;
}

function nameOf(path) {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function shown(path) {
  return isWindows ? path.replaceAll("/", "\\") : path;
}

function samePath(a, b) {
  const plain = (path) => (path || "").replaceAll("\\", "/").replace(/\/$/, "");
  return isWindows ? plain(a).toLowerCase() === plain(b).toLowerCase() : plain(a) === plain(b);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function fail(error) {
  $("settings-error").textContent = error?.message || String(error);
}

function clearSaveFeedback(id) {
  const feedback = $(id), message = feedback.querySelector("p");
  message.textContent = "";
  message.hidden = true;
  feedback.querySelector("button").hidden = true;
}

function showSaveFailure(id, control, error, retry) {
  const feedback = $(id), message = feedback.querySelector("p"), button = feedback.querySelector("button");
  message.hidden = false;
  message.textContent = error?.message || String(error);
  button.hidden = false;
  button.onclick = () => {
    control.focus({ preventScroll: true });
    retry();
  };
  if (control.getClientRects().length && [control, document.body].includes(document.activeElement)) {
    feedback.scrollIntoView({ block: "nearest" });
  }
}

function settingDraft(feedback, control, command, read, accept) {
  let revision = 0, attempted = -1, dirty = false, pending = false, queued = null;
  async function save(retry = false, origin = control) {
    if (!dirty || (!retry && attempted === revision)) return;
    if (pending) { queued = origin; return; }
    const args = read(), submitted = revision;
    attempted = submitted;
    pending = true;
    clearSaveFeedback(feedback);
    try {
      const reply = await invoke(command, args);
      if (submitted === revision) {
        accept(reply, args);
        dirty = false;
        revision++;
      }
    } catch (error) {
      if (submitted === revision) showSaveFailure(feedback, origin, error, () => save(true, origin));
    } finally {
      pending = false;
      const next = queued;
      queued = null;
      if (next) save(false, next);
    }
  }
  return { get dirty() { return dirty; }, get revision() { return revision; },
    edit() { revision++; dirty = true; }, save };
}

// MARK: Start

async function refresh() {
  const personalRevision = personalizationRevision;
  const typesRevision = typesDraft.revision, hoursRevision = hoursDraft.revision, editorRevision = editorDraft.revision;
  const fresh = await invoke("settings_info"), previousDiscovery = info.discovery;
  if (personalizationPending || personalRevision !== personalizationRevision) fresh.personalization = info.personalization;
  if (typesDraft.dirty || typesRevision !== typesDraft.revision) fresh.skipTypes = info.skipTypes;
  if (hoursDraft.dirty || hoursRevision !== hoursDraft.revision) fresh.indexHours = info.indexHours;
  if (fresh.code && info.code && (editorDraft.dirty || editorRevision !== editorDraft.revision)) fresh.code.editor = info.code.editor;
  info = fresh;
  if (previousDiscovery && fresh.discovery) {
    info.discovery = previousDiscovery; DiscoverySettings.accept("discovery", fresh.discovery);
  }
  renderGeneral();
  renderStatus();
  renderFolders();
  renderFields();
  renderStorage();
  renderCode();
  renderApplications();
  if (!$("folders").hidden) loadSummaries();
  if (!$("code").hidden) loadCodeSummaries();
}

// Back from the code folders window (or anything else that changed the settings): shown as they are now.
window.addEventListener("focus", () => { refresh().catch(() => {}); });
tauri.event.listen("settings-tab", ({ payload }) => showSettingsDestination(payload));

// Indexing as it goes, and what's indexed under each folder at most every two seconds.
let summariesTimer = null;
tauri.event.listen("state", ({ payload }) => {
  const before = info.state || {};
  info.state = payload;
  renderStatus();
  renderApplications(true);
  renderStorage();
  renderUpdates();
  // The code index's progress isn't in the state: its folders are asked again while the tab is up.
  const counts = payload.searchable !== before.searchable || payload.pending !== before.pending;
  const load = !$("folders").hidden && counts ? loadSummaries : !$("code").hidden ? loadCodeSummaries : null;
  if (load && !summariesTimer) {
    summariesTimer = setTimeout(() => { summariesTimer = null; load(); }, 2000);
  }
});

async function start() {
  await refresh();
  // Debug runs (--debug-settings): the page is up.
  if (info.debug) {
    const report = await invoke("indexing_diagnostics");
    const diagnostics = JSON.parse(report.split("\n\n--- ")[0]);
    const activity = await invoke("activity_snapshot");
    activityView.update(activity, "");
    invoke("debug_report", { report: { settings: true, hotkey: info.hotkey, openAtLogin: info.openAtLogin,
                                       canOpenAtLogin: info.canOpenAtLogin, folders: info.folders,
                                       diagnosticBuild: diagnostics.build, diagnosticBlocker: diagnostics.blockedBy,
                                       activitySchema: activity.schemaVersion, activityPhase: activity.files.phase,
                                       activityRendered: Boolean(activityView.get("phase").textContent),
                                       accelerator: $("accelerator").value, cpuOption: Boolean($("accelerator").querySelector('option[value="cpu"]')) } }).catch(() => {});
  }
  const asked = new URLSearchParams(location.search).get("tab");   // dev snapshots: ?tab=folders
  if (asked) showSettingsDestination(asked); else showTab("general");
}

start();
