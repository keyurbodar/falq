//! Single Rust-owned WebSocket wire protocol and strongly typed DTOs for `falq`.
//!
//! TypeScript bindings are generated directly from [`protocol`] and [`dto`] via `ts-rs`
//! into `web/packages/client-runtime/src/rpc/falq.gen.ts`.

#![forbid(unsafe_code)]

pub mod dto;
pub mod protocol;

pub use dto::*;
pub use protocol::{ClientMsg, ServerMsg, WireRpcError};

/// Returns the current wall-clock time formatted as canonical RFC 3339 / ISO-8601 UTC (`...Z`).
#[must_use]
pub fn now_iso_utc() -> String {
    jiff::Timestamp::now().to_string()
}

/// Returns a future RFC 3339 / ISO-8601 UTC timestamp offset by `seconds` from now.
#[must_use]
pub fn future_iso_utc(seconds: i64) -> String {
    let ts = jiff::Timestamp::now()
        .checked_add(jiff::SignedDuration::from_secs(seconds))
        .unwrap_or_else(|_| jiff::Timestamp::now());
    ts.to_string()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::path::PathBuf;

    use falq_types::DomainError;
    use ts_rs::{Config, TS};

    use crate::{
        AcpAgentDto, AcpSearchResultDto, AuthAccessSnapshotDto, AuthAccessStreamEventDto,
        ClientMsg, IssueListResultDto, LaunchThreadResultDto, ProjectFileReadResultDto,
        ProjectsListEntriesResultDto, PullRequestListResultDto, ServerConfigSnapshotDto,
        ServerConfigStreamEventDto, ServerLifecycleEventDto, ServerMsg, ServerProviderDto,
        ServerProviderModelDto, TerminalMetadataDto, TerminalOpenResultDto,
        ThreadModelSelectionDto, ThreadProjectionDto, ThreadShellDto, UsageSnapshotDto,
        VcsBranchDto, VcsStatusDto, WireRpcError,
    };

    #[test]
    fn client_and_server_msg_roundtrip_json() -> Result<(), Box<dyn std::error::Error>> {
        let call = ClientMsg::Call {
            id: "req-1".to_owned(),
            method: "server.getConfig".to_owned(),
            params: serde_json::json!({ "compact": true }),
        };
        let encoded = serde_json::to_value(&call)?;
        assert_eq!(encoded["op"], "call");
        assert_eq!(encoded["id"], "req-1");
        assert_eq!(encoded["method"], "server.getConfig");
        let decoded: ClientMsg = serde_json::from_value(encoded)?;
        assert_eq!(decoded, call);

        let sub: ClientMsg = serde_json::from_value(serde_json::json!({
            "op": "subscribe",
            "id": "sub-1",
            "method": "subscribeServerConfig",
            "epoch": "ep-1",
            "offset": 42
        }))?;
        assert_eq!(
            sub,
            ClientMsg::Subscribe {
                id: "sub-1".to_owned(),
                method: "subscribeServerConfig".to_owned(),
                params: serde_json::Value::Null,
                epoch: Some("ep-1".to_owned()),
                offset: Some(42),
            }
        );

        let unsub: ClientMsg =
            serde_json::from_value(serde_json::json!({ "op": "unsubscribe", "id": "sub-1" }))?;
        assert_eq!(unsub, ClientMsg::Unsubscribe { id: "sub-1".to_owned() });

        let ping: ClientMsg = serde_json::from_value(serde_json::json!({ "op": "ping" }))?;
        assert_eq!(ping, ClientMsg::Ping);

        let ev = ServerMsg::Event {
            id: "sub-1".to_owned(),
            value: serde_json::json!({ "ok": true }),
            epoch: Some("ep-1".to_owned()),
            offset: Some(43),
        };
        let ev_json = serde_json::to_value(&ev)?;
        assert_eq!(ev_json["op"], "event");
        assert_eq!(ev_json["epoch"], "ep-1");
        assert_eq!(ev_json["offset"], 43);
        let ev_roundtrip: ServerMsg = serde_json::from_value(ev_json)?;
        assert_eq!(ev_roundtrip, ev);

        let err_msg = ServerMsg::Error {
            id: "req-1".to_owned(),
            error: WireRpcError::from(DomainError::Forbidden {
                code: "forbidden_origin",
                reason: "origin_mismatch",
                message: "nope".to_owned(),
            }),
        };
        let err_json = serde_json::to_value(&err_msg)?;
        assert_eq!(err_json["op"], "error");
        assert_eq!(err_json["error"]["_tag"], "EnvironmentAuthorizationError");
        assert_eq!(err_json["error"]["code"], "forbidden_origin");
        assert_eq!(err_json["error"]["message"], "nope");
        assert!(err_json["error"].get("requiredScope").is_none());

        let scope_err = WireRpcError::from(DomainError::ScopeRequired {
            required_scope: "terminal:operate".to_owned(),
            required_permission: "terminal:operate".to_owned(),
        });
        assert_eq!(scope_err.tag, "ServerRpcError");
        assert_eq!(scope_err.code, "insufficient_scope");
        assert_eq!(
            scope_err.required_scope.as_deref(),
            Some("terminal:operate")
        );

        let other_err = WireRpcError::from(DomainError::Internal("boom".to_owned()));
        assert_eq!(other_err.tag, "ServerRpcError");
        assert_eq!(other_err.code, "internal_error");
        assert_eq!(other_err.message, "boom");

        Ok(())
    }

    #[test]
    fn dto_roundtrip_serde_json() -> Result<(), Box<dyn std::error::Error>> {
        let acp = AcpSearchResultDto {
            agents: vec![AcpAgentDto {
                id: "codex".to_owned(),
                name: "Codex".to_owned(),
                version: "1.0.0".to_owned(),
                description: "Coding agent".to_owned(),
                authors: vec!["OpenAI".to_owned()],
                license: Some("MIT".to_owned()),
                website: None,
                repository: None,
                icon: None,
                distribution: "npx".to_owned(),
                integrity: "registry".to_owned(),
            }],
        };
        let json = serde_json::to_value(&acp)?;
        let decoded: AcpSearchResultDto = serde_json::from_value(json)?;
        assert_eq!(decoded, acp);

        let launch = LaunchThreadResultDto {
            thread_id: "thr-1".to_owned(),
            projection: serde_json::json!({ "id": "thr-1" }),
        };
        let launch_json = serde_json::to_value(&launch)?;
        assert_eq!(launch_json["threadId"], "thr-1");
        let launch_decoded: LaunchThreadResultDto = serde_json::from_value(launch_json)?;
        assert_eq!(launch_decoded, launch);

        let prs = PullRequestListResultDto {
            pull_requests: vec![],
            viewers: serde_json::json!({}),
            accounts: vec![],
            warnings: vec![],
        };
        assert!(serde_json::to_value(&prs)?.get("pullRequests").is_some());

        Ok(())
    }

    #[test]
    fn export_falq_ts_bindings() -> Result<(), Box<dyn std::error::Error>> {
        let cfg = Config::default();
        let decls: Vec<String> = vec![
            ClientMsg::decl(&cfg),
            ServerMsg::decl(&cfg),
            WireRpcError::decl(&cfg),
            AcpAgentDto::decl(&cfg),
            AcpSearchResultDto::decl(&cfg),
            AuthAccessSnapshotDto::decl(&cfg),
            AuthAccessStreamEventDto::decl(&cfg),
            ServerProviderModelDto::decl(&cfg),
            ServerProviderDto::decl(&cfg),
            ServerConfigSnapshotDto::decl(&cfg),
            ServerConfigStreamEventDto::decl(&cfg),
            ServerLifecycleEventDto::decl(&cfg),
            ThreadModelSelectionDto::decl(&cfg),
            ThreadShellDto::decl(&cfg),
            ThreadProjectionDto::decl(&cfg),
            LaunchThreadResultDto::decl(&cfg),
            PullRequestListResultDto::decl(&cfg),
            IssueListResultDto::decl(&cfg),
            UsageSnapshotDto::decl(&cfg),
            TerminalOpenResultDto::decl(&cfg),
            TerminalMetadataDto::decl(&cfg),
            VcsStatusDto::decl(&cfg),
            VcsBranchDto::decl(&cfg),
            ProjectsListEntriesResultDto::decl(&cfg),
            ProjectFileReadResultDto::decl(&cfg),
        ];

        let mut out = String::from(
            "/* AUTO-GENERATED by cargo test -p falq-wire (ts-rs). Do not edit manually. */\n\n",
        );
        out.push_str(
            "export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };\n\n",
        );

        for decl in decls {
            if let Some(rest) = decl.strip_prefix("export ") {
                out.push_str("export ");
                out.push_str(rest);
            } else {
                out.push_str("export ");
                out.push_str(&decl);
            }
            out.push_str("\n\n");
        }

        let target = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/packages/client-runtime/src/rpc/falq.gen.ts");
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, out)?;
        assert!(target.exists());
        Ok(())
    }
}
