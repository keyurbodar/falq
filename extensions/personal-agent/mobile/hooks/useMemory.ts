import { useCallback, useEffect, useState } from "react";
import type { MobilePluginSdk } from "@falq/mobile-preview-shim/sdk";

export interface MemoryCapsule {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly tag: string;
  readonly pinned: boolean;
  readonly updated_at: number;
}

interface MemoryListReply {
  readonly ok: boolean;
  readonly capsules: readonly MemoryCapsule[];
}

export interface UseMemoryState {
  readonly capsules: readonly MemoryCapsule[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  readonly addCapsule: (title: string, summary: string, tag?: string) => Promise<void>;
  readonly togglePin: (id: string) => Promise<void>;
  readonly removeCapsule: (id: string) => Promise<void>;
}

const LOCAL_CACHE_KEY = "personal_agent:capsules_cache";

export function useMemory(sdk: MobilePluginSdk): UseMemoryState {
  const [capsules, setCapsules] = useState<readonly MemoryCapsule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cached = await sdk.db.kvGet<readonly MemoryCapsule[]>(LOCAL_CACHE_KEY);
      if (Array.isArray(cached) && cached.length > 0) {
        setCapsules(cached);
      }
      const reply = await sdk.core.rpc<MemoryListReply>("memory.list");
      if (reply.ok && Array.isArray(reply.capsules)) {
        setCapsules(reply.capsules);
        await sdk.db.kvSet(LOCAL_CACHE_KEY, reply.capsules);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [sdk]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addCapsule = useCallback(
    async (title: string, summary: string, tag = "note") => {
      const trimmed = summary.trim();
      if (!trimmed) return;
      const reply = await sdk.core.rpc<MemoryListReply>("memory.add", {
        title: title.trim() || "Note",
        summary: trimmed,
        tag,
      });
      if (reply.ok && Array.isArray(reply.capsules)) {
        setCapsules(reply.capsules);
        await sdk.db.kvSet(LOCAL_CACHE_KEY, reply.capsules);
      }
    },
    [sdk],
  );

  const togglePin = useCallback(
    async (id: string) => {
      const reply = await sdk.core.rpc<MemoryListReply>("memory.toggle_pin", { id });
      if (reply.ok && Array.isArray(reply.capsules)) {
        setCapsules(reply.capsules);
        await sdk.db.kvSet(LOCAL_CACHE_KEY, reply.capsules);
      }
    },
    [sdk],
  );

  const removeCapsule = useCallback(
    async (id: string) => {
      const reply = await sdk.core.rpc<MemoryListReply>("memory.delete", { id });
      if (reply.ok && Array.isArray(reply.capsules)) {
        setCapsules(reply.capsules);
        await sdk.db.kvSet(LOCAL_CACHE_KEY, reply.capsules);
      }
    },
    [sdk],
  );

  return { capsules, loading, error, refresh, addCapsule, togglePin, removeCapsule };
}
