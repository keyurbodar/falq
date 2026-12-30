//! Pure-Rust speech transcript post-processing helpers (zero external ML deps).

const FILLER_WORDS: &[&str] = &["um", "uh", "erm", "hmm", "ah"];

/// Normalizes dictated text by removing standalone filler words and collapsing whitespace.
#[must_use]
pub fn clean_transcript(raw: &str, custom_words: &[String]) -> String {
    let mut tokens = Vec::new();
    for word in raw.split_whitespace() {
        let stripped = word
            .trim_matches(|c: char| !c.is_alphanumeric() && c != '-' && c != '\'')
            .to_ascii_lowercase();
        if FILLER_WORDS.contains(&stripped.as_str()) {
            continue;
        }
        if let Some(canonical) = custom_words
            .iter()
            .find(|cw| cw.eq_ignore_ascii_case(&stripped))
        {
            tokens.push(canonical.clone());
        } else {
            tokens.push(word.to_owned());
        }
    }
    tokens.join(" ")
}

/// Returns `true` if `text` is an attachment placeholder that must be excluded from FTS5 search.
#[must_use]
pub fn is_attachment_placeholder(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    (trimmed.starts_with("[attachment:") && trimmed.ends_with(']'))
        || (trimmed.starts_with("<attachment") && trimmed.ends_with('>'))
        || trimmed.starts_with("[image omitted")
        || trimmed.starts_with("[file omitted")
}
