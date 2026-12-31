//! Live Presence hub backed by lock-free `papaya::HashMap` broadcasting
//! `presence.join`, `presence.leave`, and `presence.state` onto [`Hub`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use papaya::HashMap as LockFreeMap;
use serde::{Deserialize, Serialize};

use crate::Hub;

/// Active presence state for a channel participant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceStatus {
    Viewing,
    Typing,
    Idle,
}

/// A single participant present in a realtime channel.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceMember {
    pub actor_id: String,
    pub display_name: String,
    pub role: String,
    pub status: PresenceStatus,
    pub updated_at_ms: i64,
}

/// Lock-free channel-scoped presence registry publishing deltas onto [`Hub`].
pub struct PresenceHub {
    channels: LockFreeMap<String, Arc<Mutex<HashMap<String, PresenceMember>>>>,
}

impl std::fmt::Debug for PresenceHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PresenceHub")
            .field("channels", &self.channels.len())
            .finish()
    }
}

impl Default for PresenceHub {
    fn default() -> Self {
        Self {
            channels: LockFreeMap::new(),
        }
    }
}

impl PresenceHub {
    /// Creates a new [`PresenceHub`].
    #[must_use]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn channel_map(&self, channel: &str) -> Arc<Mutex<HashMap<String, PresenceMember>>> {
        let map = self.channels.pin();
        if let Some(existing) = map.get(channel) {
            return Arc::clone(existing);
        }
        Arc::clone(
            map.get_or_insert_with(channel.to_owned(), || Arc::new(Mutex::new(HashMap::new()))),
        )
    }

    /// Registers `actor_id` in `channel` and broadcasts `presence.join` + `presence.state`.
    pub fn join(
        &self,
        hub: &Hub,
        channel: &str,
        actor_id: &str,
        display_name: &str,
        role: &str,
        status: PresenceStatus,
    ) -> PresenceMember {
        let member = PresenceMember {
            actor_id: actor_id.to_owned(),
            display_name: display_name.to_owned(),
            role: role.to_owned(),
            status,
            updated_at_ms: now_ms(),
        };
        let state = self.channel_map(channel);
        let snapshot = {
            let mut guard = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.insert(actor_id.to_owned(), member.clone());
            sorted_members(&guard)
        };
        let _ = hub.publish(channel, "presence.join", &member);
        let _ = hub.publish(channel, "presence.state", &snapshot);
        member
    }

    /// Removes `actor_id` from `channel` and broadcasts `presence.leave` + `presence.state`.
    pub fn leave(&self, hub: &Hub, channel: &str, actor_id: &str) -> Option<PresenceMember> {
        let (removed, snapshot) = {
            let map = self.channels.pin();
            let state = map.get(channel)?;
            let mut guard = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let removed = guard.remove(actor_id)?;
            (removed, sorted_members(&guard))
        };
        let _ = hub.publish(channel, "presence.leave", &removed);
        let _ = hub.publish(channel, "presence.state", &snapshot);
        Some(removed)
    }

    /// Updates `actor_id`'s status in `channel` and broadcasts `presence.state`.
    pub fn update(
        &self,
        hub: &Hub,
        channel: &str,
        actor_id: &str,
        status: PresenceStatus,
    ) -> Option<PresenceMember> {
        let (updated, snapshot) = {
            let map = self.channels.pin();
            let state = map.get(channel)?;
            let mut guard = state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let member = guard.get_mut(actor_id)?;
            member.status = status;
            member.updated_at_ms = now_ms();
            let updated = member.clone();
            (updated, sorted_members(&guard))
        };
        let _ = hub.publish(channel, "presence.state", &snapshot);
        Some(updated)
    }

    /// Lists all active participants in `channel`, sorted by `actor_id`.
    #[must_use]
    pub fn list(&self, channel: &str) -> Vec<PresenceMember> {
        let map = self.channels.pin();
        let Some(state) = map.get(channel) else {
            return Vec::new();
        };
        let guard = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        sorted_members(&guard)
    }
}

fn sorted_members(map: &HashMap<String, PresenceMember>) -> Vec<PresenceMember> {
    let mut members: Vec<PresenceMember> = map.values().cloned().collect();
    members.sort_by(|a, b| a.actor_id.cmp(&b.actor_id));
    members
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn presence_join_update_leave_broadcasts_events() {
        let hub = Hub::new();
        let presence = PresenceHub::new();
        let sub = hub.subscribe("thread:t1", None, None);

        presence.join(&hub, "thread:t1", "u2", "Bob", "reviewer", PresenceStatus::Viewing);
        presence.join(&hub, "thread:t1", "u1", "Alice", "owner", PresenceStatus::Viewing);
        assert_eq!(
            presence
                .list("thread:t1")
                .iter()
                .map(|m| m.actor_id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "u2"]
        );

        let updated = presence
            .update(&hub, "thread:t1", "u1", PresenceStatus::Typing)
            .unwrap();
        assert_eq!(updated.status, PresenceStatus::Typing);

        let left = presence.leave(&hub, "thread:t1", "u2").unwrap();
        assert_eq!(left.actor_id, "u2");
        assert_eq!(presence.list("thread:t1").len(), 1);

        let replay = hub.subscribe("thread:t1", Some(&sub.epoch), Some(0)).replay;
        let events: Vec<&str> = replay.iter().map(|f| f.event.as_str()).collect();
        assert_eq!(
            events,
            vec![
                "presence.join",
                "presence.state",
                "presence.join",
                "presence.state",
                "presence.state",
                "presence.leave",
                "presence.state",
            ]
        );
    }
}
