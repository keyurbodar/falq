//! Zero-cost branded `Arc<str>` entity IDs.
//!
//! Passing a `RunId` where a `ThreadId` is expected is a hard compile error,
//! and cloning across async tasks is an O(1) atomic refcount increment.

use std::fmt;
use std::ops::Deref;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;
use uuid::Uuid;

macro_rules! define_id {
    ($($(#[$meta:meta])* $name:ident => $prefix:literal),* $(,)?) => {
        $(
            $(#[$meta])*
            #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS, ToSchema)]
            #[serde(transparent)]
            #[schema(value_type = String)]
            pub struct $name(#[ts(type = "string")] pub Arc<str>);

            impl $name {
                /// Creates an ID from any string-like value.
                #[must_use]
                pub fn new(value: impl Into<Arc<str>>) -> Self {
                    Self(value.into())
                }

                /// Generates a fresh random UUIDv4-backed ID with canonical prefix.
                #[must_use]
                pub fn generate() -> Self {
                    Self(Arc::from(format!("{}_{}", $prefix, Uuid::new_v4().simple())))
                }

                /// Returns the underlying string slice.
                #[must_use]
                pub fn as_str(&self) -> &str {
                    &self.0
                }
            }

            impl Deref for $name {
                type Target = str;
                fn deref(&self) -> &Self::Target {
                    &self.0
                }
            }

            impl AsRef<str> for $name {
                fn as_ref(&self) -> &str {
                    &self.0
                }
            }

            impl From<&str> for $name {
                fn from(s: &str) -> Self {
                    Self(Arc::from(s))
                }
            }

            impl From<String> for $name {
                fn from(s: String) -> Self {
                    Self(Arc::from(s))
                }
            }

            impl fmt::Display for $name {
                fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str(&self.0)
                }
            }
        )*
    };
}

define_id! {
    ThreadId => "thr",
    ProjectId => "prj",
    RunId => "run",
    TurnId => "trn",
    MessageId => "msg",
    ItemId => "itm",
    ProviderInstanceId => "prv",
    EnvironmentId => "env",
    MachineId => "mch",
    WorkflowRunId => "wfr",
    ScheduledTaskId => "tsk",
    WidgetId => "wdg",
    TerminalId => "trm",
    BlobId => "blb",
    PluginId => "plg",
    ContractId => "ctr",
    ShareId => "shr",
    AwakeableId => "awk",
    CommandId => "cmd",
    RequestId => "req",
}
