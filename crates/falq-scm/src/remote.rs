//! Multi-forge git remote URL parser supporting GitHub, GitLab, Bitbucket, Gitea, Forgejo,
//! Codeberg, Azure DevOps, and SourceHut, plus change-request close-command detection.

use std::collections::BTreeSet;

use crate::types::{ForgeKind, ParsedRemoteUrl};

/// Parses SSH (`git@host:owner/repo.git`), `ssh://`, `https://`, `http://`, or `git://` remote URLs.
#[must_use]
pub fn parse_remote_url(raw: &str) -> Option<ParsedRemoteUrl> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (host, path_raw) = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
        .or_else(|| trimmed.strip_prefix("git://"))
    {
        let (authority, path) = rest.split_once('/')?;
        let host_with_port = authority
            .rsplit_once('@')
            .map_or(authority, |(_, right)| right);
        let host = host_with_port
            .split(':')
            .next()
            .unwrap_or(host_with_port)
            .to_ascii_lowercase();
        (host, path)
    } else if let Some((left, path)) = trimmed.split_once(':') {
        // SCP-style syntax: git@github.com:owner/repo.git
        if left.contains('/') {
            return None;
        }
        let host = left
            .rsplit_once('@')
            .map_or(left, |(_, right)| right)
            .to_ascii_lowercase();
        (host, path)
    } else {
        return None;
    };

    if host.is_empty() {
        return None;
    }

    let cleaned = path_raw.trim_matches('/');
    let cleaned = cleaned.strip_suffix(".git").unwrap_or(cleaned);
    let cleaned = cleaned.trim_matches('/');
    if cleaned.is_empty() {
        return None;
    }

    let forge = classify_forge(&host);
    let (owner, repo) = match forge {
        ForgeKind::AzureDevOps => parse_azure_path(cleaned)?,
        ForgeKind::GitHub
        | ForgeKind::GitLab
        | ForgeKind::Bitbucket
        | ForgeKind::Gitea
        | ForgeKind::Forgejo
        | ForgeKind::Codeberg
        | ForgeKind::SourceHut
        | ForgeKind::Unknown => {
            let (o, r) = cleaned.rsplit_once('/')?;
            (o.to_owned(), r.to_owned())
        }
    };

    if owner.is_empty() || repo.is_empty() {
        return None;
    }

    let full_name = format!("{owner}/{repo}");
    let web_url = build_web_url(forge, &host, &owner, &repo);

    Some(ParsedRemoteUrl {
        forge,
        host,
        owner,
        repo,
        full_name,
        web_url,
        raw_url: trimmed.to_owned(),
    })
}

fn classify_forge(host: &str) -> ForgeKind {
    if host == "github.com" || host.ends_with(".github.com") || host.contains("github") {
        ForgeKind::GitHub
    } else if host == "gitlab.com" || host.ends_with(".gitlab.com") || host.contains("gitlab") {
        ForgeKind::GitLab
    } else if host == "bitbucket.org"
        || host.ends_with(".bitbucket.org")
        || host.contains("bitbucket")
    {
        ForgeKind::Bitbucket
    } else if host == "codeberg.org" || host.ends_with(".codeberg.org") {
        ForgeKind::Codeberg
    } else if host.contains("forgejo") {
        ForgeKind::Forgejo
    } else if host.contains("gitea") {
        ForgeKind::Gitea
    } else if host == "dev.azure.com"
        || host.ends_with(".visualstudio.com")
        || host == "ssh.dev.azure.com"
    {
        ForgeKind::AzureDevOps
    } else if host == "git.sr.ht" || host.ends_with(".sr.ht") {
        ForgeKind::SourceHut
    } else {
        ForgeKind::Unknown
    }
}

fn parse_azure_path(path: &str) -> Option<(String, String)> {
    // Common formats:
    //   org/project/_git/repo
    //   v3/org/project/repo
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    if let Some(git_pos) = parts.iter().position(|p| *p == "_git")
        && git_pos >= 2
        && git_pos + 1 < parts.len()
    {
        let owner = format!("{}/{}", parts[git_pos - 2], parts[git_pos - 1]);
        let repo = parts[git_pos + 1].to_owned();
        return Some((owner, repo));
    }
    if parts.len() >= 4 && parts[0] == "v3" {
        let owner = format!("{}/{}", parts[1], parts[2]);
        let repo = parts[3].to_owned();
        return Some((owner, repo));
    }
    let (o, r) = path.rsplit_once('/')?;
    Some((o.to_owned(), r.to_owned()))
}

