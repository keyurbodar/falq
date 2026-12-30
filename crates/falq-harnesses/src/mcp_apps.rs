//! MCP Apps sandboxed UI resource registry (`mcpApps.*`).
//!
//! Enforces `ui://` resource URIs, bounded HTML size (`MCP_APP_MAX_HTML_BYTES = 2 MiB`),
//! and strict Content-Security-Policy meta tag injection matching T3 Code `McpAppSnapshot.ts`.

use std::collections::BTreeMap;
use std::sync::RwLock;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::HarnessError;

/// Required URI scheme for sandboxed MCP App UI resources.
pub const MCP_APP_RESOURCE_SCHEME: &str = "ui://";
/// Canonical MIME type for MCP App HTML documents.
pub const MCP_APP_MIME_TYPE: &str = "text/html+mcp";
/// Maximum allowed HTML document size (2 MiB).
pub const MCP_APP_MAX_HTML_BYTES: usize = 2 * 1024 * 1024;

/// Content-Security-Policy hints declared by an MCP App resource.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpAppCsp {
    #[serde(default)]
    pub connect_domains: Vec<String>,
    #[serde(default)]
    pub resource_domains: Vec<String>,
    #[serde(default)]
    pub frame_domains: Vec<String>,
}

/// Registered sandboxed MCP App UI resource.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpAppResource {
    pub uri: String,
    pub server: String,
    pub tool: String,
    pub mime_type: String,
    pub html: String,
    #[serde(default)]
    pub csp: McpAppCsp,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub prefers_border: bool,
}

/// Metadata summary returned by `mcpApps.toolInfo`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpAppToolInfo {
    pub server: String,
    pub tool: String,
    pub resource_uri: String,
    pub mime_type: String,
    pub permissions: Vec<String>,
    pub prefers_border: bool,
}

/// Builds a strict CSP header string for an MCP App document.
#[must_use]
pub fn render_csp_header(csp: &McpAppCsp) -> String {
    let connect = if csp.connect_domains.is_empty() {
        "'none'".to_owned()
    } else {
        csp.connect_domains.join(" ")
    };
    let resource = if csp.resource_domains.is_empty() {
        "'none'".to_owned()
    } else {
        csp.resource_domains.join(" ")
    };
    let frame = if csp.frame_domains.is_empty() {
        "'none'".to_owned()
    } else {
        csp.frame_domains.join(" ")
    };
    format!(
        "default-src 'none'; script-src 'unsafe-inline' {resource}; style-src 'unsafe-inline' {resource}; img-src data: {resource}; connect-src {connect}; frame-src {frame}; base-uri 'none'; form-action 'none';"
    )
}

/// Injects a `<meta http-equiv="Content-Security-Policy" ...>` tag into an MCP App HTML document.
#[must_use]
pub fn inject_mcp_app_csp(html: &str, csp: &McpAppCsp) -> String {
    let policy = render_csp_header(csp);
    let meta = format!(r#"<meta http-equiv="Content-Security-Policy" content="{policy}">"#);
    if let Some(pos) = html.to_ascii_lowercase().find("<head>") {
        let insert_at = pos + "<head>".len();
        let mut out = String::with_capacity(html.len() + meta.len() + 1);
        out.push_str(&html[..insert_at]);
        out.push_str(&meta);
        out.push_str(&html[insert_at..]);
        out
    } else {
        format!("<!doctype html><html><head>{meta}</head><body>{html}</body></html>")
    }
}

/// In-memory sandboxed MCP Apps resource & model-context registry.
#[derive(Debug, Default)]
pub struct McpAppsRegistry {
    resources: RwLock<BTreeMap<String, McpAppResource>>,
    model_context: RwLock<BTreeMap<String, serde_json::Value>>,
}

impl McpAppsRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers an MCP App UI resource after validating scheme, size, and injecting CSP.
    pub fn register(&self, mut resource: McpAppResource) -> Result<McpAppResource, HarnessError> {
        if !resource.uri.starts_with(MCP_APP_RESOURCE_SCHEME) {
            return Err(HarnessError::InvalidRequest {
                reason: "invalid_mcp_app_uri",
                message: format!("MCP app URI must start with {MCP_APP_RESOURCE_SCHEME}"),
            });
        }
        if resource.html.len() > MCP_APP_MAX_HTML_BYTES {
            return Err(HarnessError::InvalidRequest {
                reason: "mcp_app_too_large",
                message: format!("MCP app HTML exceeds {MCP_APP_MAX_HTML_BYTES} bytes"),
            });
        }
        resource.mime_type = MCP_APP_MIME_TYPE.to_owned();
        resource.html = inject_mcp_app_csp(&resource.html, &resource.csp);
        let mut guard = self
            .resources
            .write()
            .map_err(|_| HarnessError::Unavailable {
                driver: "mcpApps".to_owned(),
                message: "mcpApps lock poisoned".to_owned(),
            })?;
        guard.insert(resource.uri.clone(), resource.clone());
        Ok(resource)
    }

    /// `mcpApps.readResource`: returns a registered sandboxed MCP App resource.
    pub fn read_resource(&self, uri: &str) -> Result<McpAppResource, HarnessError> {
        let guard = self
            .resources
            .read()
            .map_err(|_| HarnessError::Unavailable {
                driver: "mcpApps".to_owned(),
                message: "mcpApps lock poisoned".to_owned(),
            })?;
        guard
            .get(uri)
            .cloned()
            .ok_or_else(|| HarnessError::McpResourceNotFound {
                uri: uri.to_owned(),
            })
    }

    /// `mcpApps.toolInfo`: returns UI metadata for a `(server, tool)` pair.
    pub fn tool_info(&self, server: &str, tool: &str) -> Result<McpAppToolInfo, HarnessError> {
        let guard = self
            .resources
            .read()
            .map_err(|_| HarnessError::Unavailable {
                driver: "mcpApps".to_owned(),
                message: "mcpApps lock poisoned".to_owned(),
            })?;
        guard
            .values()
            .find(|r| r.server == server && r.tool == tool)
            .map(|r| McpAppToolInfo {
                server: r.server.clone(),
                tool: r.tool.clone(),
                resource_uri: r.uri.clone(),
                mime_type: r.mime_type.clone(),
                permissions: r.permissions.clone(),
                prefers_border: r.prefers_border,
            })
            .ok_or_else(|| HarnessError::McpResourceNotFound {
                uri: format!("{server}:{tool}"),
            })
    }

    /// `mcpApps.updateModelContext`: stores sandboxed app state context keyed by `uri`.
    pub fn update_model_context(
        &self,
        uri: &str,
        context: serde_json::Value,
    ) -> Result<(), HarnessError> {
        let mut guard = self
            .model_context
            .write()
            .map_err(|_| HarnessError::Unavailable {
                driver: "mcpApps".to_owned(),
                message: "mcpApps lock poisoned".to_owned(),
            })?;
        guard.insert(uri.to_owned(), context);
        Ok(())
    }

    /// Reads the latest model context submitted by an MCP App.
    pub fn get_model_context(&self, uri: &str) -> Option<serde_json::Value> {
        self.model_context
            .read()
            .ok()
            .and_then(|g| g.get(uri).cloned())
    }
}
