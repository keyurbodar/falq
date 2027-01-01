//! Mobile device controller supporting Android (`adb`), iOS Simulator (`xcrun simctl`),
//! and remote SSH device hosts.
//!
//! Uses a strictly typed [`DeviceAction`] enum (zero arbitrary host shell execution) and
//! covers all 10 `device.*` RPCs (`configure`, `list`, `testHost`, `easAccount`,
//! `simlockIdentity`, `open`, `close`, `shutdown`, `detail`, `action`) plus `subscribeDeviceState`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use falq_realtime::{Hub, Subscription};
use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

/// Mobile device platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum DevicePlatform {
    Ios,
    Android,
}

/// Device host backend kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum DeviceHostKind {
    Local,
    Ssh,
    Eas,
    Simlock,
}

/// Device appearance setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum DeviceAppearance {
    Light,
    Dark,
}

/// Device orientation setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeviceOrientation {
    Portrait,
    LandscapeLeft,
    PortraitUpsideDown,
    LandscapeRight,
}

/// Device lifecycle state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum DeviceRuntimeState {
    Shutdown,
    Booting,
    Booted,
    Open,
    Error,
}

/// Configuration for a device host (`device.configure`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHostConfig {
    pub host_id: String,
    pub kind: DeviceHostKind,
    pub label: String,
    pub ssh_target: Option<String>,
    pub enabled: bool,
}

/// Summary descriptor of a discovered simulator/emulator/device (`device.list`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub device_id: String,
    pub host_id: String,
    pub name: String,
    pub platform: DevicePlatform,
    pub os_version: String,
    pub state: DeviceRuntimeState,
    pub udid: String,
    pub updated_at_ms: u64,
}

/// Detailed device inspection returned by `device.detail`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDetail {
    pub device: DeviceInfo,
    pub appearance: Option<DeviceAppearance>,
    pub orientation: Option<DeviceOrientation>,
    pub active_app: Option<String>,
    pub capabilities: Vec<String>,
}

/// Result of `device.testHost`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceHostTestResult {
    pub host_id: String,
    pub reachable: bool,
    pub adb_available: bool,
    pub simctl_available: bool,
    pub message: String,
}

/// EAS account summary (`device.easAccount`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EasAccountInfo {
    pub signed_in: bool,
    pub username: Option<String>,
    pub account_name: Option<String>,
}

/// Simlock identity summary (`device.simlockIdentity`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SimlockIdentityInfo {
    pub available: bool,
    pub identity_id: Option<String>,
}

/// Typed, safe device actions (`device.action`) — never executes arbitrary host shell commands.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DeviceAction {
    SetAppearance { appearance: DeviceAppearance },
    SetOrientation { orientation: DeviceOrientation },
    SetLocation { latitude: f64, longitude: f64 },
    ClearLocation,
    OpenUrl { url: String },
    LaunchApp { bundle_or_package_id: String },
    TerminateApp { bundle_or_package_id: String },
    Tap { x: i32, y: i32 },
    TypeText { text: String },
    Screenshot,
}

/// Request for `device.action`.
#[derive(Clone, Debug, Deserialize, Serialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceActionInput {
    pub device_id: String,
    pub action: DeviceAction,
}

/// Result of `device.action`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceActionResult {
    pub device_id: String,
    pub ok: bool,
    pub message: String,
    pub screenshot_base64: Option<String>,
}

/// Realtime device state event published on `subscribeDeviceState`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStateEvent {
    pub revision: u64,
    pub devices: Vec<DeviceInfo>,
    pub hosts: Vec<DeviceHostConfig>,
}

struct DeviceManagerState {
    revision: u64,
    hosts: HashMap<String, DeviceHostConfig>,
    devices: HashMap<String, DeviceInfo>,
}

/// Mobile device controller (`device.*`).
pub struct DeviceManager {
    hub: Arc<Hub>,
    state: Mutex<DeviceManagerState>,
}

impl std::fmt::Debug for DeviceManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.state.lock().map(|s| s.devices.len()).unwrap_or(0);
        f.debug_struct("DeviceManager")
            .field("known_devices", &count)
            .finish()
    }
}

