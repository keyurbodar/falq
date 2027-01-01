//! Exhaustive typed WebSocket streaming topics for all 28 persistent streaming RPCs.

use std::borrow::Cow;

/// Exhaustive compile-time-checked topic enum covering all 28 persistent
/// T3 Code WebSocket streaming RPCs (`terminal.attach` and `terminal.observe`
/// share [`StreamTopic::TerminalSession`]).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum StreamTopic {
    /// `homeWidgets.subscribe` -> `"homeWidgets"`
    HomeWidgets,
    /// `orchestration.subscribeCommandOutput` -> `"orchestration:cmd:{thread_id}:{item_id}"`
    OrchestrationCommandOutput {
        thread_id: String,
        item_id: String,
    },
    /// `orchestration.subscribePromptSuggestion` -> `"orchestration:suggest:{thread_id}"`
    OrchestrationPromptSuggestion {
        thread_id: String,
    },
    /// `orchestration.subscribeShell` -> `"orchestration:shell"`
    OrchestrationShell,
    /// `orchestration.subscribeThread` -> `"orchestration:thread:{thread_id}"`
    OrchestrationThread {
        thread_id: String,
    },
    /// `peerLinks.subscribeThread` -> `"peerLinks:thread:{environment_id}:{thread_id}"`
    PeerLinksThread {
        environment_id: String,
        thread_id: String,
    },
    /// `provider.auth.subscribe` -> `"provider:auth:{instance_id}"`
    ProviderAuth {
        instance_id: String,
    },
    /// `provider.chatgpt.handoff.subscribe` -> `"provider:chatgptHandoff:{instance_id}:{attempt_id}"`
    ProviderChatgptHandoff {
        instance_id: String,
        attempt_id: String,
    },
    /// `provider.install.subscribe` -> `"provider:install:{instance_id}"`
    ProviderInstall {
        instance_id: String,
    },
    /// `pullRequests.subscribeLinkedThreadRefreshes` -> `"pullRequests:linked"`
    PullRequestsLinkedThreadRefreshes,
    /// `pullRequests.subscribeRefreshes` -> `"pullRequests:refreshes"`
    PullRequestsRefreshes,
    /// `scheduledTasks.subscribe` -> `"scheduledTasks"`
    ScheduledTasks,
    /// `subscribeAuthAccess` -> `"authAccess"`
    AuthAccess,
    /// `subscribeDeviceState` -> `"deviceState"`
    DeviceState,
    /// `subscribeDiscoveredLocalServers` -> `"discoveredLocalServers"`
    DiscoveredLocalServers,
    /// `subscribeHtmlPreviewTheme` -> `"htmlPreviewTheme:{thread_id}"`
    HtmlPreviewTheme {
        thread_id: String,
    },
    /// `subscribePreviewEvents` -> `"previewEvents"`
    PreviewEvents,
    /// `subscribeProjectClones` -> `"projectClones"`
    ProjectClones,
    /// `subscribeResourceTelemetry` -> `"resourceTelemetry"`
    ResourceTelemetry,
    /// `subscribeServerConfig` -> `"serverConfig"`
    ServerConfig,
    /// `subscribeServerLifecycle` -> `"serverLifecycle"`
    ServerLifecycle,
    /// `subscribeTerminalMetadata` -> `"terminalMetadata"`
    TerminalMetadata,
    /// `subscribeVcsBranch` -> `"vcs:branch:{cwd}"`
    VcsBranch {
        cwd: String,
    },
    /// `subscribeVcsStatus` -> `"vcs:status:{cwd}"`
    VcsStatus {
        cwd: String,
    },
    /// `subscribeWorktreeSetup` -> `"worktreeSetup:{thread_id}"`
    WorktreeSetup {
        thread_id: String,
    },
    /// `terminal.attach` and `terminal.observe` -> `"terminal:{thread_id}:{terminal_id}"`
    TerminalSession {
        thread_id: String,
        terminal_id: String,
    },
    /// `workflows.subscribe` -> `"workflows"`
    Workflows,
}

