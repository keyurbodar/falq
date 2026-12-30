//! Multi-key chord keybindings (max 256 rules), `whenAst` parser & evaluator (depth <= 64),
//! conflict detection, SQLite persistence, and live broadcast on `keybindingsUpdated`.

use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};

use falq_realtime::Hub;
use falq_store::Store;
use falq_types::DomainError;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::auth::now_ms;
use crate::settings::SERVER_CONFIG_CHANNEL;

/// Hard maximum number of keybinding rules matching T3 `MAX_KEYBINDINGS_COUNT`.
pub const MAX_KEYBINDINGS_COUNT: usize = 256;
/// Maximum allowed recursion depth for `whenAst` expressions.
pub const MAX_WHEN_AST_DEPTH: usize = 64;

/// A single normalized keystroke inside a chord (e.g. `meta+k`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct KeyChordStep {
    pub key: String,
    pub meta: bool,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
}

impl KeyChordStep {
    /// Serializes the normalized chord step back to canonical string form.
    #[must_use]
    pub fn to_canonical(&self) -> String {
        let mut parts = Vec::with_capacity(5);
        if self.ctrl {
            parts.push("ctrl");
        }
        if self.alt {
            parts.push("alt");
        }
        if self.shift {
            parts.push("shift");
        }
        if self.meta {
            parts.push("meta");
        }
        parts.push(self.key.as_str());
        parts.join("+")
    }
}

/// Parses a single or multi-key chord shortcut (e.g. `"cmd+k cmd+s"` -> `[meta+k, meta+s]`).
pub fn parse_shortcut_chord(input: &str) -> Result<Vec<KeyChordStep>, DomainError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "empty_shortcut",
            message: "Keybinding shortcut cannot be empty.".to_owned(),
            detail: None,
        });
    }
    let mut steps = Vec::new();
    for raw_step in trimmed.split_whitespace() {
        let mut meta = false;
        let mut ctrl = false;
        let mut alt = false;
        let mut shift = false;
        let mut key_opt: Option<String> = None;

        for token in raw_step.split('+') {
            let norm = token.trim().to_ascii_lowercase();
            if norm.is_empty() {
                continue;
            }
            match norm.as_str() {
                "cmd" | "meta" | "super" | "mod" => meta = true,
                "ctrl" | "control" => ctrl = true,
                "alt" | "opt" | "option" => alt = true,
                "shift" => shift = true,
                other => {
                    if key_opt.is_some() {
                        return Err(DomainError::InvalidRequest {
                            reason: "invalid_shortcut",
                            message: format!("Multiple non-modifier keys in chord step '{raw_step}'."),
                            detail: None,
                        });
                    }
                    key_opt = Some(other.to_owned());
                }
            }
        }
        let key = key_opt.ok_or_else(|| DomainError::InvalidRequest {
            reason: "invalid_shortcut",
            message: format!("Shortcut step '{raw_step}' is missing a key."),
            detail: None,
        })?;
        steps.push(KeyChordStep {
            key,
            meta,
            ctrl,
            alt,
            shift,
        });
    }
    if steps.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "empty_shortcut",
            message: "Keybinding shortcut cannot be empty.".to_owned(),
            detail: None,
        });
    }
    Ok(steps)
}

/// Encodes a parsed chord back into canonical whitespace-separated string form.
#[must_use]
pub fn format_shortcut_chord(steps: &[KeyChordStep]) -> String {
    steps
        .iter()
        .map(KeyChordStep::to_canonical)
        .collect::<Vec<_>>()
        .join(" ")
}

/// Literal values supported inside `whenAst` comparisons.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(untagged)]
pub enum WhenValue {
    Bool(bool),
    Number(f64),
    String(String),
}

impl WhenValue {
    #[must_use]
    pub fn is_truthy(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Number(n) => *n != 0.0 && !n.is_nan(),
            Self::String(s) => !s.is_empty(),
        }
    }
}

/// Abstract syntax tree for keybinding `when` expressions (max depth 64).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WhenAst {
    Identifier {
        name: String,
    },
    Literal {
        value: WhenValue,
    },
    Not {
        operand: Box<WhenAst>,
    },
    And {
        left: Box<WhenAst>,
        right: Box<WhenAst>,
    },
    Or {
        left: Box<WhenAst>,
        right: Box<WhenAst>,
    },
    Eq {
        left: Box<WhenAst>,
        right: Box<WhenAst>,
    },
    Neq {
        left: Box<WhenAst>,
        right: Box<WhenAst>,
    },
}