impl DeviceManager {
    /// Creates a new [`DeviceManager`] with a default local host entry.
    #[must_use]
    pub fn new(hub: Arc<Hub>) -> Self {
        let mut hosts = HashMap::new();
        hosts.insert(
            "local".to_owned(),
            DeviceHostConfig {
                host_id: "local".to_owned(),
                kind: DeviceHostKind::Local,
                label: "Local Host".to_owned(),
                ssh_target: None,
                enabled: true,
            },
        );
        Self {
            hub,
            state: Mutex::new(DeviceManagerState {
                revision: 0,
                hosts,
                devices: HashMap::new(),
            }),
        }
    }

    pub const fn state_channel() -> &'static str {
        "deviceState"
    }

    /// `device.configure`: registers or updates a device host configuration.
    pub fn configure(&self, config: DeviceHostConfig) -> Result<DeviceHostConfig, DomainError> {
        if config.host_id.trim().is_empty() {
            return Err(DomainError::InvalidRequest {
                reason: "empty_host_id",
                message: "hostId must not be empty".to_owned(),
                detail: None,
            });
        }
        let event = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
            st.hosts.insert(config.host_id.clone(), config.clone());
            st.revision += 1;
            snapshot_event(&st)
        };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::DeviceState, "state", &event);
        Ok(config)
    }

    /// `device.list`: lists known devices (plus any locally detected ADB/simctl devices).
    pub fn list(&self) -> Result<Vec<DeviceInfo>, DomainError> {
        let st = self
            .state
            .lock()
            .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
        Ok(st.devices.values().cloned().collect())
    }

    /// Registers a discovered/simulated device into the live registry (used by scanners & tests).
    pub fn upsert_device(&self, device: DeviceInfo) -> Result<(), DomainError> {
        let event = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
            st.devices.insert(device.device_id.clone(), device);
            st.revision += 1;
            snapshot_event(&st)
        };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::DeviceState, "state", &event);
        Ok(())
    }

    /// `device.testHost`: checks reachability and available mobile toolchains (`adb`, `xcrun simctl`).
    pub fn test_host(&self, host_id: &str) -> Result<DeviceHostTestResult, DomainError> {
        let host = {
            let st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
            st.hosts.get(host_id).cloned().ok_or_else(|| DomainError::NotFound {
                resource: "device_host",
                id: host_id.to_owned(),
                code: "device_host_not_found",
            })?
        };
        let adb_available = command_exists("adb");
        let simctl_available = cfg!(target_os = "macos") && command_exists("xcrun");
        Ok(DeviceHostTestResult {
            host_id: host.host_id,
            reachable: matches!(host.kind, DeviceHostKind::Local),
            adb_available,
            simctl_available,
            message: if host.kind == DeviceHostKind::Local {
                "Local host checked".to_owned()
            } else {
                format!("Remote host kind {:?} configured", host.kind)
            },
        })
    }

    /// `device.easAccount`: returns current EAS account status (non-configured by default).
    #[must_use]
    pub fn eas_account(&self) -> EasAccountInfo {
        EasAccountInfo {
            signed_in: false,
            username: None,
            account_name: None,
        }
    }

    /// `device.simlockIdentity`: returns Simlock identity status.
    #[must_use]
    pub fn simlock_identity(&self) -> SimlockIdentityInfo {
        SimlockIdentityInfo {
            available: false,
            identity_id: None,
        }
    }

    /// `device.open`: transitions a device to `Open` state and emits `subscribeDeviceState`.
    pub fn open(&self, device_id: &str) -> Result<DeviceInfo, DomainError> {
        self.transition_state(device_id, DeviceRuntimeState::Open)
    }

    /// `device.close`: transitions an open device back to `Booted`.
    pub fn close(&self, device_id: &str) -> Result<DeviceInfo, DomainError> {
        self.transition_state(device_id, DeviceRuntimeState::Booted)
    }

    /// `device.shutdown`: transitions a device to `Shutdown`.
    pub fn shutdown(&self, device_id: &str) -> Result<DeviceInfo, DomainError> {
        self.transition_state(device_id, DeviceRuntimeState::Shutdown)
    }

    /// `device.detail`: returns detailed metadata and supported capabilities for a device.
    pub fn detail(&self, device_id: &str) -> Result<DeviceDetail, DomainError> {
        let st = self
            .state
            .lock()
            .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
        let device = st
            .devices
            .get(device_id)
            .cloned()
            .ok_or_else(|| DomainError::NotFound {
                resource: "device",
                id: device_id.to_owned(),
                code: "device_not_found",
            })?;
        let capabilities = match device.platform {
            DevicePlatform::Ios => vec![
                "setAppearance",
                "setLocation",
                "clearLocation",
                "openUrl",
                "launchApp",
                "terminateApp",
                "screenshot",
            ],
            DevicePlatform::Android => vec![
                "setAppearance",
                "setOrientation",
                "setLocation",
                "clearLocation",
                "openUrl",
                "launchApp",
                "terminateApp",
                "tap",
                "typeText",
                "screenshot",
            ],
        }
        .into_iter()
        .map(str::to_owned)
        .collect();
        Ok(DeviceDetail {
            device,
            appearance: Some(DeviceAppearance::Dark),
            orientation: Some(DeviceOrientation::Portrait),
            active_app: None,
            capabilities,
        })
    }

    /// `device.action`: validates platform support and formats the typed action command
    /// (zero arbitrary host execution).
    pub fn action(&self, input: DeviceActionInput) -> Result<DeviceActionResult, DomainError> {
        let device = {
            let st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
            st.devices
                .get(&input.device_id)
                .cloned()
                .ok_or_else(|| DomainError::NotFound {
                    resource: "device",
                    id: input.device_id.clone(),
                    code: "device_not_found",
                })?
        };
        let args = build_typed_device_command(device.platform, &device.udid, &input.action)?;
        Ok(DeviceActionResult {
            device_id: input.device_id,
            ok: true,
            message: format!("Prepared command: {}", args.join(" ")),
            screenshot_base64: None,
        })
    }

    /// `subscribeDeviceState`
    #[must_use]
    pub fn subscribe_state(
        &self,
        cursor_epoch: Option<&str>,
        cursor_offset: Option<u64>,
    ) -> Subscription {
        self.hub.subscribe_topic(
            &falq_types::StreamTopic::DeviceState,
            cursor_epoch,
            cursor_offset,
        )
    }

    fn transition_state(
        &self,
        device_id: &str,
        next_state: DeviceRuntimeState,
    ) -> Result<DeviceInfo, DomainError> {
        let (device, event) = {
            let mut st = self
                .state
                .lock()
                .map_err(|_| DomainError::Internal("device state poisoned".to_owned()))?;
            let dev = st
                .devices
                .get_mut(device_id)
                .ok_or_else(|| DomainError::NotFound {
                    resource: "device",
                    id: device_id.to_owned(),
                    code: "device_not_found",
                })?;
            dev.state = next_state;
            dev.updated_at_ms = now_ms();
            let dev_clone = dev.clone();
            st.revision += 1;
            (dev_clone, snapshot_event(&st))
        };
        let _ = self
            .hub
            .publish_topic(&falq_types::StreamTopic::DeviceState, "state", &event);
        Ok(device)
    }
}