impl StreamTopic {
    /// Returns the canonical `falq-realtime::Hub` channel key for this topic.
    #[must_use]
    pub fn channel_key(&self) -> Cow<'static, str> {
        match self {
            Self::HomeWidgets => Cow::Borrowed("homeWidgets"),
            Self::OrchestrationCommandOutput { thread_id, item_id } => {
                Cow::Owned(format!("orchestration:cmd:{thread_id}:{item_id}"))
            }
            Self::OrchestrationPromptSuggestion { thread_id } => {
                Cow::Owned(format!("orchestration:suggest:{thread_id}"))
            }
            Self::OrchestrationShell => Cow::Borrowed("orchestration:shell"),
            Self::OrchestrationThread { thread_id } => {
                Cow::Owned(format!("orchestration:thread:{thread_id}"))
            }
            Self::PeerLinksThread {
                environment_id,
                thread_id,
            } => Cow::Owned(format!("peerLinks:thread:{environment_id}:{thread_id}")),
            Self::ProviderAuth { instance_id } => {
                Cow::Owned(format!("provider:auth:{instance_id}"))
            }
            Self::ProviderChatgptHandoff {
                instance_id,
                attempt_id,
            } => Cow::Owned(format!(
                "provider:chatgptHandoff:{instance_id}:{attempt_id}"
            )),
            Self::ProviderInstall { instance_id } => {
                Cow::Owned(format!("provider:install:{instance_id}"))
            }
            Self::PullRequestsLinkedThreadRefreshes => Cow::Borrowed("pullRequests:linked"),
            Self::PullRequestsRefreshes => Cow::Borrowed("pullRequests:refreshes"),
            Self::ScheduledTasks => Cow::Borrowed("scheduledTasks"),
            Self::AuthAccess => Cow::Borrowed("authAccess"),
            Self::DeviceState => Cow::Borrowed("deviceState"),
            Self::DiscoveredLocalServers => Cow::Borrowed("discoveredLocalServers"),
            Self::HtmlPreviewTheme { thread_id } => {
                Cow::Owned(format!("htmlPreviewTheme:{thread_id}"))
            }
            Self::PreviewEvents => Cow::Borrowed("previewEvents"),
            Self::ProjectClones => Cow::Borrowed("projectClones"),
            Self::ResourceTelemetry => Cow::Borrowed("resourceTelemetry"),
            Self::ServerConfig => Cow::Borrowed("serverConfig"),
            Self::ServerLifecycle => Cow::Borrowed("serverLifecycle"),
            Self::TerminalMetadata => Cow::Borrowed("terminalMetadata"),
            Self::VcsBranch { cwd } => Cow::Owned(format!("vcs:branch:{cwd}")),
            Self::VcsStatus { cwd } => Cow::Owned(format!("vcs:status:{cwd}")),
            Self::WorktreeSetup { thread_id } => Cow::Owned(format!("worktreeSetup:{thread_id}")),
            Self::TerminalSession {
                thread_id,
                terminal_id,
            } => Cow::Owned(format!("terminal:{thread_id}:{terminal_id}")),
            Self::Workflows => Cow::Borrowed("workflows"),
        }
    }

    /// Resolves a WebSocket RPC tag and string-field lookup closure into its typed
    /// [`StreamTopic`]. Returns `None` for non-streaming RPCs and one-shot progress/query streams.
    #[must_use]
    pub fn from_ws_request<'a>(
        rpc_tag: &str,
        field: impl Fn(&str) -> Option<&'a str>,
    ) -> Option<Self> {
        let get = |key: &str| field(key).unwrap_or_default().to_owned();
        match rpc_tag {
            "homeWidgets.subscribe" => Some(Self::HomeWidgets),
            "orchestration.subscribeCommandOutput" => Some(Self::OrchestrationCommandOutput {
                thread_id: get("threadId"),
                item_id: get("itemId"),
            }),
            "orchestration.subscribePromptSuggestion" => {
                Some(Self::OrchestrationPromptSuggestion {
                    thread_id: get("threadId"),
                })
            }
            "orchestration.subscribeShell" => Some(Self::OrchestrationShell),
            "orchestration.subscribeThread" => Some(Self::OrchestrationThread {
                thread_id: get("threadId"),
            }),
            "peerLinks.subscribeThread" => Some(Self::PeerLinksThread {
                environment_id: get("environmentId"),
                thread_id: get("threadId"),
            }),
            "provider.auth.subscribe" => Some(Self::ProviderAuth {
                instance_id: get("instanceId"),
            }),
            "provider.chatgpt.handoff.subscribe" => Some(Self::ProviderChatgptHandoff {
                instance_id: get("instanceId"),
                attempt_id: get("attemptId"),
            }),
            "provider.install.subscribe" => Some(Self::ProviderInstall {
                instance_id: get("instanceId"),
            }),
            "pullRequests.subscribeLinkedThreadRefreshes" => {
                Some(Self::PullRequestsLinkedThreadRefreshes)
            }
            "pullRequests.subscribeRefreshes" => Some(Self::PullRequestsRefreshes),
            "scheduledTasks.subscribe" => Some(Self::ScheduledTasks),
            "subscribeAuthAccess" => Some(Self::AuthAccess),
            "subscribeDeviceState" => Some(Self::DeviceState),
            "subscribeDiscoveredLocalServers" => Some(Self::DiscoveredLocalServers),
            "subscribeHtmlPreviewTheme" => Some(Self::HtmlPreviewTheme {
                thread_id: get("threadId"),
            }),
            "subscribePreviewEvents" => Some(Self::PreviewEvents),
            "subscribeProjectClones" => Some(Self::ProjectClones),
            "subscribeResourceTelemetry" => Some(Self::ResourceTelemetry),
            "subscribeServerConfig" => Some(Self::ServerConfig),
            "subscribeServerLifecycle" => Some(Self::ServerLifecycle),
            "subscribeTerminalMetadata" => Some(Self::TerminalMetadata),
            "subscribeVcsBranch" => Some(Self::VcsBranch { cwd: get("cwd") }),
            "subscribeVcsStatus" => Some(Self::VcsStatus { cwd: get("cwd") }),
            "subscribeWorktreeSetup" => Some(Self::WorktreeSetup {
                thread_id: get("threadId"),
            }),
            "terminal.attach" | "terminal.observe" => Some(Self::TerminalSession {
                thread_id: get("threadId"),
                terminal_id: get("terminalId"),
            }),
            "workflows.subscribe" => Some(Self::Workflows),
            _ => None,
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::wildcard_enum_match_arm)]
mod tests {
    use strum::IntoEnumIterator;

