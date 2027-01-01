//! Layer 0: Pure zero-I/O domain contracts, branded IDs, sealed errors,
//! exhaustive 285-variant `RpcMethod`, 18 `AuthScope`s, and cross-domain ports.

pub mod auth;
pub mod error;
pub mod ids;
pub mod ports;
pub mod rpc;
pub mod stream;

pub use auth::{AuthScope, InteractionMode, RuntimeMode};
pub use error::{DomainError, WireErrorBody};
pub use ids::*;
pub use rpc::RpcMethod;
pub use stream::StreamTopic;

#[cfg(test)]
mod tests {
    use strum::EnumCount;

    use super::*;

    #[test]
    fn exact_contract_counts() {
        assert_eq!(RpcMethod::COUNT, 285);
        assert_eq!(AuthScope::COUNT, 18);
        assert!(RpcMethod::ServerGetWrappedHistory.as_ref() == "server.getWrappedHistory");
        assert!(RpcMethod::GuestShareList.as_ref() == "guestShare.list");
        assert!(RpcMethod::SubscribeServerConfig.is_stream());
        assert!(!RpcMethod::ServerGetConfig.is_stream());
        assert!(RpcMethod::CloudGetRelayClientStatus.is_hard_skip());
        assert!(!RpcMethod::ServerUpdateServer.is_hard_skip());
    }

    #[test]
    fn security_ceilings_never_loosen() {
        assert_eq!(
            RuntimeMode::FullAccess.clamp(RuntimeMode::ApprovalRequired),
            RuntimeMode::ApprovalRequired
        );
        assert_eq!(
            RuntimeMode::Auto.clamp(RuntimeMode::FullAccess),
            RuntimeMode::Auto
        );
        assert_eq!(
            InteractionMode::Default.clamp(InteractionMode::Plan),
            InteractionMode::Plan
        );
        assert!(!AuthScope::ReviewWriteLegacy.is_grantable());
        assert!(!AuthScope::RelayConfigureAdmin.is_standard_grant());
        assert!(AuthScope::RelayConfigureAdmin.is_grantable());
    }

    #[test]
    fn wire_error_never_emits_http_404_and_exports_ts_schema() {
        use ts_rs::TS;
        use utoipa::PartialSchema;

        let err = DomainError::NotFound {
            resource: "thread",
            id: "thr_1".into(),
            code: "thread_not_found",
        };
        assert_eq!(err.http_status(), 404);
        let body = err.to_wire_body(Some("trace_1".into()));
        assert_ne!(body.code, "http_404");
        assert_eq!(body.code, "thread_not_found");
        assert_eq!(body.reason.as_deref(), Some("thread_not_found"));

        // Verify ts-rs & utoipa derivations generate real TypeScript & OpenAPI schemas.
        let cfg = ts_rs::Config::default();
        let ts_decl = WireErrorBody::decl(&cfg);
        assert!(ts_decl.contains("requiredScope"));
        assert!(AuthScope::decl(&cfg).contains("orchestration:read"));
        let _schema = ThreadId::schema();
    }
}
