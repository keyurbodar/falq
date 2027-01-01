//! Pure path policy guard: rejects traversal (`..`), NUL bytes, absolute escapes, and Windows reserved device names.

use std::path::{Component, Path, PathBuf};

use crate::GuardError;

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Validates a relative path intended to stay strictly inside a workspace or plugin root.
pub fn validate_relative_path(raw: &str) -> Result<PathBuf, GuardError> {
    if raw.is_empty() {
        return Err(GuardError::PathPolicy {
            reason: "path cannot be empty".to_owned(),
        });
    }
    if raw.contains('\0') {
        return Err(GuardError::PathPolicy {
            reason: "path contains NUL byte".to_owned(),
        });
    }
    let normalized_input = raw.replace('\\', "/");
    let path = Path::new(&normalized_input);
    let mut clean = PathBuf::new();

    for component in path.components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                let stem = s.split('.').next().unwrap_or(&s).to_ascii_uppercase();
                if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
                    return Err(GuardError::PathPolicy {
                        reason: format!("reserved Windows device name '{s}'"),
                    });
                }
                clean.push(part);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GuardError::PathPolicy {
                    reason: format!("path escapes root: '{raw}'"),
                });
            }
        }
    }

    if clean.as_os_str().is_empty() {
        return Err(GuardError::PathPolicy {
            reason: format!("path resolves to empty root: '{raw}'"),
        });
    }
    Ok(clean)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_absolute_nul_and_windows_reserved() {
        assert!(validate_relative_path("../etc/passwd").is_err());
        assert!(validate_relative_path("a/../../b").is_err());
        assert!(validate_relative_path("/etc/passwd").is_err());
        assert!(validate_relative_path("a\0b").is_err());
        assert!(validate_relative_path("src/CON.txt").is_err());
        assert!(validate_relative_path("a\\..\\b").is_err());
        assert_eq!(
            validate_relative_path("./src/lib.rs").ok(),
            Some(PathBuf::from("src/lib.rs"))
        );
    }
}
