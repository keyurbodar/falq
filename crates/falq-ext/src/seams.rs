//! Core extension seams: `ProviderBridge` (with automatic mobile fallback card)
//! and `EnvironmentProvider`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::manifest::{DeclarativeComponentKind, DeclarativePanelNode, DeclarativePanelSpec};

/// Optional declarative presentation metadata for mobile / zero-JS hosts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativePresentation {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel: Option<DeclarativePanelSpec>,
}

/// Bridge describing a plugin-provided backend or harness provider.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderBridge {
    pub id: String,
    pub display_name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presentation: Option<DeclarativePresentation>,
}

impl ProviderBridge {
    /// Returns the plugin's declared presentation if present, or synthesizes
    /// an automatic fallback card so Web-first plugins never break mobile hosts.
    #[must_use]
    pub fn mobile_card_or_fallback(&self) -> DeclarativePresentation {
        if let Some(ref pres) = self.presentation {
            return pres.clone();
        }
        DeclarativePresentation {
            title: self.display_name.clone(),
            subtitle: Some(format!("{} v{}", self.id, self.version)),
            badge: Some("Fallback".to_owned()),
            icon: None,
            panel: Some(DeclarativePanelSpec {
                id: format!("{}-fallback", self.id),
                title: self.display_name.clone(),
                slot: "provider-card".to_owned(),
                nodes: vec![DeclarativePanelNode {
                    kind: DeclarativeComponentKind::Card,
                    id: None,
                    text: None,
                    token: None,
                    props: BTreeMap::new(),
                    children: vec![
                        DeclarativePanelNode {
                            kind: DeclarativeComponentKind::Heading,
                            id: None,
                            text: Some(self.display_name.clone()),
                            token: None,
                            props: BTreeMap::new(),
                            children: Vec::new(),
                        },
                        DeclarativePanelNode {
                            kind: DeclarativeComponentKind::Text,
                            id: None,
                            text: Some(format!("Provider {} v{}", self.id, self.version)),
                            token: None,
                            props: BTreeMap::new(),
                            children: Vec::new(),
                        },
                    ],
                }],
                mobile_hint: Some("Auto-generated fallback presentation".to_owned()),
            }),
        }
    }
}

/// Execution environment seam supporting local worktrees, remote nodes, and sandboxes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EnvironmentProvider {
    CowWorktree { root: String },
    GitWorktree { repo_path: String, branch: String },
    RemoteNode { node_id: String, endpoint: String },
    Sandbox { image: String, profile: String },
}

impl EnvironmentProvider {
    /// Returns the canonical variant label.
    #[must_use]
    pub const fn kind_name(&self) -> &'static str {
        match self {
            Self::CowWorktree { .. } => "cowWorktree",
            Self::GitWorktree { .. } => "gitWorktree",
            Self::RemoteNode { .. } => "remoteNode",
            Self::Sandbox { .. } => "sandbox",
        }
    }

    /// Returns `true` when execution occurs on a remote host over QUIC.
    #[must_use]
    pub const fn is_remote(&self) -> bool {
        match self {
            Self::RemoteNode { .. } => true,
            Self::CowWorktree { .. } | Self::GitWorktree { .. } | Self::Sandbox { .. } => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_bridge_generates_fallback_when_presentation_omitted() {
        let bridge = ProviderBridge {
            id: "acme-agent".into(),
            display_name: "Acme Agent".into(),
            version: "0.2.0".into(),
            presentation: None,
        };
        let card = bridge.mobile_card_or_fallback();
        assert_eq!(card.title, "Acme Agent");
        assert_eq!(card.badge.as_deref(), Some("Fallback"));
        assert!(card.panel.is_some());
    }
}
