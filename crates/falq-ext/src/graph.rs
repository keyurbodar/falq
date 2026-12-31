//! Wait-free `get-bb` `ServiceGraph` with SemVer validation, deterministic
//! 5-tier provider selection, DFS cycle refusal, and `ArcSwap` generation commits.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use arc_swap::{ArcSwap, Guard};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::ExtError;
use crate::manifest::{PluginManifest, hook_enabled};

/// Specification of a named service contract.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServiceContractSpec {
    pub id: String,
    pub version: String,
    pub owner_plugin_id: String,
    pub is_core: bool,
}

/// Concrete provider entry registered by a plugin for a contract.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServiceProviderEntry {
    pub plugin_id: String,
    pub contract_id: String,
    pub version: String,
    pub is_core: bool,
}

/// Consumer dependency edge declared by a plugin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServiceConsumerDep {
    pub plugin_id: String,
    pub contract_id: String,
    pub version_range: String,
    pub optional: bool,
}

/// Explicit user/operator provider override (`falq plugin use`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ServiceChoice {
    pub contract_id: String,
    pub plugin_id: String,
}

/// Generation-scoped handle proving a service mount belongs to the live graph.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MountHandle {
    pub plugin_id: String,
    pub contract_id: String,
    pub generation: u64,
}

/// Immutable snapshot read wait-free on every hot-path dispatch.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ServiceGraphSnapshot {
    pub generation: u64,
    pub hook_mask: u64,
    pub bindings: BTreeMap<String, ServiceProviderEntry>,
    pub mounts: Vec<MountHandle>,
    pub active_plugins: Vec<String>,
}

/// Shadow-prepared graph transition ready for atomic `commit()` or `rollback()`.
#[derive(Debug)]
pub struct ServiceGraphStage {
    snapshot: ServiceGraphSnapshot,
}

impl ServiceGraphStage {
    /// Returns the staged snapshot prior to commit.
    #[must_use]
    pub fn snapshot(&self) -> &ServiceGraphSnapshot {
        &self.snapshot
    }
}

/// Wait-free `ServiceGraph` backed by `ArcSwap<ServiceGraphSnapshot>`.
#[derive(Debug)]
pub struct ServiceGraph {
    live: Arc<ArcSwap<ServiceGraphSnapshot>>,
    writer: Mutex<()>,
}

impl Default for ServiceGraph {
    fn default() -> Self {
        Self::new()
    }
}

impl ServiceGraph {
    /// Creates an empty generation-0 `ServiceGraph`.
    #[must_use]
    pub fn new() -> Self {
        Self {
            live: Arc::new(ArcSwap::from_pointee(ServiceGraphSnapshot::default())),
            writer: Mutex::new(()),
        }
    }

    /// Wait-free load of the current live graph snapshot (0 locks, 0 allocs).
    #[inline]
    #[must_use]
    pub fn live_snapshot(&self) -> Guard<Arc<ServiceGraphSnapshot>> {
        self.live.load()
    }

    /// Wait-free single-instruction check for whether any active plugin subscribes to `flag`.
    #[inline]
    #[must_use]
    pub fn has_hook(&self, flag: u64) -> bool {
        hook_enabled(self.live.load().hook_mask, flag)
    }

    /// Returns `true` only if `handle` belongs to the currently committed generation
    /// and is present in the live mount list.
    #[must_use]
    pub fn is_mount_valid(&self, handle: &MountHandle) -> bool {
        let snap = self.live.load();
        handle.generation == snap.generation && snap.mounts.iter().any(|m| m == handle)
    }