fn build_web_url(forge: ForgeKind, host: &str, owner: &str, repo: &str) -> String {
    match forge {
        ForgeKind::AzureDevOps => {
            let web_host = host.strip_prefix("ssh.").unwrap_or(host);
            format!("https://{web_host}/{owner}/_git/{repo}")
        }
        ForgeKind::GitHub
        | ForgeKind::GitLab
        | ForgeKind::Bitbucket
        | ForgeKind::Gitea
        | ForgeKind::Forgejo
        | ForgeKind::Codeberg
        | ForgeKind::SourceHut
        | ForgeKind::Unknown => format!("https://{host}/{owner}/{repo}"),
    }
}

/// Detects whether a shell command invokes a forge CLI merge/close command (e.g. `gh pr merge`).
#[must_use]
pub fn is_change_request_close_command(command: &str) -> bool {
    let lower = command.to_ascii_lowercase();
    lower.contains("gh pr merge")
        || lower.contains("gh pr close")
        || lower.contains("glab mr merge")
        || lower.contains("glab mr close")
        || lower.contains("az repos pr update") && lower.contains("--status")
        || lower.contains("tea pr merge")
        || lower.contains("tea pr close")
}

/// Extracts explicit PR/MR numbers referenced by a close/merge shell command.
/// Returns `None` if it is a close command without an explicit number (meaning "any").
#[must_use]
pub fn change_requests_closed_by(command: &str) -> Option<BTreeSet<u64>> {
    if !is_change_request_close_command(command) {
        return Some(BTreeSet::new());
    }
    let mut numbers = BTreeSet::new();
    for token in command.split_whitespace() {
        let cleaned = token
            .trim_matches(|c: char| matches!(c, '"' | '\'' | ';' | '&' | '|' | ','))
            .strip_prefix("--id=")
            .unwrap_or(token)
            .strip_prefix('#')
            .unwrap_or(token);
        if !cleaned.is_empty()
            && cleaned.chars().all(|c| c.is_ascii_digit())
            && let Ok(num) = cleaned.parse::<u64>()
        {
            numbers.insert(num);
        }
    }
    if numbers.is_empty() {
        None
    } else {
        Some(numbers)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_supported_forges() {
        let gh = parse_remote_url("git@github.com:acme/falq.git").unwrap();
        assert_eq!(gh.forge, ForgeKind::GitHub);
        assert_eq!(gh.full_name, "acme/falq");
        assert_eq!(gh.web_url, "https://github.com/acme/falq");

        let gl = parse_remote_url("https://gitlab.com/org/sub/service.git").unwrap();
        assert_eq!(gl.forge, ForgeKind::GitLab);
        assert_eq!(gl.owner, "org/sub");
        assert_eq!(gl.repo, "service");

        let bb = parse_remote_url("https://bitbucket.org/team/repo.git").unwrap();
        assert_eq!(bb.forge, ForgeKind::Bitbucket);
        assert_eq!(bb.full_name, "team/repo");

        let cb = parse_remote_url("git@codeberg.org:alice/tool.git").unwrap();
        assert_eq!(cb.forge, ForgeKind::Codeberg);
        assert_eq!(cb.full_name, "alice/tool");

        let fj = parse_remote_url("https://forgejo.example.org/org/app.git").unwrap();
        assert_eq!(fj.forge, ForgeKind::Forgejo);

        let gt = parse_remote_url("https://gitea.internal.io/dev/core.git").unwrap();
        assert_eq!(gt.forge, ForgeKind::Gitea);

        let az = parse_remote_url("git@ssh.dev.azure.com:v3/contoso/proj/web").unwrap();
        assert_eq!(az.forge, ForgeKind::AzureDevOps);
        assert_eq!(az.owner, "contoso/proj");
        assert_eq!(az.repo, "web");
        assert_eq!(az.web_url, "https://dev.azure.com/contoso/proj/_git/web");

        let sr = parse_remote_url("git@git.sr.ht:~user/project").unwrap();
        assert_eq!(sr.forge, ForgeKind::SourceHut);
        assert_eq!(sr.owner, "~user");
        assert_eq!(sr.repo, "project");
    }

    #[test]
    fn detects_close_commands_and_numbers() {
        assert!(is_change_request_close_command("gh pr merge 42 --squash"));
        let nums = change_requests_closed_by("gh pr merge 42 --squash").unwrap();
        assert!(nums.contains(&42));
        assert!(change_requests_closed_by("gh pr merge --squash").is_none());
        assert!(change_requests_closed_by("cargo test").unwrap().is_empty());
    }
}