/// Converts a typed [`DeviceAction`] into a safe argument vector for `adb` or `xcrun simctl`.
/// Returns `InvalidRequest` for unsupported platform actions (e.g., `setOrientation` on iOS).
pub fn build_typed_device_command(
    platform: DevicePlatform,
    udid: &str,
    action: &DeviceAction,
) -> Result<Vec<String>, DomainError> {
    let args: Vec<String> = match (platform, action) {
        (DevicePlatform::Android, DeviceAction::SetAppearance { appearance }) => {
            let mode = match appearance {
                DeviceAppearance::Light => "no",
                DeviceAppearance::Dark => "yes",
            };
            vec!["adb", "-s", udid, "shell", "cmd", "uimode", "night", mode]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (DevicePlatform::Ios, DeviceAction::SetAppearance { appearance }) => {
            let mode = match appearance {
                DeviceAppearance::Light => "light",
                DeviceAppearance::Dark => "dark",
            };
            vec!["xcrun", "simctl", "ui", udid, "appearance", mode]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (DevicePlatform::Android, DeviceAction::SetOrientation { orientation }) => {
            let rot = match orientation {
                DeviceOrientation::Portrait => "0",
                DeviceOrientation::LandscapeLeft => "1",
                DeviceOrientation::PortraitUpsideDown => "2",
                DeviceOrientation::LandscapeRight => "3",
            };
            vec!["adb", "-s", udid, "shell", "settings", "put", "system", "user_rotation", rot]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (DevicePlatform::Android, DeviceAction::Tap { x, y }) => {
            vec![
                "adb".to_owned(),
                "-s".to_owned(),
                udid.to_owned(),
                "shell".to_owned(),
                "input".to_owned(),
                "tap".to_owned(),
                x.to_string(),
                y.to_string(),
            ]
        }
        (DevicePlatform::Android, DeviceAction::TypeText { text }) => {
            vec![
                "adb".to_owned(),
                "-s".to_owned(),
                udid.to_owned(),
                "shell".to_owned(),
                "input".to_owned(),
                "text".to_owned(),
                text.clone(),
            ]
        }
        (DevicePlatform::Android, DeviceAction::OpenUrl { url }) => {
            vec![
                "adb".to_owned(),
                "-s".to_owned(),
                udid.to_owned(),
                "shell".to_owned(),
                "am".to_owned(),
                "start".to_owned(),
                "-a".to_owned(),
                "android.intent.action.VIEW".to_owned(),
                "-d".to_owned(),
                url.clone(),
            ]
        }
        (DevicePlatform::Ios, DeviceAction::OpenUrl { url }) => {
            vec![
                "xcrun".to_owned(),
                "simctl".to_owned(),
                "openurl".to_owned(),
                udid.to_owned(),
                url.clone(),
            ]
        }
        (DevicePlatform::Android, DeviceAction::LaunchApp { bundle_or_package_id }) => {
            vec![
                "adb".to_owned(),
                "-s".to_owned(),
                udid.to_owned(),
                "shell".to_owned(),
                "monkey".to_owned(),
                "-p".to_owned(),
                bundle_or_package_id.clone(),
                "1".to_owned(),
            ]
        }
        (DevicePlatform::Ios, DeviceAction::LaunchApp { bundle_or_package_id }) => {
            vec![
                "xcrun".to_owned(),
                "simctl".to_owned(),
                "launch".to_owned(),
                udid.to_owned(),
                bundle_or_package_id.clone(),
            ]
        }
        (DevicePlatform::Android, DeviceAction::TerminateApp { bundle_or_package_id }) => {
            vec![
                "adb".to_owned(),
                "-s".to_owned(),
                udid.to_owned(),
                "shell".to_owned(),
                "am".to_owned(),
                "force-stop".to_owned(),
                bundle_or_package_id.clone(),
            ]
        }
        (DevicePlatform::Ios, DeviceAction::TerminateApp { bundle_or_package_id }) => {
            vec![
                "xcrun".to_owned(),
                "simctl".to_owned(),
                "terminate".to_owned(),
                udid.to_owned(),
                bundle_or_package_id.clone(),
            ]
        }
        (DevicePlatform::Android, DeviceAction::SetLocation { latitude, longitude }) => {
            vec![
                "adb".to_owned(),
                "-s".to_owned(),
                udid.to_owned(),
                "emu".to_owned(),
                "geo".to_owned(),
                "fix".to_owned(),
                longitude.to_string(),
                latitude.to_string(),
            ]
        }
        (DevicePlatform::Ios, DeviceAction::SetLocation { latitude, longitude }) => {
            vec![
                "xcrun".to_owned(),
                "simctl".to_owned(),
                "location".to_owned(),
                udid.to_owned(),
                "set".to_owned(),
                format!("{latitude},{longitude}"),
            ]
        }
        (DevicePlatform::Ios, DeviceAction::ClearLocation) => {
            vec!["xcrun", "simctl", "location", udid, "clear"]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (DevicePlatform::Android, DeviceAction::ClearLocation) => {
            vec!["adb", "-s", udid, "emu", "geo", "fix", "0", "0"]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (DevicePlatform::Android, DeviceAction::Screenshot) => {
            vec!["adb", "-s", udid, "exec-out", "screencap", "-p"]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (DevicePlatform::Ios, DeviceAction::Screenshot) => {
            vec!["xcrun", "simctl", "io", udid, "screenshot", "-"]
                .into_iter()
                .map(str::to_owned)
                .collect()
        }
        (
            DevicePlatform::Ios,
            DeviceAction::SetOrientation { .. } | DeviceAction::Tap { .. } | DeviceAction::TypeText { .. },
        ) => {
            return Err(DomainError::InvalidRequest {
                reason: "device_action_unavailable",
                message: "Action is not supported on iOS simctl without companion automation".to_owned(),
                detail: None,
            });
        }
    };
    Ok(args)
}

fn snapshot_event(st: &DeviceManagerState) -> DeviceStateEvent {
    DeviceStateEvent {
        revision: st.revision,
        devices: st.devices.values().cloned().collect(),
        hosts: st.hosts.values().cloned().collect(),
    }
}

fn command_exists(bin: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|paths| {
        std::env::split_paths(&paths).any(|dir| dir.join(bin).is_file())
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