    use super::*;
    use crate::RpcMethod;

    #[test]
    fn all_28_persistent_stream_rpcs_map_to_stream_topic() {
        let mut mapped = 0usize;
        let mut one_shot = 0usize;

        for method in RpcMethod::iter().filter(|m| m.is_stream()) {
            let topic = StreamTopic::from_ws_request(method.as_ref(), |k| match k {
                "threadId" => Some("thr_1"),
                "itemId" => Some("itm_1"),
                "environmentId" => Some("env_1"),
                "instanceId" => Some("inst_1"),
                "attemptId" => Some("att_1"),
                "cwd" => Some("/repo"),
                "terminalId" => Some("term_1"),
                _ => None,
            });

            match method {
                // 28 persistent streaming RPCs must map cleanly to a typed StreamTopic.
                RpcMethod::HomeWidgetsSubscribe
                | RpcMethod::OrchestrationSubscribeCommandOutput
                | RpcMethod::OrchestrationSubscribePromptSuggestion
                | RpcMethod::OrchestrationSubscribeShell
                | RpcMethod::OrchestrationSubscribeThread
                | RpcMethod::PeerLinksSubscribeThread
                | RpcMethod::ProviderAuthSubscribe
                | RpcMethod::ProviderChatgptHandoffSubscribe
                | RpcMethod::ProviderInstallSubscribe
                | RpcMethod::PullRequestsSubscribeLinkedThreadRefreshes
                | RpcMethod::PullRequestsSubscribeRefreshes
                | RpcMethod::ScheduledTasksSubscribe
                | RpcMethod::SubscribeAuthAccess
                | RpcMethod::SubscribeDeviceState
                | RpcMethod::SubscribeDiscoveredLocalServers
                | RpcMethod::SubscribeHtmlPreviewTheme
                | RpcMethod::SubscribePreviewEvents
                | RpcMethod::SubscribeProjectClones
                | RpcMethod::SubscribeResourceTelemetry
                | RpcMethod::SubscribeServerConfig
                | RpcMethod::SubscribeServerLifecycle
                | RpcMethod::SubscribeTerminalMetadata
                | RpcMethod::SubscribeVcsBranch
                | RpcMethod::SubscribeVcsStatus
                | RpcMethod::SubscribeWorktreeSetup
                | RpcMethod::TerminalAttach
                | RpcMethod::TerminalObserve
                | RpcMethod::WorkflowsSubscribe => {
                    assert!(
                        topic.is_some(),
                        "expected StreamTopic for {}",
                        method.as_ref()
                    );
                    if let Some(t) = topic {
                        assert!(!t.channel_key().is_empty());
                    }
                    mapped += 1;
                }
                // 7 one-shot progress/query streams and hard-skipped cloud stream.
                RpcMethod::OrchestrationSearchThreadStream
                | RpcMethod::GitRunStackedAction
                | RpcMethod::ServerUpdateServerWithProgress
                | RpcMethod::ServerGetStorageCleanupReport
                | RpcMethod::ServerGetDatabaseStorage
                | RpcMethod::WorkflowsCounts
                | RpcMethod::CloudInstallRelayClient => {
                    assert!(
                        topic.is_none(),
                        "unexpected StreamTopic for one-shot stream {}",
                        method.as_ref()
                    );
                    one_shot += 1;
                }
                other => {
                    assert!(!other.is_stream());
                }
            }
        }

        assert_eq!(mapped, 28);
        assert_eq!(one_shot, 7);
    }

