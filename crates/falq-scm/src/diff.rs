//! `imara-diff` unified hunk diff generator and structured file/hunk/line diff DTOs.

use std::fmt::Write as _;

use imara_diff::intern::InternedInput;
use imara_diff::{Algorithm, UnifiedDiffBuilder};

use crate::types::{DiffHunk, DiffLine, DiffLineKind, FileDiff, PrChangeBreakdown};

/// Generates a structured [`FileDiff`] (hunks, line numbers, add/del counts, unified text)
/// using `imara-diff`'s Histogram algorithm.
#[must_use]
pub fn compute_file_diff(path: &str, before: &str, after: &str) -> FileDiff {
    let unified = unified_diff_text(before, after);

    let hunks = parse_unified_hunks(&unified);
    let mut additions = 0u32;
    let mut deletions = 0u32;
    for hunk in &hunks {
        for line in &hunk.lines {
            match line.kind {
                DiffLineKind::Add => additions += 1,
                DiffLineKind::Delete => deletions += 1,
                DiffLineKind::Context => {}
            }
        }
    }

    FileDiff {
        path: path.to_owned(),
        additions,
        deletions,
        hunks,
        unified,
    }
}

/// Renders a standard unified diff string using `imara_diff::UnifiedDiffBuilder`.
#[must_use]
pub fn unified_diff_text(before: &str, after: &str) -> String {
    let input = InternedInput::new(before, after);
    imara_diff::diff(
        Algorithm::Histogram,
        &input,
        UnifiedDiffBuilder::new(&input),
    )
}

/// Parses unified diff text into structured [`DiffHunk`]s.
#[must_use]
pub fn parse_unified_hunks(unified: &str) -> Vec<DiffHunk> {
    let mut hunks = Vec::new();
    let mut current: Option<DiffHunk> = None;
    let mut old_line = 0u32;
    let mut new_line = 0u32;

    for raw_line in unified.lines() {
        if raw_line.starts_with("@@ ") {
            if let Some(h) = current.take() {
                hunks.push(h);
            }
            let (os, oc, ns, nc) = parse_hunk_header(raw_line).unwrap_or((1, 0, 1, 0));
            old_line = os;
            new_line = ns;
            current = Some(DiffHunk {
                old_start: os,
                old_lines: oc,
                new_start: ns,
                new_lines: nc,
                header: raw_line.to_owned(),
                lines: Vec::new(),
            });
            continue;
        }
        let Some(ref mut hunk) = current else {
            continue;
        };
        if let Some(content) = raw_line.strip_prefix('+') {
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Add,
                old_line: None,
                new_line: Some(new_line),
                content: content.to_owned(),
            });
            new_line += 1;
        } else if let Some(content) = raw_line.strip_prefix('-') {
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Delete,
                old_line: Some(old_line),
                new_line: None,
                content: content.to_owned(),
            });
            old_line += 1;
        } else if let Some(content) = raw_line.strip_prefix(' ') {
            hunk.lines.push(DiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(old_line),
                new_line: Some(new_line),
                content: content.to_owned(),
            });
            old_line += 1;
            new_line += 1;
        }
    }
    if let Some(h) = current {
        hunks.push(h);
    }
    hunks
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32)> {
    // Format: @@ -old_start,old_lines +new_start,new_lines @@
    let body = line.strip_prefix("@@ ")?;
    let end = body.find(" @@")?;
    let mut parts = body[..end].split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let (os, oc) = parse_range(old_part)?;
    let (ns, nc) = parse_range(new_part)?;
    Some((os, oc, ns, nc))
}

fn parse_range(part: &str) -> Option<(u32, u32)> {
    if let Some((s, c)) = part.split_once(',') {
        Some((s.parse().ok()?, c.parse().ok()?))
    } else {
        Some((part.parse().ok()?, 1))
    }
}

/// Formats a patch header + unified hunks for display or PR preview.
#[must_use]
pub fn format_git_like_patch(diff: &FileDiff) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "--- a/{}", diff.path);
    let _ = writeln!(out, "+++ b/{}", diff.path);
    out.push_str(&diff.unified);
    out
}

/// Classifies a set of [`FileDiff`]s into a [`PrChangeBreakdown`].
#[must_use]
pub fn compute_change_breakdown(diffs: &[FileDiff]) -> PrChangeBreakdown {
    let mut b = PrChangeBreakdown {
        total_files: diffs.len(),
        ..Default::default()
    };
    for d in diffs {
        b.additions = b.additions.saturating_add(d.additions);
        b.deletions = b.deletions.saturating_add(d.deletions);
        let lower = d.path.to_ascii_lowercase();
        if lower.contains("test") || lower.contains("spec") {
            b.test_files += 1;
        } else if lower.ends_with(".md") || lower.starts_with("docs/") {
            b.docs_files += 1;
        } else if lower.ends_with(".toml")
            || lower.ends_with(".yaml")
            || lower.ends_with(".yml")
            || lower.ends_with(".json")
            || lower.ends_with(".lock")
        {
            b.config_files += 1;
        } else {
            b.source_files += 1;
        }
    }
    b
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn imara_diff_generates_structured_hunks_and_breakdown() {
        let before = "fn main() {\n    println!(\"old\");\n}\n";
        let after = "fn main() {\n    println!(\"new\");\n    println!(\"extra\");\n}\n";
        let fd = compute_file_diff("src/main.rs", before, after);
        assert_eq!(fd.additions, 2);
        assert_eq!(fd.deletions, 1);
        assert_eq!(fd.hunks.len(), 1);
        assert!(fd.unified.contains("+    println!(\"new\");"));
        assert!(format_git_like_patch(&fd).contains("+++ b/src/main.rs"));

        let b = compute_change_breakdown(&[fd]);
        assert_eq!(b.total_files, 1);
        assert_eq!(b.source_files, 1);
        assert_eq!(b.additions, 2);
        assert_eq!(b.deletions, 1);
    }
}
