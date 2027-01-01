//! Hardened `git` policy: protocol allowlists, safe config flags, and option-injection rejection.

use crate::GuardError;

/// Hardened `-c` overrides passed before every `git` subcommand to prevent hook/fsmonitor/protocol RCE.
pub const HARDENED_GIT_FLAGS: &[&str] = &[
    "-c",
    "protocol.file.allow=never",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "credential.helper=",
];

/// Hardened environment pairs to prevent interactive prompts or repo-local hook execution.
pub const HARDENED_GIT_ENV: &[(&str, &str)] = &[
    ("GIT_TERMINAL_PROMPT", "0"),
    ("GIT_ASKPASS", ""),
    ("GCM_INTERACTIVE", "never"),
];

/// Rejects flag-injection arguments (e.g. `--upload-pack=...`) where a ref, branch, or URL is expected.
pub fn validate_git_arg_not_flag(arg: &str, label: &str) -> Result<(), GuardError> {
    if arg.is_empty() {
        return Err(GuardError::GitPolicy {
            reason: format!("{label} cannot be empty"),
        });
    }
    if arg.starts_with('-') {
        return Err(GuardError::GitPolicy {
            reason: format!("{label} cannot start with '-' (got '{arg}')"),
        });
    }
    if arg.contains('\0') || arg.contains('\n') || arg.contains('\r') {
        return Err(GuardError::GitPolicy {
            reason: format!("{label} contains control characters"),
        });
    }
    Ok(())
}

/// Validates a remote git repository URL (HTTPS or `ssh://` / `git@host:org/repo.git` only; never `ext::` or `file://`).
pub fn validate_git_remote_url(raw: &str) -> Result<(), GuardError> {
    validate_git_arg_not_flag(raw, "remote url")?;
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("ext::")
        || lower.starts_with("file://")
        || lower.starts_with("fd::")
        || lower.starts_with("ftp://")
    {
        return Err(GuardError::GitPolicy {
            reason: format!("disallowed git protocol in '{raw}'"),
        });
    }
    if lower.starts_with("https://") || lower.starts_with("ssh://") {
        return Ok(());
    }
    // SCP-like SSH syntax: git@github.com:org/repo.git
    if let Some((user_host, path)) = raw.split_once(':')
        && user_host.contains('@')
        && !user_host.contains('/')
        && !path.is_empty()
        && !path.starts_with('-')
    {
        return Ok(());
    }
    Err(GuardError::GitPolicy {
        reason: format!("unsupported git remote url '{raw}'"),
    })
}

/// Validates a git ref/branch name against traversal and option injection.
pub fn validate_git_ref(ref_name: &str) -> Result<(), GuardError> {
    validate_git_arg_not_flag(ref_name, "git ref")?;
    if ref_name.contains("..")
        || ref_name.contains("@{")
        || ref_name.contains('\\')
        || ref_name.ends_with(".lock")
        || ref_name.starts_with('/')
        || ref_name.ends_with('/')
        || ref_name.contains("//")
    {
        return Err(GuardError::GitPolicy {
            reason: format!("invalid git ref '{ref_name}'"),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_git_option_injection_and_ext_protocols() {
        assert!(validate_git_remote_url("--upload-pack=sh").is_err());
        assert!(validate_git_remote_url("ext::sh -c id").is_err());
        assert!(validate_git_remote_url("file:///etc/passwd").is_err());
        assert!(validate_git_remote_url("https://github.com/org/repo.git").is_ok());
        assert!(validate_git_remote_url("git@github.com:org/repo.git").is_ok());
        assert!(validate_git_ref("-evil").is_err());
        assert!(validate_git_ref("main..HEAD").is_err());
        assert!(validate_git_ref("feat/nirvana-v2").is_ok());
    }
}