impl WhenAst {
    /// Evaluates this AST against a context map of named values.
    #[must_use]
    pub fn eval(&self, ctx: &BTreeMap<String, WhenValue>) -> bool {
        match self {
            Self::Identifier { name } => ctx.get(name).is_some_and(WhenValue::is_truthy),
            Self::Literal { value } => value.is_truthy(),
            Self::Not { operand } => !operand.eval(ctx),
            Self::And { left, right } => left.eval(ctx) && right.eval(ctx),
            Self::Or { left, right } => left.eval(ctx) || right.eval(ctx),
            Self::Eq { left, right } => eval_value(left, ctx) == eval_value(right, ctx),
            Self::Neq { left, right } => eval_value(left, ctx) != eval_value(right, ctx),
        }
    }

    /// Returns a canonical string representation for conflict & identity comparison.
    #[must_use]
    pub fn encode(&self) -> String {
        match self {
            Self::Identifier { name } => name.clone(),
            Self::Literal { value } => match value {
                WhenValue::Bool(b) => b.to_string(),
                WhenValue::Number(n) => n.to_string(),
                WhenValue::String(s) => format!("'{s}'"),
            },
            Self::Not { operand } => format!("!({})", operand.encode()),
            Self::And { left, right } => format!("({} && {})", left.encode(), right.encode()),
            Self::Or { left, right } => format!("({} || {})", left.encode(), right.encode()),
            Self::Eq { left, right } => format!("({} == {})", left.encode(), right.encode()),
            Self::Neq { left, right } => format!("({} != {})", left.encode(), right.encode()),
        }
    }
}

fn eval_value(node: &WhenAst, ctx: &BTreeMap<String, WhenValue>) -> Option<WhenValue> {
    match node {
        WhenAst::Identifier { name } => ctx.get(name).cloned(),
        WhenAst::Literal { value } => Some(value.clone()),
        WhenAst::Not { .. }
        | WhenAst::And { .. }
        | WhenAst::Or { .. }
        | WhenAst::Eq { .. }
        | WhenAst::Neq { .. } => Some(WhenValue::Bool(node.eval(ctx))),
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Ident(String),
    Str(String),
    Num(f64),
    Bool(bool),
    And,
    Or,
    Not,
    Eq,
    Neq,
    LParen,
    RParen,
}

fn tokenize_when(input: &str) -> Result<Vec<Token>, DomainError> {
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    let mut tokens = Vec::new();
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        match ch {
            '(' => {
                tokens.push(Token::LParen);
                i += 1;
            }
            ')' => {
                tokens.push(Token::RParen);
                i += 1;
            }
            '&' if i + 1 < chars.len() && chars[i + 1] == '&' => {
                tokens.push(Token::And);
                i += 2;
            }
            '|' if i + 1 < chars.len() && chars[i + 1] == '|' => {
                tokens.push(Token::Or);
                i += 2;
            }
            '=' if i + 1 < chars.len() && chars[i + 1] == '=' => {
                tokens.push(Token::Eq);
                i += 2;
            }
            '!' if i + 1 < chars.len() && chars[i + 1] == '=' => {
                tokens.push(Token::Neq);
                i += 2;
            }
            '!' => {
                tokens.push(Token::Not);
                i += 1;
            }
            '\'' | '"' => {
                let quote = ch;
                i += 1;
                let mut s = String::new();
                while i < chars.len() && chars[i] != quote {
                    if chars[i] == '\\' && i + 1 < chars.len() {
                        i += 1;
                    }
                    s.push(chars[i]);
                    i += 1;
                }
                if i >= chars.len() {
                    return Err(DomainError::InvalidRequest {
                        reason: "when_unterminated_string",
                        message: "Unterminated string literal in when expression.".to_owned(),
                        detail: None,
                    });
                }
                i += 1;
                tokens.push(Token::Str(s));
            }
            c if c.is_ascii_digit() => {
                let start = i;
                while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                    i += 1;
                }
                let raw: String = chars[start..i].iter().collect();
                let num = raw.parse::<f64>().map_err(|_| DomainError::InvalidRequest {
                    reason: "when_bad_number",
                    message: format!("Invalid number literal '{raw}' in when expression."),
                    detail: None,
                })?;
                tokens.push(Token::Num(num));
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                while i < chars.len()
                    && (chars[i].is_ascii_alphanumeric()
                        || chars[i] == '_'
                        || chars[i] == '.'
                        || chars[i] == '-')
                {
                    i += 1;
                }
                let word: String = chars[start..i].iter().collect();
                match word.as_str() {
                    "true" => tokens.push(Token::Bool(true)),
                    "false" => tokens.push(Token::Bool(false)),
                    _ => tokens.push(Token::Ident(word)),
                }
            }
            other => {
                return Err(DomainError::InvalidRequest {
                    reason: "when_unexpected_char",
                    message: format!("Unexpected character '{other}' in when expression."),
                    detail: None,
                });
            }
        }
    }
    Ok(tokens)
}

