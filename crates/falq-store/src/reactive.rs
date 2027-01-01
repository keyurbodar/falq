//! Post-commit reactive SQLite change tracking (`DirtyScope` + `ScopeKey` + `WriteTx`).
//!
//! Architectural invariant:
//! - SQLite's `commit_hook` fires *before* WAL `-shm` visibility is released to reader connections.
//! - Therefore we NEVER emit reactive notifications inside `commit_hook`.
//! - Instead, `update_hook` accumulates dirty table names and `WriteTx::mark_scope` accumulates
//!   explicit entity scopes (covering `DELETE` where rowid lookup is no longer possible),
//!   `rollback_hook` clears pending state on abort, and `DirtyScope` is emitted on the broadcast
//!   channel **strictly after `COMMIT` returns `Ok(())`**.

use std::collections::BTreeSet;

use rusqlite::Connection;

/// Explicit entity-level invalidation scope attached to a [`WriteTx`].
///
/// Covers `DELETE` mutations where SQLite's `update_hook` only sees `(table, rowid)` after
/// the row is already gone.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ScopeKey {
    Shell,
    Thread(String),
    Project(String),
    Settings,
    ServerConfig,
    Workflows,
    Terminals,
    Custom(String),
}

/// Set of tables and explicit entity scopes dirtied by a committed SQLite WAL transaction.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DirtyScope {
    pub tables: BTreeSet<String>,
    pub scopes: BTreeSet<ScopeKey>,
    pub committed_at_ms: i64,
}

impl DirtyScope {
    /// Returns `true` when neither tables nor explicit scopes were dirtied.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.tables.is_empty() && self.scopes.is_empty()
    }

    /// Returns `true` if `table` was modified in this commit.
    #[must_use]
    pub fn touches_table(&self, table: &str) -> bool {
        self.tables.contains(table)
    }

    /// Returns `true` if `scope` was explicitly marked in this commit.
    #[must_use]
    pub fn touches_scope(&self, scope: &ScopeKey) -> bool {
        self.scopes.contains(scope)
    }
}

/// Active SQLite write transaction handle exposing `&mut Connection` plus explicit [`ScopeKey`]
/// tagging for post-commit reactive fan-out.
pub struct WriteTx<'a> {
    conn: &'a mut Connection,
    scopes: &'a mut BTreeSet<ScopeKey>,
}

impl std::fmt::Debug for WriteTx<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WriteTx")
            .field("scopes", &self.scopes)
            .finish()
    }
}

impl<'a> WriteTx<'a> {
    /// Wraps a connection and scope accumulator inside the single-writer thread.
    pub(crate) fn new(conn: &'a mut Connection, scopes: &'a mut BTreeSet<ScopeKey>) -> Self {
        Self { conn, scopes }
    }

    /// Returns the underlying SQLite connection for executing SQL statements.
    pub fn conn(&mut self) -> &mut Connection {
        self.conn
    }

    /// Marks an explicit [`ScopeKey`] to be emitted after `COMMIT` succeeds.
    pub fn mark_scope(&mut self, scope: ScopeKey) {
        self.scopes.insert(scope);
    }

    /// Marks multiple explicit [`ScopeKey`]s to be emitted after `COMMIT` succeeds.
    pub fn mark_scopes(&mut self, scopes: impl IntoIterator<Item = ScopeKey>) {
        self.scopes.extend(scopes);
    }
}