    /// Shadow-prepares a new generation from manifests, explicit choices, and optional
    /// contract ownership metadata without touching the live snapshot.
    pub fn stage(
        &self,
        manifests: &[PluginManifest],
        choices: &[ServiceChoice],
        contracts: &[ServiceContractSpec],
    ) -> Result<ServiceGraphStage, ExtError> {
        let _guard = self
            .writer
            .lock()
            .map_err(|_| ExtError::Runtime("service graph writer lock poisoned".into()))?;
        let current = self.live.load();

        let mut providers_by_contract: BTreeMap<String, Vec<ServiceProviderEntry>> =
            BTreeMap::new();
        let mut consumers: Vec<ServiceConsumerDep> = Vec::new();
        let mut active_set: BTreeSet<String> = BTreeSet::new();
        let mut hook_mask = 0u64;

        for manifest in manifests {
            manifest.validate()?;
            active_set.insert(manifest.id.clone());
            hook_mask |= manifest.hook_mask();

            for prov in &manifest.provides {
                providers_by_contract
                    .entry(prov.id.clone())
                    .or_default()
                    .push(ServiceProviderEntry {
                        plugin_id: manifest.id.clone(),
                        contract_id: prov.id.clone(),
                        version: prov.version.clone(),
                        is_core: prov.is_core,
                    });
            }
            for dep in &manifest.injects {
                consumers.push(ServiceConsumerDep {
                    plugin_id: manifest.id.clone(),
                    contract_id: dep.contract_id.clone(),
                    version_range: dep.version_range.clone(),
                    optional: dep.optional,
                });
            }
        }

        // Canonicalize ordering so staging is strictly independent of input order.
        for entries in providers_by_contract.values_mut() {
            entries.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id).then(a.version.cmp(&b.version)));
        }

        let choice_map: BTreeMap<&str, &str> = choices
            .iter()
            .map(|c| (c.contract_id.as_str(), c.plugin_id.as_str()))
            .collect();
        let owner_map: BTreeMap<&str, &str> = contracts
            .iter()
            .map(|c| (c.id.as_str(), c.owner_plugin_id.as_str()))
            .collect();

        let mut bindings: BTreeMap<String, ServiceProviderEntry> = BTreeMap::new();
        let mut deps_edges: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        // First bind every contract that has at least one provider (for consistent live bindings).
        for (contract_id, entries) in &providers_by_contract {
            let chosen = choice_map.get(contract_id.as_str()).copied();
            let owner = owner_map.get(contract_id.as_str()).copied();
            let in_use = current
                .bindings
                .get(contract_id)
                .map(|b| b.plugin_id.as_str());

            let selected = select_provider(contract_id, entries, chosen, owner, in_use)?;
            bindings.insert(contract_id.clone(), selected);
        }

        // Validate every consumer dependency against SemVer ranges and build DFS graph.
        for dep in &consumers {
            let req = VersionReq::parse(&dep.version_range).map_err(|e| {
                ExtError::InvalidManifest(format!(
                    "invalid version range '{}' for '{}' -> '{}': {e}",
                    dep.version_range, dep.plugin_id, dep.contract_id
                ))
            })?;

            let Some(all_candidates) = providers_by_contract.get(&dep.contract_id) else {
                if dep.optional {
                    continue;
                }
                return Err(ExtError::Select(format!(
                    "missing required service '{}' for plugin '{}'",
                    dep.contract_id, dep.plugin_id
                )));
            };

            let compatible: Vec<ServiceProviderEntry> = all_candidates
                .iter()
                .filter(|entry| {
                    Version::parse(&entry.version)
                        .map(|v| req.matches(&v))
                        .unwrap_or(false)
                })
                .cloned()
                .collect();

            if compatible.is_empty() {
                if dep.optional {
                    continue;
                }
                return Err(ExtError::Select(format!(
                    "no compatible provider for '{}' ({}) required by '{}'",
                    dep.contract_id, dep.version_range, dep.plugin_id
                )));
            }

            let chosen = choice_map.get(dep.contract_id.as_str()).copied();
            let owner = owner_map.get(dep.contract_id.as_str()).copied();
            let in_use = current
                .bindings
                .get(&dep.contract_id)
                .map(|b| b.plugin_id.as_str());

            let picked = select_provider(&dep.contract_id, &compatible, chosen, owner, in_use)?;
            deps_edges
                .entry(dep.plugin_id.clone())
                .or_default()
                .insert(picked.plugin_id.clone());
            bindings.insert(dep.contract_id.clone(), picked);
        }

        refuse_cycle(&deps_edges)?;

        let next_generation = current.generation.saturating_add(1);
        let mounts: Vec<MountHandle> = bindings
            .values()
            .map(|entry| MountHandle {
                plugin_id: entry.plugin_id.clone(),
                contract_id: entry.contract_id.clone(),
                generation: next_generation,
            })
            .collect();

        Ok(ServiceGraphStage {
            snapshot: ServiceGraphSnapshot {
                generation: next_generation,
                hook_mask,
                bindings,
                mounts,
                active_plugins: active_set.into_iter().collect(),
            },
        })
    }

    /// Atomically commits a staged snapshot, bumping `generation` (`N -> N+1`)
    /// and revoking all previous `MountHandle`s.
    pub fn commit(&self, stage: ServiceGraphStage) -> Arc<ServiceGraphSnapshot> {
        let next = Arc::new(stage.snapshot);
        self.live.store(Arc::clone(&next));
        next
    }

    /// Discards a staged snapshot, leaving the live generation untouched.
    pub fn rollback(&self, _stage: ServiceGraphStage) {}
}

