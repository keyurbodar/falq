//! Zip-slip-safe archive path validation (`zipArchive.ts` parity).

use std::path::{Component, Path, PathBuf};

use falq_types::DomainError;

/// Validates an archive entry path against zip-slip (`..`, root prefix, drive letters, NUL bytes).
pub fn validate_archive_entry_path(raw_path: &str) -> Result<PathBuf, DomainError> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err(DomainError::InvalidRequest {
            reason: "invalid_archive_entry",
            message: "archive entry path is empty or contains NUL".to_owned(),
            detail: None,
        });
    }
    let normalized = raw_path.replace('\\', "/");
    let path = Path::new(&normalized);
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(DomainError::Forbidden {
                    code: "archive_path_traversal",
                    reason: "zip_slip_rejected",
                    message: format!("rejected unsafe archive entry path: {raw_path}"),
                });
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "invalid_archive_entry",
            message: format!("archive entry resolved to empty path: {raw_path}"),
            detail: None,
        });
    }
    Ok(clean)
}
