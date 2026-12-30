//! Layer 0: Pure zero-I/O domain contracts, branded IDs, sealed errors,
//! exhaustive 285-variant `RpcMethod`, 18 `AuthScope`s, and cross-domain ports.

pub mod auth;
pub mod error;
pub mod ids;
pub mod ports;
pub mod rpc;

pub use auth::{AuthScope, InteractionMode, RuntimeMode};
pub use error::{DomainError, WireErrorBody};
pub use ids::*;
pub use rpc::RpcMethod;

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
}
