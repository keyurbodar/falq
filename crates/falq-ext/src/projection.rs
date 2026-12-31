//! `bb-box` 1-manifest to 4-surfaces projection:
//! (1) HTTP/WS routes, (2) MCP tools, (3) CLI commands, and (4) SDK descriptors.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::manifest::{AccessLevel, PluginManifest, TargetPlane};

/// Projected HTTP/WS endpoint for a plugin operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HttpWsRoute {
    pub method: String,
    pub path: String,
    pub op_name: String,
    pub access: AccessLevel,
    pub target: TargetPlane,
}

/// Projected MCP tool descriptor (`{plugin_id}.{op}`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDescriptor {
    pub name: String,
    pub description: String,
    pub op_name: String,
    pub access: AccessLevel,
    pub target: TargetPlane,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | null")]
    pub input_schema: Option<serde_json::Value>,
}

/// Projected CLI command descriptor (`falq call {plugin_id}.{op}`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CliCommandDescriptor {
    pub command: String,
    pub op_name: String,
    pub description: String,
    pub access: AccessLevel,
    pub target: TargetPlane,
}

/// Projected typed TS/Kotlin SDK descriptor.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SdkDescriptor {
    pub plugin_id: String,
    pub op_name: String,
    pub method_name: String,
    pub access: AccessLevel,
    pub target: TargetPlane,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | null")]
    pub input_schema: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(type = "Record<string, unknown> | null")]
    pub output_schema: Option<serde_json::Value>,
}

/// All 4 projected surfaces generated from a single `PluginManifest`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedSurfaces {
    pub plugin_id: String,
    pub http_ws_routes: Vec<HttpWsRoute>,
    pub mcp_tools: Vec<McpToolDescriptor>,
    pub cli_commands: Vec<CliCommandDescriptor>,
    pub sdk_descriptors: Vec<SdkDescriptor>,
}

/// Projects a `PluginManifest`'s declared operations across HTTP/WS, MCP, CLI, and SDK.
#[must_use]
pub fn project_catalog(manifest: &PluginManifest) -> ProjectedSurfaces {
    let mut http_ws_routes = Vec::with_capacity(manifest.ops.len());
    let mut mcp_tools = Vec::with_capacity(manifest.ops.len());
    let mut cli_commands = Vec::with_capacity(manifest.ops.len());
    let mut sdk_descriptors = Vec::with_capacity(manifest.ops.len());

    for op in &manifest.ops {
        let qualified = format!("{}.{}", manifest.id, op.name);
        let desc = op
            .description
            .clone()
            .unwrap_or_else(|| format!("Invoke {qualified}"));

        http_ws_routes.push(HttpWsRoute {
            method: "POST".to_owned(),
            path: format!("/api/plugins/{}/ops/{}", manifest.id, op.name),
            op_name: op.name.clone(),
            access: op.access,
            target: op.target,
        });

        mcp_tools.push(McpToolDescriptor {
            name: qualified.clone(),
            description: desc.clone(),
            op_name: op.name.clone(),
            access: op.access,
            target: op.target,
            input_schema: op.input_schema.clone(),
        });

        cli_commands.push(CliCommandDescriptor {
            command: format!("falq call {qualified}"),
            op_name: op.name.clone(),
            description: desc,
            access: op.access,
            target: op.target,
        });

        sdk_descriptors.push(SdkDescriptor {
            plugin_id: manifest.id.clone(),
            op_name: op.name.clone(),
            method_name: qualified,
            access: op.access,
            target: op.target,
            input_schema: op.input_schema.clone(),
            output_schema: op.output_schema.clone(),
        });
    }

    ProjectedSurfaces {
        plugin_id: manifest.id.clone(),
        http_ws_routes,
        mcp_tools,
        cli_commands,
        sdk_descriptors,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{PluginDefaultState, PluginOpDecl};

    #[test]
    fn projects_one_manifest_to_four_surfaces() {
        let manifest = PluginManifest {
            id: "notes".into(),
            name: "Notes".into(),
            version: "1.0.0".into(),
            description: None,
            entry: None,
            default_state: PluginDefaultState::On,
            engines: None,
            provides: Vec::new(),
            injects: Vec::new(),
            hooks: Vec::new(),
            ops: vec![PluginOpDecl {
                name: "create".into(),
                description: Some("Create a note".into()),
                access: AccessLevel::Member,
                target: TargetPlane::Host,
                input_schema: None,
                output_schema: None,
            }],
            tables: Vec::new(),
            ui_slots: Vec::new(),
            panels: Vec::new(),
            nested_plugins: Vec::new(),
            access: AccessLevel::Owner,
            target: TargetPlane::ControlPlane,
        };

        let projected = project_catalog(&manifest);
        assert_eq!(projected.http_ws_routes.len(), 1);
        assert_eq!(projected.http_ws_routes[0].path, "/api/plugins/notes/ops/create");
        assert_eq!(projected.mcp_tools[0].name, "notes.create");
        assert_eq!(projected.cli_commands[0].command, "falq call notes.create");
        assert_eq!(projected.sdk_descriptors[0].method_name, "notes.create");
    }
}