    #[test]
    fn canonical_channel_keys_match_spec() {
        assert_eq!(StreamTopic::HomeWidgets.channel_key(), "homeWidgets");
        assert_eq!(
            StreamTopic::OrchestrationCommandOutput {
                thread_id: "t1".into(),
                item_id: "i1".into(),
            }
            .channel_key(),
            "orchestration:cmd:t1:i1"
        );
        assert_eq!(
            StreamTopic::OrchestrationPromptSuggestion {
                thread_id: "t1".into(),
            }
            .channel_key(),
            "orchestration:suggest:t1"
        );
        assert_eq!(
            StreamTopic::OrchestrationShell.channel_key(),
            "orchestration:shell"
        );
        assert_eq!(
            StreamTopic::OrchestrationThread {
                thread_id: "t1".into(),
            }
            .channel_key(),
            "orchestration:thread:t1"
        );
        assert_eq!(
            StreamTopic::PeerLinksThread {
                environment_id: "e1".into(),
                thread_id: "t1".into(),
            }
            .channel_key(),
            "peerLinks:thread:e1:t1"
        );
        assert_eq!(
            StreamTopic::ProviderAuth {
                instance_id: "p1".into(),
            }
            .channel_key(),
            "provider:auth:p1"
        );
        assert_eq!(
            StreamTopic::ProviderChatgptHandoff {
                instance_id: "p1".into(),
                attempt_id: "a1".into(),
            }
            .channel_key(),
            "provider:chatgptHandoff:p1:a1"
        );
        assert_eq!(
            StreamTopic::ProviderInstall {
                instance_id: "p1".into(),
            }
            .channel_key(),
            "provider:install:p1"
        );
        assert_eq!(
            StreamTopic::PullRequestsLinkedThreadRefreshes.channel_key(),
            "pullRequests:linked"
        );
        assert_eq!(
            StreamTopic::PullRequestsRefreshes.channel_key(),
            "pullRequests:refreshes"
        );
        assert_eq!(StreamTopic::ScheduledTasks.channel_key(), "scheduledTasks");
        assert_eq!(StreamTopic::AuthAccess.channel_key(), "authAccess");
        assert_eq!(StreamTopic::DeviceState.channel_key(), "deviceState");
        assert_eq!(
            StreamTopic::DiscoveredLocalServers.channel_key(),
            "discoveredLocalServers"
        );
        assert_eq!(
            StreamTopic::HtmlPreviewTheme {
                thread_id: "t1".into(),
            }
            .channel_key(),
            "htmlPreviewTheme:t1"
        );
        assert_eq!(StreamTopic::PreviewEvents.channel_key(), "previewEvents");
        assert_eq!(StreamTopic::ProjectClones.channel_key(), "projectClones");
        assert_eq!(
            StreamTopic::ResourceTelemetry.channel_key(),
            "resourceTelemetry"
        );
        assert_eq!(StreamTopic::ServerConfig.channel_key(), "serverConfig");
        assert_eq!(
            StreamTopic::ServerLifecycle.channel_key(),
            "serverLifecycle"
        );
        assert_eq!(
            StreamTopic::TerminalMetadata.channel_key(),
            "terminalMetadata"
        );
        assert_eq!(
            StreamTopic::VcsBranch {
                cwd: "/repo".into(),
            }
            .channel_key(),
            "vcs:branch:/repo"
        );
        assert_eq!(
            StreamTopic::VcsStatus {
                cwd: "/repo".into(),
            }
            .channel_key(),
            "vcs:status:/repo"
        );
        assert_eq!(
            StreamTopic::WorktreeSetup {
                thread_id: "t1".into(),
            }
            .channel_key(),
            "worktreeSetup:t1"
        );
        assert_eq!(
            StreamTopic::TerminalSession {
                thread_id: "t1".into(),
                terminal_id: "term1".into(),
            }
            .channel_key(),
            "terminal:t1:term1"
        );
        assert_eq!(StreamTopic::Workflows.channel_key(), "workflows");
    }
}
