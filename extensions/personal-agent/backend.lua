-- Personal Agent Mode backend (`backend_scope = "both"`: runs on-device and on Falq server).
-- Manages personal memory capsules, quick actions, and overlay state via `falq.kv`.

local MEMORY_KEY = "personal_agent:capsules"

local function load_capsules()
  local raw = falq.kv.get(MEMORY_KEY)
  if type(raw) == "table" then
    return raw
  end
  return {
    {
      id = "cap-welcome",
      title = "Morning Brief",
      summary = "Calendar clear until 10:00 AM. 2 unread messages prioritized.",
      tag = "brief",
      pinned = true,
      updated_at = 0,
    },
  }
end

local function save_capsules(capsules)
  falq.kv.set(MEMORY_KEY, capsules)
end

function on_rpc(method, params)
  params = params or {}

  if method == "memory.list" then
    return { ok = true, capsules = load_capsules() }
  end

  if method == "memory.add" then
    local title = tostring(params.title or "Note")
    local summary = tostring(params.summary or "")
    if summary == "" then
      return { ok = false, error = "summary is required" }
    end
    local capsules = load_capsules()
    local item = {
      id = "cap-" .. tostring(os.time()) .. "-" .. tostring(#capsules + 1),
      title = title,
      summary = summary,
      tag = tostring(params.tag or "note"),
      pinned = params.pinned == true,
      updated_at = os.time(),
    }
    table.insert(capsules, 1, item)
    save_capsules(capsules)
    return { ok = true, capsule = item, capsules = capsules }
  end

  if method == "memory.delete" then
    local id = tostring(params.id or "")
    local capsules = load_capsules()
    local kept = {}
    for _, c in ipairs(capsules) do
      if c.id ~= id then
        table.insert(kept, c)
      end
    end
    save_capsules(kept)
    return { ok = true, capsules = kept }
  end

  if method == "memory.toggle_pin" then
    local id = tostring(params.id or "")
    local capsules = load_capsules()
    for _, c in ipairs(capsules) do
      if c.id == id then
        c.pinned = not c.pinned
      end
    end
    save_capsules(capsules)
    return { ok = true, capsules = capsules }
  end

  return { ok = false, error = "unknown method: " .. tostring(method) }
end
