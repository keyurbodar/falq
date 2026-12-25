-- Demo fullstack Lua backend for Track 7 E2E verification.
function on_rpc(method, params, ctx)
  if method == "ping" then
    local prev = tonumber(falq.kv.get("pings") or "0") or 0
    local next_count = prev + 1
    falq.kv.set("pings", tostring(next_count))
    return { ok = true, count = next_count, echo = params and params.note or "pong" }
  end
  return { ok = false, error = "unknown rpc method: " .. tostring(method) }
end