/// Deterministic 5-tier provider selection (NEVER install order):
/// 1. `chosen` (explicit operator selection)
/// 2. `owner` (contract owner plugin)
/// 3. single `core` (>1 core providers = Ambiguous error)
/// 4. `in_use` (previously bound provider)
/// 5. `sole` (only candidate)
///
/// Else `ExtError::Select("ambiguous ...")`.
pub fn select_provider(
    contract_id: &str,
    candidates: &[ServiceProviderEntry],
    chosen: Option<&str>,
    owner: Option<&str>,
    in_use: Option<&str>,
) -> Result<ServiceProviderEntry, ExtError> {
    if candidates.is_empty() {
        return Err(ExtError::Select(format!(
            "no provider available for contract '{contract_id}'"
        )));
    }

    // Tier 1: explicit choice
    if let Some(chosen_id) = chosen
        && let Some(found) = candidates.iter().find(|c| c.plugin_id == chosen_id)
    {
        return Ok(found.clone());
    }

    // Tier 2: contract owner
    if let Some(owner_id) = owner
        && let Some(found) = candidates.iter().find(|c| c.plugin_id == owner_id)
    {
        return Ok(found.clone());
    }

    // Tier 3: single core provider (>1 core = Ambiguous)
    let core_providers: Vec<&ServiceProviderEntry> =
        candidates.iter().filter(|c| c.is_core).collect();
    if core_providers.len() > 1 {
        return Err(ExtError::Select(format!(
            "ambiguous core providers for contract '{contract_id}': {}",
            core_providers
                .iter()
                .map(|c| c.plugin_id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )));
    }
    if let Some(single_core) = core_providers.first() {
        return Ok((*single_core).clone());
    }

    // Tier 4: previously bound provider (in_use)
    if let Some(in_use_id) = in_use
        && let Some(found) = candidates.iter().find(|c| c.plugin_id == in_use_id)
    {
        return Ok(found.clone());
    }

    // Tier 5: sole candidate
    if candidates.len() == 1 {
        return Ok(candidates[0].clone());
    }

    Err(ExtError::Select(format!(
        "ambiguous providers for contract '{contract_id}': {}",
        candidates
            .iter()
            .map(|c| c.plugin_id.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    )))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VisitState {
    Visiting,
    Visited,
}

/// Depth-first cycle detector returning the exact cycle path if a cycle exists.
pub fn refuse_cycle(edges: &BTreeMap<String, BTreeSet<String>>) -> Result<(), ExtError> {
    let mut state: BTreeMap<&str, VisitState> = BTreeMap::new();
    let mut stack: Vec<&str> = Vec::new();

    for node in edges.keys() {
        if !state.contains_key(node.as_str()) {
            dfs_visit(node.as_str(), edges, &mut state, &mut stack)?;
        }
    }
    Ok(())
}

fn dfs_visit<'a>(
    node: &'a str,
    edges: &'a BTreeMap<String, BTreeSet<String>>,
    state: &mut BTreeMap<&'a str, VisitState>,
    stack: &mut Vec<&'a str>,
) -> Result<(), ExtError> {
    state.insert(node, VisitState::Visiting);
    stack.push(node);

    if let Some(neighbors) = edges.get(node) {
        for next in neighbors {
            let next_str = next.as_str();
            match state.get(next_str).copied() {
                Some(VisitState::Visiting) => {
                    let start = stack.iter().position(|n| *n == next_str).unwrap_or(0);
                    let mut cycle: Vec<String> =
                        stack[start..].iter().map(|s| (*s).to_owned()).collect();
                    cycle.push(next_str.to_owned());
                    return Err(ExtError::Cycle(cycle));
                }
                Some(VisitState::Visited) => {}
                None => dfs_visit(next_str, edges, state, stack)?,
            }
        }
    }

    stack.pop();
    state.insert(node, VisitState::Visited);
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::panic)]
mod tests {
    use proptest::prelude::*;

    use super::*;
    use crate::manifest::{
        AccessLevel, HOOK_BEFORE_DISPATCH, PluginDefaultState, ServiceConsumerSpec,
        ServiceProviderSpec, TargetPlane,
    };

    fn make_manifest(
        id: &str,
        provides: Vec<ServiceProviderSpec>,
        injects: Vec<ServiceConsumerSpec>,
        hooks: Vec<&str>,
    ) -> PluginManifest {
        PluginManifest {
            id: id.to_owned(),
            name: id.to_owned(),
            version: "1.0.0".to_owned(),
            description: None,
            entry: None,
            default_state: PluginDefaultState::On,
            engines: None,
            provides,
            injects,
            hooks: hooks.into_iter().map(str::to_owned).collect(),
            ops: Vec::new(),
            tables: Vec::new(),
            ui_slots: Vec::new(),
            panels: Vec::new(),
            nested_plugins: Vec::new(),
            access: AccessLevel::Owner,
            target: TargetPlane::ControlPlane,
        }
    }

    #[test]
    fn dfs_refuses_cycle_with_exact_path() {
        let mut edges = BTreeMap::new();
        edges.insert("a".into(), BTreeSet::from(["b".into()]));
        edges.insert("b".into(), BTreeSet::from(["c".into()]));
        edges.insert("c".into(), BTreeSet::from(["a".into()]));

        let err = refuse_cycle(&edges).unwrap_err();
        let ExtError::Cycle(path) = err else {
            panic!("expected Cycle, got {err:?}");
        };
        assert_eq!(path, vec!["a", "b", "c", "a"]);
    }

    #[test]
    fn optional_dep_missing_succeeds_and_generation_revokes_old_mounts() {
        let graph = ServiceGraph::new();
        let a = make_manifest(
            "a",
            vec![ServiceProviderSpec {
                id: "svc.a".into(),
                version: "1.0.0".into(),
                is_core: false,
            }],
            vec![ServiceConsumerSpec {
                contract_id: "svc.missing".into(),
                version_range: "^1.0".into(),
                optional: true,
            }],
            vec!["beforeDispatch"],
        );

        let stage1 = graph.stage(std::slice::from_ref(&a), &[], &[]).unwrap();
        let snap1 = graph.commit(stage1);
        assert_eq!(snap1.generation, 1);
        assert!(graph.has_hook(HOOK_BEFORE_DISPATCH));
        let old_handle = snap1.mounts[0].clone();
        assert!(graph.is_mount_valid(&old_handle));

        let stage2 = graph.stage(&[a], &[], &[]).unwrap();
        let snap2 = graph.commit(stage2);
        assert_eq!(snap2.generation, 2);
        assert!(!graph.is_mount_valid(&old_handle));
        assert!(graph.is_mount_valid(&snap2.mounts[0]));
    }

    proptest! {
        #[test]
        fn five_tier_selection_is_independent_of_order(
            shuffle in any::<bool>(),
            use_chosen in any::<bool>(),
            use_owner in any::<bool>(),
            core_count in 0usize..=2,
            use_in_use in any::<bool>(),
        ) {
            let mut entries = vec![
                ServiceProviderEntry {
                    plugin_id: "alpha".into(),
                    contract_id: "svc.test".into(),
                    version: "1.0.0".into(),
                    is_core: core_count >= 1,
                },
                ServiceProviderEntry {
                    plugin_id: "beta".into(),
                    contract_id: "svc.test".into(),
                    version: "1.0.0".into(),
                    is_core: core_count == 2,
                },
                ServiceProviderEntry {
                    plugin_id: "gamma".into(),
                    contract_id: "svc.test".into(),
                    version: "1.0.0".into(),
                    is_core: false,
                },
            ];
            let mut reversed = entries.clone();
            if shuffle {
                reversed.reverse();
            } else {
                reversed.rotate_left(1);
            }

            let chosen = if use_chosen { Some("gamma") } else { None };
            let owner = if use_owner { Some("beta") } else { None };
            let in_use = if use_in_use { Some("alpha") } else { None };

            let r1 = select_provider("svc.test", &entries, chosen, owner, in_use)
                .map(|e| e.plugin_id)
                .map_err(|_| ());
            let r2 = select_provider("svc.test", &reversed, chosen, owner, in_use)
                .map(|e| e.plugin_id)
                .map_err(|_| ());
            prop_assert_eq!(r1, r2);
            entries.clear();
        }
    }
}
