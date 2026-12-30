//! All 18 T3 `AuthEnvironmentScope` literals plus `RuntimeMode` and `InteractionMode` ceilings.

use serde::{Deserialize, Serialize};
use strum::{AsRefStr, Display, EnumCount, EnumIter, EnumString};
use ts_rs::TS;
use utoipa::ToSchema;

/// All 18 canonical T3 `AuthEnvironmentScope` literals (Spec 02).
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display, EnumString,
    EnumIter, EnumCount, TS, ToSchema,
)]
pub enum AuthScope {
    #[serde(rename = "orchestration:read")]
    #[strum(serialize = "orchestration:read")]
    OrchestrationRead,
    #[serde(rename = "orchestration:operate")]
    #[strum(serialize = "orchestration:operate")]
    OrchestrationOperate,
    #[serde(rename = "settings:write")]
    #[strum(serialize = "settings:write")]
    SettingsWrite,
    #[serde(rename = "providers:manage")]
    #[strum(serialize = "providers:manage")]
    ProvidersManage,
    #[serde(rename = "environment:maintain")]
    #[strum(serialize = "environment:maintain")]
    EnvironmentMaintain,
    #[serde(rename = "preview:operate")]
    #[strum(serialize = "preview:operate")]
    PreviewOperate,
    #[serde(rename = "diagnostics:read")]
    #[strum(serialize = "diagnostics:read")]
    DiagnosticsRead,
    #[serde(rename = "terminal:read")]
    #[strum(serialize = "terminal:read")]
    TerminalRead,
    #[serde(rename = "terminal:operate")]
    #[strum(serialize = "terminal:operate")]
    TerminalOperate,
    #[serde(rename = "filesystem:read")]
    #[strum(serialize = "filesystem:read")]
    FilesystemRead,
    #[serde(rename = "filesystem:write")]
    #[strum(serialize = "filesystem:write")]
    FilesystemWrite,
    /// Legacy decode-only scope — grants ZERO RPC access and is excluded from grants.
    #[serde(rename = "review:write")]
    #[strum(serialize = "review:write")]
    ReviewWriteLegacy,
    #[serde(rename = "source-control:write")]
    #[strum(serialize = "source-control:write")]
    SourceControlWrite,
    #[serde(rename = "access:read")]
    #[strum(serialize = "access:read")]
    AccessRead,
    #[serde(rename = "access:write")]
    #[strum(serialize = "access:write")]
    AccessWrite,
    #[serde(rename = "relay:read")]
    #[strum(serialize = "relay:read")]
    RelayRead,
    #[serde(rename = "relay:write")]
    #[strum(serialize = "relay:write")]
    RelayWrite,
    /// Admin-only scope (excluded from standard client grants).
    #[serde(rename = "relay:configure")]
    #[strum(serialize = "relay:configure")]
    RelayConfigureAdmin,
}

impl AuthScope {
    /// Returns `true` if this scope is part of the 16 standard client scopes.
    #[must_use]
    pub const fn is_standard_grant(self) -> bool {
        !matches!(self, Self::ReviewWriteLegacy | Self::RelayConfigureAdmin)
    }

    /// Returns `true` if this scope may be granted at all (17 scopes; excludes legacy `review:write`).
    #[must_use]
    pub const fn is_grantable(self) -> bool {
        !matches!(self, Self::ReviewWriteLegacy)
    }

    /// Maps granular scopes to their legacy parent for dual-compat denial payloads.
    #[must_use]
    pub const fn legacy_parent(self) -> Self {
        match self {
            Self::FilesystemRead | Self::DiagnosticsRead => Self::OrchestrationRead,
            Self::SettingsWrite
            | Self::ProvidersManage
            | Self::EnvironmentMaintain
            | Self::PreviewOperate
            | Self::SourceControlWrite
            | Self::FilesystemWrite => Self::OrchestrationOperate,
            Self::TerminalRead => Self::TerminalOperate,
            Self::RelayConfigureAdmin => Self::RelayWrite,
            Self::OrchestrationRead
            | Self::OrchestrationOperate
            | Self::TerminalOperate
            | Self::ReviewWriteLegacy
            | Self::AccessRead
            | Self::AccessWrite
            | Self::RelayRead
            | Self::RelayWrite => self,
        }
    }
}

/// Controls tool/action approval ceilings across threads and subagents.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display,
    EnumString, TS, ToSchema,
)]
pub enum RuntimeMode {
    #[serde(rename = "approval-required")]
    #[strum(serialize = "approval-required")]
    ApprovalRequired,
    #[serde(rename = "auto-accept-edits")]
    #[strum(serialize = "auto-accept-edits")]
    AutoAcceptEdits,
    #[default]
    #[serde(rename = "auto")]
    #[strum(serialize = "auto")]
    Auto,
    #[serde(rename = "full-access")]
    #[strum(serialize = "full-access")]
    FullAccess,
}

impl RuntimeMode {
    /// Privilege rank (higher = more permissive). Subagents may NEVER exceed their parent's rank.
    #[must_use]
    pub const fn rank(self) -> u8 {
        match self {
            Self::ApprovalRequired => 0,
            Self::AutoAcceptEdits | Self::Auto => 1,
            Self::FullAccess => 2,
        }
    }

    /// Clamps `self` so it never loosens beyond `ceiling`.
    #[must_use]
    pub const fn clamp(self, ceiling: Self) -> Self {
        if self.rank() > ceiling.rank() {
            ceiling
        } else {
            self
        }
    }
}

/// Controls planning vs direct execution. `Plan` always sticks across subagent hops.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize, AsRefStr, Display,
    EnumString, TS, ToSchema,
)]
pub enum InteractionMode {
    #[default]
    #[serde(rename = "default")]
    #[strum(serialize = "default")]
    Default,
    #[serde(rename = "plan")]
    #[strum(serialize = "plan")]
    Plan,
}

impl InteractionMode {
    /// Clamps `self` so `Plan` never loosens to `Default`.
    #[must_use]
    pub const fn clamp(self, ceiling: Self) -> Self {
        match ceiling {
            Self::Plan => Self::Plan,
            Self::Default => self,
        }
    }
}