struct WhenParser {
    tokens: Vec<Token>,
    pos: usize,
}

impl WhenParser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn bump(&mut self) -> Option<Token> {
        let t = self.tokens.get(self.pos).cloned();
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    fn parse_or(&mut self, depth: usize) -> Result<WhenAst, DomainError> {
        if depth > MAX_WHEN_AST_DEPTH {
            return Err(DomainError::InvalidRequest {
                reason: "when_max_depth_exceeded",
                message: format!("when expression exceeds max depth of {MAX_WHEN_AST_DEPTH}."),
                detail: None,
            });
        }
        let mut left = self.parse_and(depth + 1)?;
        while matches!(self.peek(), Some(Token::Or)) {
            self.bump();
            let right = self.parse_and(depth + 1)?;
            left = WhenAst::Or {
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_and(&mut self, depth: usize) -> Result<WhenAst, DomainError> {
        if depth > MAX_WHEN_AST_DEPTH {
            return Err(DomainError::InvalidRequest {
                reason: "when_max_depth_exceeded",
                message: format!("when expression exceeds max depth of {MAX_WHEN_AST_DEPTH}."),
                detail: None,
            });
        }
        let mut left = self.parse_eq(depth + 1)?;
        while matches!(self.peek(), Some(Token::And)) {
            self.bump();
            let right = self.parse_eq(depth + 1)?;
            left = WhenAst::And {
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_eq(&mut self, depth: usize) -> Result<WhenAst, DomainError> {
        if depth > MAX_WHEN_AST_DEPTH {
            return Err(DomainError::InvalidRequest {
                reason: "when_max_depth_exceeded",
                message: format!("when expression exceeds max depth of {MAX_WHEN_AST_DEPTH}."),
                detail: None,
            });
        }
        let mut left = self.parse_unary(depth + 1)?;
        while let Some(op) = self.peek().cloned() {
            match op {
                Token::Eq => {
                    self.bump();
                    let right = self.parse_unary(depth + 1)?;
                    left = WhenAst::Eq {
                        left: Box::new(left),
                        right: Box::new(right),
                    };
                }
                Token::Neq => {
                    self.bump();
                    let right = self.parse_unary(depth + 1)?;
                    left = WhenAst::Neq {
                        left: Box::new(left),
                        right: Box::new(right),
                    };
                }
                Token::Ident(_)
                | Token::Str(_)
                | Token::Num(_)
                | Token::Bool(_)
                | Token::And
                | Token::Or
                | Token::Not
                | Token::LParen
                | Token::RParen => break,
            }
        }
        Ok(left)
    }

    fn parse_unary(&mut self, depth: usize) -> Result<WhenAst, DomainError> {
        if depth > MAX_WHEN_AST_DEPTH {
            return Err(DomainError::InvalidRequest {
                reason: "when_max_depth_exceeded",
                message: format!("when expression exceeds max depth of {MAX_WHEN_AST_DEPTH}."),
                detail: None,
            });
        }
        if matches!(self.peek(), Some(Token::Not)) {
            self.bump();
            let operand = self.parse_unary(depth + 1)?;
            return Ok(WhenAst::Not {
                operand: Box::new(operand),
            });
        }
        self.parse_primary(depth + 1)
    }

    fn parse_primary(&mut self, depth: usize) -> Result<WhenAst, DomainError> {
        if depth > MAX_WHEN_AST_DEPTH {
            return Err(DomainError::InvalidRequest {
                reason: "when_max_depth_exceeded",
                message: format!("when expression exceeds max depth of {MAX_WHEN_AST_DEPTH}."),
                detail: None,
            });
        }
        match self.bump() {
            Some(Token::Ident(name)) => Ok(WhenAst::Identifier { name }),
            Some(Token::Str(s)) => Ok(WhenAst::Literal {
                value: WhenValue::String(s),
            }),
            Some(Token::Num(n)) => Ok(WhenAst::Literal {
                value: WhenValue::Number(n),
            }),
            Some(Token::Bool(b)) => Ok(WhenAst::Literal {
                value: WhenValue::Bool(b),
            }),
            Some(Token::LParen) => {
                let expr = self.parse_or(depth + 1)?;
                if !matches!(self.bump(), Some(Token::RParen)) {
                    return Err(DomainError::InvalidRequest {
                        reason: "when_missing_rparen",
                        message: "Missing closing parenthesis in when expression.".to_owned(),
                        detail: None,
                    });
                }
                Ok(expr)
            }
            Some(other) => Err(DomainError::InvalidRequest {
                reason: "when_unexpected_token",
                message: format!("Unexpected token {other:?} in when expression."),
                detail: None,
            }),
            None => Err(DomainError::InvalidRequest {
                reason: "when_unexpected_eof",
                message: "Unexpected end of when expression.".to_owned(),
                detail: None,
            }),
        }
    }
}

/// Parses a `when` expression string into a validated [`WhenAst`] (enforcing depth <= 64).
pub fn parse_when_ast(input: &str) -> Result<WhenAst, DomainError> {
    let tokens = tokenize_when(input)?;
    if tokens.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "when_empty",
            message: "when expression cannot be empty.".to_owned(),
            detail: None,
        });
    }
    let mut parser = WhenParser { tokens, pos: 0 };
    let ast = parser.parse_or(0)?;
    if parser.pos < parser.tokens.len() {
        return Err(DomainError::InvalidRequest {
            reason: "when_trailing_tokens",
            message: "Unexpected trailing tokens in when expression.".to_owned(),
            detail: None,
        });
    }
    Ok(ast)
}

/// Raw keybinding rule submitted by clients (`server.upsertKeybinding`, `server.removeKeybinding`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct KeybindingRule {
    pub key: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
}

/// Compiled keybinding rule with normalized chord steps and parsed `whenAst`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedKeybindingRule {
    pub id: String,
    pub key: String,
    pub command: String,
    pub shortcut: Vec<KeyChordStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_ast: Option<WhenAst>,
}

/// Conflict report between two keybinding rules bound to the same shortcut chord.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct KeybindingConflict {
    pub key: String,
    pub commands: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
}

