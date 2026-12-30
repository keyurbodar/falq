//! Child process environment isolation and `${NAME}` / `${NAME:-fallback}` template expansion.
//!
//! Never leaks parent process secrets into external harness child processes unless explicitly
//! allowlisted by the caller.

use std::collections::{BTreeMap, BTreeSet};

/// Baseline non-secret environment variables safe to pass to external harness CLIs.
pub const DEFAULT_SAFE_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
];

/// Substrings that indicate a variable likely holds a credential or secret.
const SECRET_KEY_MARKERS: &[&str] = &[
    "SECRET",
    "TOKEN",
    "API_KEY",
    "APIKEY",
    "PASSWORD",
    "PASSWD",
    "PRIVATE_KEY",
    "CREDENTIAL",
    "AUTH",
    "COOKIE",
    "FALQ_ACCESS_KEY",
    "FALQ_MASTER_KEY",
];

/// Policy governing which environment variables a child harness process inherits.
#[derive(Clone, Debug, Default)]
pub struct EnvIsolationPolicy {
    /// Additional keys explicitly allowed to pass through from the parent environment.
    pub extra_allowlist: BTreeSet<String>,
    /// Explicit overrides injected after scrubbing (e.g. a vault-resolved API key for that driver only).
    pub explicit_overrides: BTreeMap<String, String>,
    /// Keys forcibly dropped even if they appear in the default safe list.
    pub denylist: BTreeSet<String>,
}

impl EnvIsolationPolicy {
    /// Creates a policy allowing the specified extra keys from the parent environment.
    #[must_use]
    pub fn with_allowed_keys<I, S>(keys: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        Self {
            extra_allowlist: keys.into_iter().map(Into::into).collect(),
            explicit_overrides: BTreeMap::new(),
            denylist: BTreeSet::new(),
        }
    }

    /// Returns `true` if `key` is classified as a secret-bearing environment variable name.
    #[must_use]
    pub fn is_secret_like_key(key: &str) -> bool {
        let upper = key.to_ascii_uppercase();
        SECRET_KEY_MARKERS.iter().any(|marker| upper.contains(marker))
    }

    /// Scrubs `parent_env` into a deterministic `BTreeMap` suitable for `Command::env_clear().envs(...)`.
    #[must_use]
    pub fn scrub(
        &self,
        parent_env: &[(String, String)],
    ) -> BTreeMap<String, String> {
        let safe: BTreeSet<&str> = DEFAULT_SAFE_ENV_KEYS.iter().copied().collect();
        let mut out = BTreeMap::new();
        for (key, value) in parent_env {
            if self.denylist.contains(key) {
                continue;
            }
            let explicitly_allowed = self.extra_allowlist.contains(key);
            if explicitly_allowed || (safe.contains(key.as_str()) && !Self::is_secret_like_key(key))
            {
                out.insert(key.clone(), value.clone());
            }
        }
        for (key, value) in &self.explicit_overrides {
            if !self.denylist.contains(key) {
                out.insert(key.clone(), value.clone());
            }
        }
        out
    }

    /// Scrubs the current process environment (`std::env::vars()`).
    #[must_use]
    pub fn scrub_current(&self) -> BTreeMap<String, String> {
        let vars: Vec<(String, String)> = std::env::vars().collect();
        self.scrub(&vars)
    }
}

/// Expands `${NAME}` and `${NAME:-fallback}` references against `env`.
#[must_use]
pub fn expand_env_template(template: &str, env: &BTreeMap<String, String>) -> String {
    if !template.contains("${") {
        return template.to_owned();
    }
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let expr = &after_open[..end];
        if let Some((name, fallback)) = expr.split_once(":-") {
            match env.get(name) {
                Some(v) if !v.is_empty() => out.push_str(v),
                _ => out.push_str(fallback),
            }
        } else if let Some(v) = env.get(expr) {
            out.push_str(v);
        }
        rest = &after_open[end + 1..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn scrubs_secrets_and_preserves_allowlisted_vars() {
        let parent = vec![
            ("PATH".to_owned(), "/usr/bin".to_owned()),
            ("HOME".to_owned(), "/home/dev".to_owned()),
            ("ANTHROPIC_API_KEY".to_owned(), "sk-ant-secret".to_owned()),
            ("GITHUB_TOKEN".to_owned(), "ghp_secret".to_owned()),
            ("FALQ_MASTER_KEY".to_owned(), "master".to_owned()),
            ("CUSTOM_ALLOW".to_owned(), "yes".to_owned()),
        ];
        let mut policy = EnvIsolationPolicy::with_allowed_keys(["CUSTOM_ALLOW"]);
        policy
            .explicit_overrides
            .insert("ANTHROPIC_API_KEY".to_owned(), "sk-scoped".to_owned());
        let scrubbed = policy.scrub(&parent);
        assert_eq!(scrubbed.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(scrubbed.get("HOME").map(String::as_str), Some("/home/dev"));
        assert_eq!(scrubbed.get("CUSTOM_ALLOW").map(String::as_str), Some("yes"));
        assert_eq!(
            scrubbed.get("ANTHROPIC_API_KEY").map(String::as_str),
            Some("sk-scoped")
        );
        assert!(!scrubbed.contains_key("GITHUB_TOKEN"));
        assert!(!scrubbed.contains_key("FALQ_MASTER_KEY"));
    }

    #[test]
    fn expands_env_templates_with_fallback() {
        let mut env = BTreeMap::new();
        env.insert("API_HOST".to_owned(), "https://example.com".to_owned());
        env.insert("EMPTY".to_owned(), String::new());
        assert_eq!(
            expand_env_template("${API_HOST}/v1/${EMPTY:-default}/${MISSING:-fb}", &env),
            "https://example.com/v1/default/fb"
        );
    }
}
