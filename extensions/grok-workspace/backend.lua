-- Grok Workspace server-side backend (`backend_scope = "server"`).
-- Coordinates deep-research sessions and voice/text chat turns across Web and Mobile surfaces.

local SESSIONS_KEY = "grok_workspace:sessions"

local function load_sessions()
  local raw = falq.kv.get(SESSIONS_KEY)
  if type(raw) == "table" then
    return raw
  end
  return {
    {
      id = "res-default",
      topic = "Distributed Agent Systems",
      mode = "deep_research",
      sources = {
        { title = "Falq Architecture Overview", url = "https://falq.local/docs/arch", snippet = "Pure Blood daemon with multi-surface modes." },
      },
      messages = {
        {
          id = "msg-1",
          role = "assistant",
          text = "Grok Workspace ready. Ask a question by voice or text, or launch a Deep Research pane.",
          created_at = 0,
        },
      },
      updated_at = 0,
    },
  }
end

local function save_sessions(sessions)
  falq.kv.set(SESSIONS_KEY, sessions)
end

function on_rpc(method, params)
  params = params or {}

  if method == "workspace.list" then
    return { ok = true, sessions = load_sessions() }
  end

  if method == "workspace.ask" then
    local session_id = tostring(params.session_id or "res-default")
    local prompt = tostring(params.prompt or "")
    local mode = tostring(params.mode or "chat")
    if prompt == "" then
      return { ok = false, error = "prompt is required" }
    end

    local sessions = load_sessions()
    local target = nil
    for _, s in ipairs(sessions) do
      if s.id == session_id then
        target = s
        break
      end
    end

    if target == nil then
      target = {
        id = session_id,
        topic = prompt,
        mode = mode,
        sources = {},
        messages = {},
        updated_at = os.time(),
      }
      table.insert(sessions, 1, target)
    end

    local now = os.time()
    table.insert(target.messages, {
      id = "msg-u-" .. tostring(now) .. "-" .. tostring(#target.messages + 1),
      role = "user",
      text = prompt,
      created_at = now,
    })
    table.insert(target.messages, {
      id = "msg-a-" .. tostring(now) .. "-" .. tostring(#target.messages + 2),
      role = "assistant",
      text = "[" .. mode .. "] Synthesizing research brief for: " .. prompt,
      created_at = now,
    })
    target.updated_at = now
    save_sessions(sessions)
    return { ok = true, session = target, sessions = sessions }
  end

  return { ok = false, error = "unknown method: " .. tostring(method) }
end