/// Compiles and validates a [`KeybindingRule`] into a [`ResolvedKeybindingRule`].
pub fn compile_keybinding(rule: &KeybindingRule) -> Result<ResolvedKeybindingRule, DomainError> {
    let command = rule.command.trim();
    if command.is_empty() {
        return Err(DomainError::InvalidRequest {
            reason: "empty_command",
            message: "Keybinding command cannot be empty.".to_owned(),
            detail: None,
        });
    }
    let shortcut = parse_shortcut_chord(&rule.key)?;
    let canonical_key = format_shortcut_chord(&shortcut);
    let (canonical_when, when_ast) = match &rule.when {
        Some(w) if !w.trim().is_empty() => {
            let ast = parse_when_ast(w)?;
            let enc = ast.encode();
            (Some(enc), Some(ast))
        }
        _ => (None, None),
    };
    let id = format!(
        "{}::{}::{}",
        command,
        canonical_key,
        canonical_when.as_deref().unwrap_or("")
    );
    Ok(ResolvedKeybindingRule {
        id,
        key: canonical_key,
        command: command.to_owned(),
        shortcut,
        when: canonical_when,
        when_ast,
    })
}

/// Detects conflicting rules sharing the same normalized chord and identical `when` scope.
#[must_use]
pub fn detect_conflicts(rules: &[ResolvedKeybindingRule]) -> Vec<KeybindingConflict> {
    let mut grouped: BTreeMap<(String, Option<String>), Vec<String>> = BTreeMap::new();
    for r in rules {
        grouped
            .entry((r.key.clone(), r.when.clone()))
            .or_default()
            .push(r.command.clone());
    }
    grouped
        .into_iter()
        .filter(|(_, cmds)| cmds.len() > 1)
        .map(|((key, when), commands)| KeybindingConflict {
            key,
            commands,
            when,
        })
        .collect()
}

/// Payload broadcast on `server:config` (`keybindingsUpdated`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct KeybindingsSnapshot {
    pub rules: Vec<ResolvedKeybindingRule>,
    pub conflicts: Vec<KeybindingConflict>,
    pub updated_at_ms: i64,
}

/// Live keybinding manager persisted in `ops_keybindings`.
pub struct KeybindingsService {
    store: Arc<Store>,
    hub: Arc<Hub>,
    rules: RwLock<Vec<ResolvedKeybindingRule>>,
}

impl std::fmt::Debug for KeybindingsService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeybindingsService").finish()
    }
}

impl KeybindingsService {
    /// Opens the keybindings service and loads persisted rules from SQLite.
    pub async fn open(store: Arc<Store>, hub: Arc<Hub>) -> Result<Arc<Self>, DomainError> {
        let svc = Arc::new(Self {
            store,
            hub,
            rules: RwLock::new(Vec::new()),
        });
        svc.reload_from_store().await?;
        Ok(svc)
    }

