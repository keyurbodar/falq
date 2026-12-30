//! Capability-jailed (`cap-std`) and canonicalized filesystem helpers preventing
//! path traversal (`..`) and symlink escapes outside the workspace root.

use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use cap_std::ambient_authority;
use cap_std::fs::{Dir, OpenOptions};

use crate::types::{FsEntry, FsMetadata};
use crate::ScmError;

/// Opens a workspace root directory capability handle (`cap_std::fs::Dir`).
pub fn open_workspace_dir(root: &Path) -> Result<(PathBuf, Dir), ScmError> {
    let canonical = root
        .canonicalize()
        .map_err(|e| ScmError::Invalid(format!("invalid workspace root {}: {e}", root.display())))?;
    let dir = Dir::open_ambient_dir(&canonical, ambient_authority()).map_err(|e| {
        ScmError::Io(format!(
            "failed to open workspace dir {}: {e}",
            canonical.display()
        ))
    })?;
    Ok((canonical, dir))
}

/// Validates and normalizes a workspace-relative path, rejecting absolute paths and `..` escapes.
pub fn validate_relative_path(rel: &str) -> Result<PathBuf, ScmError> {
    let path = Path::new(rel);
    if path.is_absolute() {
        return Err(ScmError::PathEscape(format!(
            "absolute path not allowed: {rel}"
        )));
    }
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => normalized.push(seg),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ScmError::PathEscape(format!(
                    "path traversal rejected: {rel}"
                )));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err(ScmError::Invalid("empty relative path".to_owned()));
    }
    Ok(normalized)
}

/// Reads a UTF-8 file strictly inside `root` via `cap-std` (cannot escape root via `..` or symlinks).
pub fn read_file_safe(root: &Path, rel_path: &str, max_bytes: u64) -> Result<String, ScmError> {
    let rel = validate_relative_path(rel_path)?;
    let (canonical, dir) = open_workspace_dir(root)?;

    // Secondary canonicalization guard if target exists.
    let joined = canonical.join(&rel);
    if joined.exists() {
        let resolved = joined
            .canonicalize()
            .map_err(|e| ScmError::PathEscape(format!("cannot resolve {rel_path}: {e}")))?;
        if !resolved.starts_with(&canonical) {
            return Err(ScmError::PathEscape(format!(
                "symlink escape blocked: {rel_path}"
            )));
        }
    }

    let mut file = dir.open(&rel).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ScmError::NotFound(format!("file not found: {rel_path}"))
        } else {
            ScmError::Io(format!("open {rel_path}: {e}"))
        }
    })?;
    let meta = file
        .metadata()
        .map_err(|e| ScmError::Io(format!("metadata {rel_path}: {e}")))?;
    if meta.len() > max_bytes {
        return Err(ScmError::Invalid(format!(
            "file {rel_path} exceeds max size ({} > {max_bytes})",
            meta.len()
        )));
    }
    let mut buf = String::new();
    file.read_to_string(&mut buf)
        .map_err(|e| ScmError::Io(format!("read {rel_path}: {e}")))?;
    Ok(buf)
}

/// Writes UTF-8 content strictly inside `root` via `cap-std`, creating parent dirs safely.
pub fn write_file_safe(root: &Path, rel_path: &str, content: &str) -> Result<u64, ScmError> {
    let rel = validate_relative_path(rel_path)?;
    let (canonical, dir) = open_workspace_dir(root)?;

    if let Some(parent) = rel.parent()
        && !parent.as_os_str().is_empty()
    {
        dir.create_dir_all(parent)
            .map_err(|e| ScmError::Io(format!("mkdir {}: {e}", parent.display())))?;
    }

    let joined = canonical.join(&rel);
    if let Ok(resolved) = joined.canonicalize()
        && !resolved.starts_with(&canonical)
    {
        return Err(ScmError::PathEscape(format!(
            "symlink write escape blocked: {rel_path}"
        )));
    }

    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    let mut file = dir
        .open_with(&rel, &opts)
        .map_err(|e| ScmError::Io(format!("write open {rel_path}: {e}")))?;
    file.write_all(content.as_bytes())
        .map_err(|e| ScmError::Io(format!("write {rel_path}: {e}")))?;
    file.sync_all()
        .map_err(|e| ScmError::Io(format!("fsync {rel_path}: {e}")))?;
    Ok(content.len() as u64)
}

/// Lists directory entries (`projects.listEntries` / `filesystem.browse`).
pub fn list_entries(dir_path: &Path, include_hidden: bool) -> Result<Vec<FsEntry>, ScmError> {
    let canonical = dir_path
        .canonicalize()
        .map_err(|e| ScmError::NotFound(format!("directory not found {}: {e}", dir_path.display())))?;
    let mut entries = Vec::new();
    let rd = std::fs::read_dir(&canonical)
        .map_err(|e| ScmError::Io(format!("read_dir {}: {e}", canonical.display())))?;
    for item in rd {
        let Ok(item) = item else {
            continue;
        };
        let name = item.file_name().to_string_lossy().into_owned();
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        let path = item.path();
        let meta = std::fs::symlink_metadata(&path).ok();
        let (is_dir, is_file, is_symlink, size_bytes, modified_ms) = match meta {
            Some(m) => (
                m.is_dir(),
                m.is_file(),
                m.file_type().is_symlink(),
                m.len(),
                m.modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64),
            ),
            None => (false, false, false, 0, None),
        };
        entries.push(FsEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            is_dir,
            is_file,
            is_symlink,
            size_bytes,
            modified_ms,
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Ok(entries)
}

/// Reads metadata for a path (`filesystem.getMetadata`).
pub fn get_metadata(path: &Path) -> FsMetadata {
    let path_str = path.to_string_lossy().into_owned();
    match std::fs::symlink_metadata(path) {
        Ok(m) => FsMetadata {
            path: path_str,
            exists: true,
            is_dir: m.is_dir(),
            is_file: m.is_file(),
            is_symlink: m.file_type().is_symlink(),
            size_bytes: m.len(),
            readonly: m.permissions().readonly(),
            modified_ms: m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64),
        },
        Err(_) => FsMetadata {
            path: path_str,
            exists: false,
            is_dir: false,
            is_file: false,
            is_symlink: false,
            size_bytes: 0,
            readonly: false,
            modified_ms: None,
        },
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn cap_std_prevents_path_traversal_and_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret_path = outside.path().join("secret.txt");
        std::fs::write(&secret_path, "top-secret").unwrap();

        let written = write_file_safe(root.path(), "notes/hello.txt", "world").unwrap();
        assert_eq!(written, 5);
        assert_eq!(
            read_file_safe(root.path(), "notes/hello.txt", 1024).unwrap(),
            "world"
        );

        // Traversal attempt blocked.
        let err = read_file_safe(root.path(), "../secret.txt", 1024).unwrap_err();
        assert!(matches!(err, ScmError::PathEscape(_)));

        // Absolute path blocked.
        let err = write_file_safe(root.path(), "/etc/passwd", "nope").unwrap_err();
        assert!(matches!(err, ScmError::PathEscape(_)));

        // Symlink escape blocked on Unix.
        #[cfg(unix)]
        {
            let link = root.path().join("escape_link.txt");
            std::os::unix::fs::symlink(&secret_path, &link).unwrap();
            let err = read_file_safe(root.path(), "escape_link.txt", 1024).unwrap_err();
            assert!(matches!(err, ScmError::PathEscape(_)));
        }
    }
}
