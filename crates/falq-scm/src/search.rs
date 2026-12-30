//! In-process ripgrep workspace content search (`grep-searcher` + `grep-regex` + `ignore`)
//! and fuzzy file finder (`nucleo-matcher`) respecting `.gitignore`.

use std::path::Path;

use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::UTF8;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::WalkBuilder;
use nucleo_matcher::pattern::{AtomKind, CaseMatching, Normalization, Pattern};
use nucleo_matcher::{Config, Matcher, Utf32Str};

use crate::types::{ContentSearchMatch, FuzzyEntryMatch};
use crate::ScmError;

/// Searches file contents inside `root` using `grep-searcher` + `ignore` (respects `.gitignore`).
pub fn search_contents(
    root: &Path,
    query: &str,
    case_sensitive: bool,
    is_regex: bool,
    max_results: usize,
) -> Result<Vec<ContentSearchMatch>, ScmError> {
    if query.is_empty() || max_results == 0 {
        return Ok(Vec::new());
    }
    let pattern = if is_regex {
        query.to_owned()
    } else {
        regex_escape(query)
    };
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(!case_sensitive)
        .build(&pattern)
        .map_err(|e| ScmError::Invalid(format!("invalid search pattern: {e}")))?;

    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .line_number(true)
        .build();

    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let mut matches = Vec::new();

    for entry in WalkBuilder::new(&canonical_root)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .build()
    {
        if matches.len() >= max_results {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let abs_path = entry.path();
        let rel = abs_path
            .strip_prefix(&canonical_root)
            .unwrap_or(abs_path)
            .to_string_lossy()
            .replace('\\', "/");

        let remaining = max_results - matches.len();
        let mut file_hits = Vec::new();
        let _ = searcher.search_path(
            &matcher,
            abs_path,
            UTF8(|line_num, line| {
                file_hits.push(ContentSearchMatch {
                    path: rel.clone(),
                    line_number: line_num,
                    line_text: line.trim_end_matches(['\r', '\n']).to_owned(),
                });
                Ok(file_hits.len() < remaining)
            }),
        );
        matches.extend(file_hits);
    }

    Ok(matches)
}

/// Fuzzy-matches workspace file paths using `nucleo-matcher` while respecting `.gitignore`.
pub fn search_entries(root: &Path, query: &str, max_results: usize) -> Vec<FuzzyEntryMatch> {
    if max_results == 0 {
        return Vec::new();
    }
    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let mut paths = Vec::new();
    for entry in WalkBuilder::new(&canonical_root)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .build()
    {
        let Ok(entry) = entry else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(&canonical_root)
            .unwrap_or_else(|_| entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        paths.push(rel);
    }

    if query.is_empty() {
        paths.sort();
        return paths
            .into_iter()
            .take(max_results)
            .map(|path| FuzzyEntryMatch { path, score: 0 })
            .collect();
    }

    let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
    let pattern = Pattern::new(
        query,
        CaseMatching::Smart,
        Normalization::Smart,
        AtomKind::Fuzzy,
    );
    let mut buf = Vec::new();
    let mut scored: Vec<FuzzyEntryMatch> = paths
        .into_iter()
        .filter_map(|path| {
            let haystack = Utf32Str::new(&path, &mut buf);
            pattern
                .score(haystack, &mut matcher)
                .map(|score| FuzzyEntryMatch { path, score })
        })
        .collect();

    scored.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    scored.truncate(max_results);
    scored
}

/// Lists ignored files inside `root` (`projects.listIgnoredFiles`).
pub fn list_ignored_files(root: &Path, max_results: usize) -> Vec<String> {
    if max_results == 0 {
        return Vec::new();
    }
    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let mut ignored = Vec::new();
    let walker = WalkBuilder::new(&canonical_root)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .build();
    let mut non_ignored = std::collections::HashSet::new();
    for entry in walker {
        if let Ok(entry) = entry
            && entry.file_type().is_some_and(|ft| ft.is_file())
        {
            non_ignored.insert(entry.path().to_path_buf());
        }
    }

    for entry in WalkBuilder::new(&canonical_root)
        .hidden(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .ignore(false)
        .filter_entry(|e| e.file_name() != ".git")
        .build()
    {
        if ignored.len() >= max_results {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        if !non_ignored.contains(entry.path()) {
            let rel = entry
                .path()
                .strip_prefix(&canonical_root)
                .unwrap_or_else(|_| entry.path())
                .to_string_lossy()
                .replace('\\', "/");
            ignored.push(rel);
        }
    }
    ignored.sort();
    ignored
}

fn regex_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(
            ch,
            '\\' | '.' | '+' | '*' | '?' | '(' | ')' | '|' | '[' | ']' | '{' | '}' | '^' | '$'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn ripgrep_and_nucleo_respect_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "target/\n*.ignored\n").unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::create_dir_all(dir.path().join("target")).unwrap();
        std::fs::write(
            dir.path().join("src/engine.rs"),
            "pub fn run_needle_search() {}\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("target/generated.rs"),
            "pub fn run_needle_search() {}\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("scratch.ignored"), "needle\n").unwrap();

        // Initialize git repo so `ignore` crate activates `.gitignore` rules.
        let _ = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(dir.path())
            .status();

        let hits = search_contents(dir.path(), "run_needle_search", true, false, 50).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "src/engine.rs");
        assert_eq!(hits[0].line_number, 1);

        let fuzzy = search_entries(dir.path(), "eng", 10);
        assert!(!fuzzy.is_empty());
        assert_eq!(fuzzy[0].path, "src/engine.rs");

        let ignored = list_ignored_files(dir.path(), 20);
        assert!(ignored.iter().any(|p| p == "scratch.ignored"));
    }
}