    /// Loads persisted rules ordered by `position`.
    pub async fn reload_from_store(&self) -> Result<(), DomainError> {
        let rows: Vec<String> = self
            .store
            .read(|conn| {
                let mut stmt = conn.prepare_cached(
                    "SELECT rule_json FROM ops_keybindings ORDER BY position ASC",
                )?;
                let list = stmt
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(list)
            })
            .await
            .map_err(|e| DomainError::Internal(format!("load ops_keybindings: {e}")))?;

        let mut compiled = Vec::with_capacity(rows.len());
        for raw in rows {
            if let Ok(rule) = serde_json::from_str::<KeybindingRule>(&raw)
                && let Ok(resolved) = compile_keybinding(&rule)
            {
                compiled.push(resolved);
            }
        }
        if let Ok(mut guard) = self.rules.write() {
            *guard = compiled;
        }
        Ok(())
    }

    /// Returns the current [`KeybindingsSnapshot`] including conflict detection.
    #[must_use]
    pub fn snapshot(&self) -> KeybindingsSnapshot {
        let rules = self
            .rules
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let conflicts = detect_conflicts(&rules);
        KeybindingsSnapshot {
            rules,
            conflicts,
            updated_at_ms: now_ms(),
        }
    }

    /// Upserts a keybinding rule (enforcing `MAX_KEYBINDINGS_COUNT = 256`), persists, and broadcasts.
    pub async fn upsert(&self, rule: KeybindingRule) -> Result<KeybindingsSnapshot, DomainError> {
        let resolved = compile_keybinding(&rule)?;
        let (position, updated_rules) = {
            let mut guard = self
                .rules
                .write()
                .map_err(|_| DomainError::Internal("keybindings rwlock poisoned".to_owned()))?;
            if let Some(pos) = guard.iter().position(|r| r.id == resolved.id) {
                guard[pos] = resolved.clone();
                (pos as i64, guard.clone())
            } else {
                if guard.len() >= MAX_KEYBINDINGS_COUNT {
                    return Err(DomainError::InvalidRequest {
                        reason: "keybindings_limit_exceeded",
                        message: format!(
                            "Cannot exceed {MAX_KEYBINDINGS_COUNT} keybinding rules."
                        ),
                        detail: None,
                    });
                }
                let pos = guard.len() as i64;
                guard.push(resolved.clone());
                (pos, guard.clone())
            }
        };

        let id = resolved.id.clone();
        let rule_json = serde_json::to_string(&KeybindingRule {
            key: resolved.key.clone(),
            command: resolved.command.clone(),
            when: resolved.when.clone(),
        })
        .map_err(|e| DomainError::Internal(e.to_string()))?;
        let ts = now_ms();
        self.store
            .write(move |conn| {
                conn.execute(
                    "INSERT INTO ops_keybindings (id, rule_json, position, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(id) DO UPDATE SET
                       rule_json = excluded.rule_json,
                       position = excluded.position,
                       updated_at_ms = excluded.updated_at_ms",
                    rusqlite::params![id, rule_json, position, ts],
                )?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("persist keybinding: {e}")))?;

        let snap = KeybindingsSnapshot {
            conflicts: detect_conflicts(&updated_rules),
            rules: updated_rules,
            updated_at_ms: ts,
        };
        let _ = self
            .hub
            .publish(SERVER_CONFIG_CHANNEL, "keybindingsUpdated", &snap);
        Ok(snap)
    }

    /// Removes a keybinding rule matching normalized identity, persists, and broadcasts.
    pub async fn remove(&self, rule: KeybindingRule) -> Result<KeybindingsSnapshot, DomainError> {
        let resolved = compile_keybinding(&rule)?;
        let updated_rules = {
            let mut guard = self
                .rules
                .write()
                .map_err(|_| DomainError::Internal("keybindings rwlock poisoned".to_owned()))?;
            guard.retain(|r| r.id != resolved.id);
            guard.clone()
        };
        let id = resolved.id.clone();
        self.store
            .write(move |conn| {
                conn.execute("DELETE FROM ops_keybindings WHERE id = ?1", [id])?;
                Ok(())
            })
            .await
            .map_err(|e| DomainError::Internal(format!("delete keybinding: {e}")))?;

        let snap = KeybindingsSnapshot {
            conflicts: detect_conflicts(&updated_rules),
            rules: updated_rules,
            updated_at_ms: now_ms(),
        };
        let _ = self
            .hub
            .publish(SERVER_CONFIG_CHANNEL, "keybindingsUpdated", &snap);
        Ok(snap)
    }
}
