//! Typed server, environment, auth, and live provider wire contracts matching `@falq/contracts`.

use serde::Serialize;
use utoipa::ToSchema;

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthDescriptorWire {
    pub policy: &'static str,
    pub bootstrap_methods: Vec<&'static str>,
    pub session_methods: Vec<&'static str>,
    pub session_cookie_name: &'static str,
    pub server_update_scope: &'static str,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionStateWire {
    pub authenticated: bool,
    pub session_method: &'static str,
    pub session_id: &'static str,
    pub scopes: Vec<String>,
    pub permissions: Vec<String>,
    pub auth: AuthDescriptorWire,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AuthWebSocketTicketWire {
    pub ticket: String,
    pub expires_at: String,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerProviderAuthWire {
    pub status: &'static str,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerProviderModelWire {
    pub slug: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub short_name: Option<String>,
    pub is_custom: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
    pub capabilities: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServerProviderWire {
    pub instance_id: String,
    pub driver: String,
    pub display_name: String,
    pub enabled: bool,
    pub installed: bool,
    pub version: Option<String>,
    pub status: &'static str,
    pub auth: ServerProviderAuthWire,
    pub checked_at: String,
    pub models: Vec<ServerProviderModelWire>,
    pub slash_commands: Vec<serde_json::Value>,
    pub skills: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponseWire {
    pub ok: bool,
    pub status: &'static str,
    pub engine: &'static str,
    pub service: &'static str,
    pub version: &'static str,
    pub epoch: String,
    pub environment_id: &'static str,
    pub hostname: String,
    pub os: &'static str,
}
