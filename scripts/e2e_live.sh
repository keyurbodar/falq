#!/usr/bin/env bash
set -euo pipefail

# falq live end-to-end harness: drives the compiled ./bin/falq and ./bin/falq-node over real sockets.
# Usage:
#   scripts/e2e_live.sh             # needs bin/falq and bin/falq-node (see scripts/verify_gate.sh --full)
#   E2E_KEEP=1 scripts/e2e_live.sh  # keep the temp dir (logs, SQLite, SSE captures) for inspection
#
# Hermetic: every process gets a scrubbed environment, a temp $HOME/config/database and kernel-assigned
# ports. The only "LLM" is a local python3 stub, so no provider is ever contacted or paid.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FALQ="$(realpath -m "${FALQ_BIN:-$ROOT/bin/falq}")"
NODE="$(realpath -m "${FALQ_NODE_BIN:-$ROOT/bin/falq-node}")"
for need in "$FALQ" "$NODE"; do
  [[ -x "$need" ]] || { echo "FAIL: $need is missing; build it with scripts/verify_gate.sh --full" >&2; exit 2; }
done
for need in python3 curl ss; do
  command -v "$need" >/dev/null || { echo "FAIL: $need is required" >&2; exit 2; }
done

TMP="$(realpath "$(mktemp -d "${TMPDIR:-/tmp}/falq-e2e.XXXXXX")")"
RUN_ID="$(basename "$TMP")"
WORK="$TMP/work" NODE_ROOT="$TMP/node-root"
mkdir -p "$WORK" "$NODE_ROOT" "$TMP/home" "$TMP/tmp"

ACCESS_KEY="e2e-test-key"
JWT_SECRET="e2e-jwt-secret-that-is-longer-than-32-bytes"
PASSED=0 FAILED=0
SERVE_PID="" NODE_PID="" CURL_PIDS=()

# ---- processes ----

# Live processes of this run: tagged by environment, or working inside the temp dir when a child's
# environment was scrubbed. Never matches by name, so other falq instances on the host are safe.
our_pids() {
  python3 - "$TMP" "FALQ_E2E_RUN=$RUN_ID" <<'PY'
import os, sys
tmp, tag = sys.argv[1], sys.argv[2].encode()
for pid in sorted((p for p in os.listdir("/proc") if p.isdigit()), key=int):
    d = f"/proc/{pid}"
    try:
        if open(f"{d}/stat").read().rsplit(")", 1)[1].split()[0] == "Z":
            continue
        cwd = os.readlink(f"{d}/cwd")
        if cwd == tmp or cwd.startswith(tmp + "/") or tag in open(f"{d}/environ", "rb").read().split(b"\0"):
            print(pid)
    except OSError:
        pass  # exited meanwhile, or another user's
PY
}

# False for zombies, which `kill -0` still reports.
alive() {
  local stat=""
  { read -r stat <"/proc/$1/stat"; } 2>/dev/null || return 1
  stat="${stat##*) }"
  [[ "${stat:0:1}" != "Z" ]]
}
gone() { ! alive "$1"; }

cleanup() {
  local rc=$? pid left
  trap - EXIT
  set +e
  for pid in "${CURL_PIDS[@]}"; do kill "$pid" 2>/dev/null; done
  for pid in $(our_pids); do kill -TERM "$pid" 2>/dev/null; done
  for _ in {1..20}; do [[ -z "$(our_pids)" ]] && break; sleep 0.1; done
  for pid in $(our_pids); do kill -KILL "$pid" 2>/dev/null; done
  sleep 0.1
  left="$(our_pids)"
  if [[ -n "$left" ]]; then
    echo "FAIL: processes survived cleanup: ${left//$'\n'/ }" >&2
    rc=1
  fi
  if (( rc != 0 )); then
    for log in serve node stub; do
      [[ -s "$TMP/$log.log" ]] && { echo "--- last lines of $log.log" >&2; tail -n 25 "$TMP/$log.log" >&2; }
    done
  fi
  if [[ "${E2E_KEEP:-0}" == "1" ]]; then echo "kept $TMP"; else rm -rf "$TMP"; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Runs a program in $RUN_DIR (default: the temp workspace) with nothing inherited but PATH, so no real
# API key can leak in.
hermetic() {
  local dir="${RUN_DIR:-$WORK}"
  cd "$dir" && exec env -i PATH="$PATH" HOME="$TMP/home" PWD="$dir" TMPDIR="$TMP/tmp" LANG=C.UTF-8 \
    FALQ_E2E_RUN="$RUN_ID" FALQ_DB="$TMP/falq.db" FALQ_CONFIG="$TMP/config.toml" \
    FALQ_MCP_CONFIG="$TMP/mcp.json" FALQ_NODE_ROOT="$NODE_ROOT" \
    FALQ_ACCESS_KEY="$ACCESS_KEY" FALQ_JWT_SECRET="$JWT_SECRET" FALQ_VAULT_KEY="e2e-vault-key" \
    FALQ_ALLOW_PRIVATE_IPS=1 "$@"
}

# ---- assertions ----

now_ms() { echo $(( ${EPOCHREALTIME/[.,]/} / 1000 )); }
section() { echo "==> [E2E $1] $2"; }
pass() { PASSED=$((PASSED + 1)); echo "PASS: $1"; }
fail() { FAILED=$((FAILED + 1)); echo "FAIL: $1"; }
die() { fail "$1"; exit 1; }

# check DESCRIPTION COMMAND...
check() {
  local what="$1"; shift
  if "$@"; then pass "$what"; else fail "$what"; fi
}

# within MILLISECONDS COMMAND...: polls until COMMAND succeeds.
within() {
  local end=$(( $(now_ms) + $1 )); shift
  until "$@"; do
    (( $(now_ms) < end )) || return 1
    sleep 0.05
  done
}

# ---- HTTP ----

# http METHOD PATH [JSON]: sets STATUS and BODY; sends $TOKEN as the bearer unless it is empty.
TOKEN="$ACCESS_KEY"
http() {
  local method="$1" path="$2"
  local args=(-sS --noproxy '*' --max-time 10 -X "$method" -o "$TMP/body" -w '%{http_code}')
  [[ -n "$TOKEN" ]] && args+=(-H "Authorization: Bearer $TOKEN")
  if [[ $# -ge 3 ]]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$3")
    shift 3
    for h in "$@"; do args+=(-H "$h"); done
  fi
  : >"$TMP/body"
  STATUS="$(curl "${args[@]}" "$BASE$path")" || STATUS="000"
  BODY="$(cat "$TMP/body")"
}

# expect_status DESCRIPTION WANT METHOD PATH [JSON]
expect_status() {
  local what="$1" want="$2"; shift 2
  http "$@"
  if [[ "$STATUS" == "$want" ]]; then pass "$what -> $want"; else fail "$what -> want $want, got $STATUS: ${BODY:0:300}"; fi
}

# json EXPR: whether the python expression over `d`, the last response body, is true.
json() { python3 -c 'import json,sys; d=json.loads(sys.argv[2]); sys.exit(not eval(sys.argv[1]))' "$1" "$BODY" 2>/dev/null; }
json_get() { python3 -c 'import json,sys; print(eval(sys.argv[1], {"d": json.loads(sys.argv[2])}))' "$1" "$BODY"; }

# expect_json DESCRIPTION EXPR
expect_json() { if json "$2"; then pass "$1"; else fail "$1: $STATUS ${BODY:0:300}"; fi; }

machine_is() { http GET /api/v1/machines; json "any(m['id']=='e2e-node' and m['status']=='$1' for m in d['machines'])"; }

make_thread() { # ID MACHINE [CWD]
  http POST /api/v1/threads "{\"id\":\"$1\",\"title\":\"E2E $1\",\"cwd\":\"${3:-$WORK}\",\"model\":\"\",\"harness\":\"adk\",\"machine_id\":\"$2\",\"interaction_mode\":\"default\",\"runtime_mode\":\"full-access\",\"status\":\"idle\",\"brief\":\"\",\"provider_session_ids_json\":\"{}\",\"created_at\":1,\"updated_at\":1}"
  json 'd["ok"]'
}

# ---- SSE ----

# sse_open NAME THREAD [HEADER...]: captures a live stream into NAME.sse / NAME.head in the background.
sse_open() {
  local name="$1" thread="$2" args=() h; shift 2
  for h in "$@"; do args+=(-H "$h"); done
  : >"$TMP/$name.sse"
  curl -sSN --noproxy '*' --max-time 60 -D "$TMP/$name.head" -o "$TMP/$name.sse" "${args[@]}" \
    -H "Authorization: Bearer $ACCESS_KEY" "$BASE/api/v1/threads/$thread/stream" 2>/dev/null &
  CURL_PIDS+=($!); disown $!
  within 5000 grep -qs $'^\r$' "$TMP/$name.head"
}
sse_ok() { grep -q '^HTTP/1.1 200' "$TMP/$1.head" && grep -qi '^content-type: *text/event-stream' "$TMP/$1.head"; }
sse_has() { grep -qs "^event: *$2" "$TMP/$1.sse"; }
sse_ids() { sed -n 's/^id: *\([0-9]*\).*/\1/p' "$TMP/$1.sse"; }
sse_epoch() { tr -d '\r' <"$TMP/$1.head" | sed -n 's/^x-falq-epoch: *//Ip'; }
sse_reached() { [[ "$(sse_ids "$1" | tail -n1)" == "$2" ]]; }
# sse_settled NAME PHASE [TURN-ID]: a new stream replays the thread's earlier turns, so name the turn on a
# thread that has had one.
sse_settled() { python3 - "$TMP/$1.sse" "$2" "${3:-}" <<'PY'
import json, sys
event = ""
for line in open(sys.argv[1], encoding="utf-8"):
    if line.startswith("event:"): event = line[6:].strip()
    elif line.startswith("data:") and event == "turn_settled":
        end = json.loads(line[5:])
        if sys.argv[3] in ("", end["turn_id"]): sys.exit(end["phase"] != sys.argv[2])
sys.exit(1)
PY
}

# sse_text NAME FIELD EVENT: the FIELD of every EVENT frame, joined, so text split across frames is found.
sse_text() { python3 - "$TMP/$1.sse" "$2" "$3" <<'PY'
import json, sys
event = ""
for line in open(sys.argv[1], encoding="utf-8"):
    if line.startswith("event:"): event = line[6:].strip()
    elif line.startswith("data:") and event == sys.argv[3]:
        print(json.loads(line[5:]).get(sys.argv[2], ""), end="")
PY
}

# ---- turns ----

# begin_turn NAME THREAD PROMPT [SEND-FIELDS-JSON]: streams THREAD into NAME.sse, then queues PROMPT.
begin_turn() {
  local name="$1" thread="$2" prompt="$3" fields="${4:-}" body
  sse_open "$name" "$thread" || true
  body="$(python3 -c 'import json,sys; print(json.dumps({"prompt": sys.argv[1], "op_id": sys.argv[2], **json.loads(sys.argv[3] or "{}")}))' \
    "$prompt" "op-$name" "$fields")"
  http POST "/api/v1/threads/$thread/send" "$body"
  TURN_ID="$(json_get 'd["turn_id"]' 2>/dev/null)" || TURN_ID=""
}

# end_turn NAME THREAD: waits for turn $TURN_ID to be done; REPLY becomes its stored answer.
end_turn() {
  local rc=0
  REPLY=""
  [[ -n "$TURN_ID" ]] && within 15000 sse_settled "$1" done "$TURN_ID" || rc=1
  http GET "/api/v1/threads/$2"
  REPLY="$(json_get '[e["text"] for e in d["events"] if e["author"]=="assistant"][-1]' 2>/dev/null)" || rc=1
  return "$rc"
}
run_turn() { begin_turn "$@"; end_turn "$1" "$2"; }

reply_has() { [[ "$REPLY" == *"$1"* ]]; }
reply_lacks() { [[ -n "$REPLY" && "$REPLY" != *"$1"* ]]; }

# asked PROMPT-PART EXPR: whether EXPR holds for `r`, the last model request whose newest user message
# has PROMPT-PART. `r` has `model`, `system`, `user` (that message) and `raw` (the whole request).
asked() { python3 - "$TMP/requests.jsonl" "$1" "$2" <<'PY'
import json, sys
hits = [r for r in map(json.loads, open(sys.argv[1])) if sys.argv[2] in r["user"]]
sys.exit(not (hits and eval(sys.argv[3], {"r": hits[-1]})))
PY
}
system_prompt_of() { python3 - "$TMP/requests.jsonl" "$1" <<'PY'
import json, sys
print([r["system"] for r in map(json.loads, open(sys.argv[1])) if sys.argv[2] in r["user"]][-1])
PY
}

# ---- fake OpenAI-compatible provider ----

# The last user message, without the memories falq appends to it, picks the script: HANG streams until
# the client goes away, REMOTE <path> asks for a read_file call and then echoes its result, CALLS
# [[tool, args], ...] makes those calls one per step and then echoes every result, and anything else
# gets a short streamed answer. $PLACEHOLDER in CALLS becomes the first redaction tag the model saw.
cat >"$TMP/stub.py" <<'PY'
import http.server, json, os, re, sys, threading, time

lock = threading.Lock()

class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def note(self, line): print(line, flush=True)
    def send(self, delta, finish=None):
        chunk = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
        self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.flush()
    def do_GET(self):
        self.note(f"GET {self.path}")
        self.send_response(404)
        self.end_headers()
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.note(f"request {self.path} model={req.get('model')} stream={req.get('stream')} auth={self.headers.get('Authorization')}")
        last = req["messages"][-1]
        at = max(i for i, m in enumerate(req["messages"]) if m["role"] == "user")
        user = str(req["messages"][at]["content"])
        system = "\n".join(str(m["content"]) for m in req["messages"] if m["role"] == "system")
        with lock, open(sys.argv[2], "a") as f:
            f.write(json.dumps({"model": req.get("model"), "system": system, "user": user, "raw": json.dumps(req)}) + "\n")
        prompt = user.split("\n\n[Recalled Memory]")[0]
        results = [str(m["content"]) for m in req["messages"][at:] if m["role"] == "tool"]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if "HANG" in prompt:
            try:
                for i in range(1200):
                    self.send({"content": f"tick{i} "})
                    time.sleep(0.05)
            except OSError:
                self.note("upstream-closed-by-abort")
            return
        calls = json.loads(prompt[len("CALLS "):]) if prompt.startswith("CALLS ") else []
        if len(results) < len(calls):
            name, args = calls[len(results)]
            tag = re.search(r"\[REDACTED:[^\]]+\]", "\n".join(results))
            args = json.dumps(args).replace("$PLACEHOLDER", tag.group() if tag else "$PLACEHOLDER")
            call = {"name": name, "arguments": args}
            self.send({"tool_calls": [{"index": 0, "id": f"call_{len(results)}", "type": "function", "function": call}]}, "tool_calls")
        elif calls:
            self.send({"content": "results: " + "\n---\n".join(results)})
            self.send({}, "stop")
        elif "REMOTE" in prompt and last["role"] != "tool":
            call = {"name": "read_file", "arguments": json.dumps({"path": prompt.split()[-1]})}
            self.send({"tool_calls": [{"index": 0, "id": "call_e2e", "type": "function", "function": call}]}, "tool_calls")
        else:
            words = ["remote says: ", str(last["content"])] if last["role"] == "tool" else ["Hello ", "from ", "the stub"]
            for w in words:
                self.send({"content": w})
                time.sleep(0.02)
            self.send({}, "stop")
        self.wfile.write(b'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3}}\n\ndata: [DONE]\n\n')

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Stub)
with open(sys.argv[1] + ".tmp", "w") as f: f.write(str(srv.server_address[1]))
os.rename(sys.argv[1] + ".tmp", sys.argv[1])
srv.serve_forever()
PY
( hermetic python3 -u "$TMP/stub.py" "$TMP/stub.port" "$TMP/requests.jsonl" ) >"$TMP/stub.log" 2>&1 &
STUB_PID=$!
within 5000 test -s "$TMP/stub.port" || die "LLM stub did not start"

STUB_URL="http://127.0.0.1:$(cat "$TMP/stub.port")"

# ---- scripted agents ----

# An ACP agent with one setting. Every answer reports its pid and that setting; HANG never answers.
cat >"$NODE_ROOT/acp_agent.py" <<'PY'
import json, os, sys

thought = "low"
def say(msg): print(json.dumps({"jsonrpc": "2.0", **msg}), flush=True)
def options():
    values = [{"value": v, "name": v.title()} for v in ("low", "high")]
    return [{"id": "thought_level", "name": "Thinking", "category": "thought_level", "type": "select", "currentValue": thought, "options": values}]
def chunk(text):
    update = {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}
    say({"method": "session/update", "params": {"sessionId": "acp-e2e", "update": update}})

for line in sys.stdin:
    with open("acp.log", "a") as log: log.write(line)
    req = json.loads(line)
    method, params = req.get("method"), req.get("params", {})
    if "id" not in req or method is None: continue
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {"loadSession": False}}
    elif method == "session/new":
        result = {"sessionId": "acp-e2e", "configOptions": options()}
    elif method == "session/set_config_option":
        thought = params["value"]
        result = {"configOptions": options()}
    elif method == "session/prompt":
        chunk(f"pid={os.getpid()} ")
        if "HANG" in json.dumps(params["prompt"]): continue
        chunk(f"cwd={os.getcwd()} thought={thought}")
        result = {"stopReason": "end_turn"}
    else:
        say({"id": req["id"], "error": {"code": -32601, "message": f"no {method}"}})
        continue
    say({"id": req["id"], "result": result})
PY

# An MCP server whose only tool asks the user for a color and returns the client's answer.
cat >"$TMP/mcp_ask.py" <<'PY'
import json, sys

def say(msg): print(json.dumps({"jsonrpc": "2.0", **msg}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    method = req.get("method")
    if "id" not in req: continue
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "ask", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "pick_color", "description": "Asks for a color", "inputSchema": {"type": "object", "properties": {}}}]}
    elif method == "tools/call":
        schema = {"type": "object", "properties": {"color": {"type": "string", "enum": ["red", "teal"]}}, "required": ["color"]}
        say({"id": "elicit-1", "method": "elicitation/create", "params": {"message": "Pick a color", "requestedSchema": schema}})
        answer = next(m for m in map(json.loads, sys.stdin) if m.get("id") == "elicit-1")["result"]
        text = f"action={answer['action']} color={answer.get('content', {}).get('color')}"
        result = {"content": [{"type": "text", "text": text}]}
    else:
        say({"id": req["id"], "error": {"code": -32601, "message": f"no {method}"}})
        continue
    say({"id": req["id"], "result": result})
PY
printf '{"mcpServers":{"e2e":{"command":"python3","args":["%s"]}}}\n' "$TMP/mcp_ask.py" >"$TMP/mcp.json"

cat >"$TMP/config.toml" <<TOML
[models]
default = "e2e/stub-model"

[models.providers.e2e]
kind = "openai"
base_url = "$STUB_URL/v1"
api_key = "e2e-not-a-real-key"

[harnesses.e2e-acp]
driver = "acp"
command = "python3"
args = ["acp_agent.py"]
location = "remote"
TOML

# ---- 1. CLI ----

section 1 "CLI smoke"
cli() { # EXPECTED-TEXT ARGS...
  local want="$1" out; shift
  if out="$( (hermetic "$FALQ" "$@") 2>&1 )" && [[ "$out" == *"$want"* ]]; then
    pass "falq $* exits 0 and prints '$want'"
  else
    fail "falq $* (wanted exit 0 and '$want'): ${out:0:300}"
  fi
}
mkdir -p "$WORK/.falq/skills/e2e-skill"
printf -- '---\nname: e2e-skill\ndescription: Seeded by the e2e harness\n---\nbody\n' >"$WORK/.falq/skills/e2e-skill/SKILL.md"
cli "agent.default_model = e2e/stub-model" config
cli "driver=claude-stream-json" harnesses
cli "e2e-skill" skills
cli "result: ok" doctor

# ---- 2. auth ----

section 2 "auth enforcement"
# Port 0 lets the kernel pick a free port and hold it, so nothing can take it before falq binds.
( hermetic "$FALQ" serve 0 ) >"$TMP/serve.log" 2>&1 &
SERVE_PID=$!
listening_port() { PORT="$(sed -n 's/.*falq server listening on port \([0-9]*\).*/\1/p' "$TMP/serve.log")"; [[ -n "$PORT" ]] || gone "$SERVE_PID"; }
within 10000 listening_port || true
[[ -n "$PORT" ]] || die "falq serve did not start"
BASE="http://127.0.0.1:$PORT"
healthy() { http GET /api/v1/health; [[ "$STATUS" == "200" ]]; }
within 5000 healthy || die "falq serve is not healthy on $BASE"

TOKEN=""
expect_status "GET /api/v1/health without a token" 200 GET /api/v1/health
expect_status "GET /api/v1/threads without a token" 401 GET /api/v1/threads
TOKEN="wrong-key"
expect_status "GET /api/v1/threads with a wrong key" 401 GET /api/v1/threads
TOKEN="$ACCESS_KEY"
expect_status "GET /api/v1/threads with the access key" 200 GET /api/v1/threads

# ---- 3. threads and SSE ----

section 3 "thread CRUD, live turn, SSE replay, abort"
check "POST /api/v1/threads creates e2e-chat" make_thread e2e-chat local
http GET /api/v1/threads/e2e-chat
expect_json "GET /api/v1/threads/{id} returns it" 'd["found"] and d["thread"]["id"]=="e2e-chat" and d["thread"]["title"]=="E2E e2e-chat"'

sse_open live e2e-chat || true
check "GET /api/v1/threads/{id}/stream is 200 text/event-stream" sse_ok live

http POST /api/v1/threads/e2e-chat/send '{"prompt":"say hello","op_id":"op-hello"}'
expect_json "POST /send queues a turn" 'd["ok"] and d["phase"]=="queued"'
check "turn settles as done over SSE" within 10000 sse_settled live done
check "SSE carried live text_delta frames" sse_has live text_delta
check "SSE carried turn_finished" sse_has live turn_finished
http GET /api/v1/threads/e2e-chat
expect_json "the assistant reply is stored" 'any(e["author"]=="assistant" and e["text"]=="Hello from the stub" for e in d["events"])'
check "the turn reached only the local stub" grep -q "^request /v1/chat/completions model=stub-model stream=True auth=Bearer e2e-not-a-real-key" "$TMP/stub.log"

http POST /api/v1/threads/e2e-chat/send '{"prompt":"say hello","op_id":"op-hello"}'
expect_json "resending the same op_id is deduplicated" 'd["deduplicated"] and d["text"]=="Hello from the stub"'

LAST="$(sse_ids live | tail -n1)" EPOCH="$(sse_epoch live)"
[[ -n "$LAST" && -n "$EPOCH" ]] || die "live stream had no event ids or epoch"
SINCE=$((LAST / 2))
sse_open replay e2e-chat "Last-Event-ID: $SINCE" "X-Falq-Epoch: $EPOCH" || true
replayed() { sse_ok replay && within 5000 sse_reached replay "$LAST" && diff <(seq $((SINCE + 1)) "$LAST") <(sse_ids replay) >/dev/null; }
check "Last-Event-ID $SINCE replays exactly events $((SINCE + 1))..$LAST" replayed
sse_open stale e2e-chat "Last-Event-ID: $SINCE" "X-Falq-Epoch: falq-stale" || true
check "a stale epoch gets epoch_reset" within 5000 sse_has stale epoch_reset

make_thread e2e-abort local || true
sse_open abort e2e-abort || true
http POST /api/v1/threads/e2e-abort/send '{"prompt":"HANG until aborted","op_id":"op-hang"}'
check "a long turn is streaming" within 10000 sse_has abort text_delta
http POST /api/v1/threads/e2e-abort/abort
expect_json "POST /abort is accepted" 'd["ok"]'
check "the aborted turn settles as cancelled" within 5000 sse_settled abort cancelled
check "abort closes the provider connection" within 5000 grep -q "^upstream-closed-by-abort" "$TMP/stub.log"

# ---- 3b. tools, secrets, config, MCP, prompt and memory ----

section 3b "guarded fuzzy edit, undo and generated files"
make_thread e2e-edit local || true
printf 'def greet(name):\n    if name:\n        return "hello " + name\n    return "nobody"\n' >"$WORK/greet.py"
cp "$WORK/greet.py" "$TMP/greet.before"
# The model gets the indentation wrong, so only the fuzzy match can place the edit.
check "a turn with a mis-indented edit_file settles" run_turn edit e2e-edit \
  'CALLS [["edit_file", {"path": "greet.py", "old_str": "if name:\n  return \"hello \" + name", "new_str": "if name:\n  return \"howdy \" + name"}]]'
check "the fuzzy edit reached the file" grep -q '^        return "howdy " + name$' "$WORK/greet.py"
http POST "/api/v1/checkpoints/$TURN_ID/undo"
expect_json "POST /checkpoints/{turn_id}/undo restores one file" 'd["ok"] and d["restored_files"]==1'
check "undo restored the original bytes" cmp -s "$WORK/greet.py" "$TMP/greet.before"

printf '// Code generated by e2e. DO NOT EDIT.\npackage e2e\n\nconst V = 1\n' >"$WORK/gen.go"
cp "$WORK/gen.go" "$TMP/gen.before"
run_turn gen e2e-edit 'CALLS [["edit_file", {"path": "gen.go", "old_str": "const V = 1", "new_str": "const V = 2"}]]' || true
check "edit_file refuses a generated file" reply_has "Set allow_generated to true"
check "the generated file is untouched" cmp -s "$WORK/gen.go" "$TMP/gen.before"
run_turn gen_ok e2e-edit 'CALLS [["edit_file", {"path": "gen.go", "old_str": "const V = 1", "new_str": "const V = 2", "allow_generated": true}]]' || true
check "allow_generated: true edits it" grep -qx 'const V = 2' "$WORK/gen.go"

section 3c "web_fetch SSRF guard"
make_thread e2e-ssrf local || true
# The server itself may dial private addresses here (it reaches the stub), but the model's URLs may not.
check "a turn fetching a loopback URL settles" run_turn ssrf e2e-ssrf "CALLS [[\"web_fetch\", {\"url\": \"$STUB_URL/ssrf-probe\"}]]"
check "web_fetch refuses 127.0.0.1 despite FALQ_ALLOW_PRIVATE_IPS=1" reply_has "is a private or loopback address"
never_fetched() { ! grep -q 'ssrf-probe' "$TMP/stub.log"; }
check "the loopback URL was never dialed" never_fetched

section 3d "secret redaction"
SECRET="sk-e2e-super-secret-token-1234567890"
printf 'API_KEY=%s\nMODE=dev\n' "$SECRET" >"$WORK/secret.txt"
cp "$WORK/secret.txt" "$TMP/secret.before"
make_thread e2e-secret local || true
check "a turn that reads a secret settles" run_turn secret e2e-secret 'CALLS [
  ["bash", {"command": "cat secret.txt"}],
  ["read_file", {"path": "secret.txt"}],
  ["edit_file", {"path": "secret.txt", "old_str": "MODE=dev", "new_str": "MODE=prod\nBACKUP=$PLACEHOLDER"}],
  ["write_file", {"path": "secret.txt", "content": "API_KEY=$PLACEHOLDER\nMODE=prod\n"}]]'
count_is() { [[ "$(grep -oF -- "$2" <<<"$3" | wc -l)" == "$1" ]]; }
check "the stored reply has the placeholder from both bash and read_file" count_is 2 "API_KEY=[REDACTED:openai_key:" "$REPLY"
no_secret() { ! grep -qF "$SECRET" "$1"; }
http GET /api/v1/threads/e2e-secret
check "the stored thread never holds the raw secret" no_secret "$TMP/body"
SSE_OUT="$(sse_text secret chunk tool_output_delta)" SSE_TEXT="$(sse_text secret text text_delta)"
check "live bash output is redacted over SSE" count_is 1 "API_KEY=[REDACTED:openai_key:" "$SSE_OUT"
check "live text is redacted over SSE" count_is 2 "API_KEY=[REDACTED:openai_key:" "$SSE_TEXT"
sse_clean() { no_secret "$TMP/secret.sse" && [[ "$SSE_OUT$SSE_TEXT" != *"$SECRET"* ]]; }
check "the SSE stream never carries the raw secret" sse_clean
check "the model provider never receives the raw secret" no_secret "$TMP/requests.jsonl"
check "edit_file and write_file refuse to write the placeholder back" count_is 2 "holds a real secret that was redacted" "$REPLY"
check "the real secret is still on disk" cmp -s "$WORK/secret.txt" "$TMP/secret.before"

section 3e "live config reload"
http POST /api/v1/config/reload
expect_json "POST /api/v1/config/reload accepts the unchanged config" 'd["ok"]'
PROVIDERS="$(json_get 'd["providers"]' 2>/dev/null)" || PROVIDERS=-1
cat >>"$TMP/config.toml" <<TOML

[models.providers.e2e-added]
kind = "openai"
base_url = "$STUB_URL/v1"
api_key = "e2e-added-key"
TOML
http POST /api/v1/config/reload
expect_json "a reload counts the added provider" "d['ok'] and d['providers']==$PROVIDERS+1"
make_thread e2e-reload local || true
check "a turn on the added provider settles" run_turn reload e2e-reload "use the added provider" '{"model":"e2e-added/added-model"}'
check "it used the added provider's model and key" grep -q "model=added-model stream=True auth=Bearer e2e-added-key" "$TMP/stub.log"

section 3f "MCP elicitation"
mcp_ready() { http GET /api/v1/mcp/tools; [[ "$BODY" == *pick_color* ]]; }
check "the stdio MCP server's tool is listed" within 10000 mcp_ready
make_thread e2e-mcp local || true
begin_turn mcp e2e-mcp 'CALLS [["mcp__e2e__pick_color", {}]]'
check "elicitation/create becomes question_requested over SSE" within 10000 sse_has mcp question_requested
CALL_ID="$(sse_text mcp call_id question_requested)"
check "the question carries the server's message" test "$(sse_text mcp question question_requested)" = "[e2e] Pick a color"
http POST /api/v1/threads/e2e-mcp/answer "{\"call_id\":\"$CALL_ID\",\"answer\":\"teal\"}"
expect_json "POST /answer is accepted" 'd["ok"]'
check "the turn settles after the answer" end_turn mcp e2e-mcp
check "the MCP server got the answer" reply_has "action=accept color=teal"

section 3g "live AGENTS.md invalidation"
echo "RULE-V1" >"$WORK/AGENTS.md"
http POST /api/v1/projects "{\"id\":\"e2e-project\",\"name\":\"e2e\",\"cwd\":\"$WORK\",\"machine_id\":\"local\",\"setup_script\":\"\",\"created_at\":1,\"updated_at\":1}"
expect_json "POST /api/v1/projects registers the workspace" 'd["ok"]'
make_thread e2e-rules local || true
RULE_TURN=0
# Each try is a turn of its own. The time limit stays far below the cache's 30 s maximum age, so only the
# watcher can make an edit show up in time.
next_turn_sees() {
  RULE_TURN=$((RULE_TURN + 1))
  run_turn "rules$RULE_TURN" e2e-rules "which rule applies $RULE_TURN?" && asked "which rule applies $RULE_TURN?" "'$1' in r['system'] and '$2' not in r['system']"
}
check "the system prompt has RULE-V1" within 10000 next_turn_sees RULE-V1 RULE-V2
echo "RULE-V2" >"$WORK/AGENTS.md"
check "after an edit a new turn sees RULE-V2 only" within 10000 next_turn_sees RULE-V2 RULE-V1

section 3h "archival recall and prefix-cache stability"
make_thread e2e-memory local || true
check "a turn before the memory exists settles" run_turn memory1 e2e-memory "zebrafruit question one"
FACT="The zebrafruit codename is KIWI-$RUN_ID"
http POST /api/v1/memory/archive "{\"id\":\"mem-e2e\",\"tags\":\"e2e\",\"content\":\"$FACT\",\"created_at\":1}"
expect_json "POST /api/v1/memory/archive stores a memory" 'd["ok"]'
http POST /api/v1/memory/search '{"query":"zebrafruit codename"}'
expect_json "POST /api/v1/memory/search finds it" "any(m['id']=='mem-e2e' and m['content']=='$FACT' for m in d['items'])"
check "a turn that should recall it settles" run_turn memory2 e2e-memory "zebrafruit question two: which codename?"
check "the memory arrives in the current user message" asked "zebrafruit question two" "'$FACT' in r['user']"
check "the memory is not in the system prompt" asked "zebrafruit question two" "'$FACT' not in r['system']"
same_prefix() { local a b; a="$(system_prompt_of "zebrafruit question one")" b="$(system_prompt_of "zebrafruit question two")"; [[ -n "$a" && "$a" == "$b" ]]; }
check "the system prompt is byte-identical in both turns" same_prefix

# ---- 4. reverse tunnel ----

section 4 "multi-VPS reverse tunnel"
http POST /api/v1/machines/token '{"subject":"e2e-node","scope":"node","ttl_sec":600}'
expect_json "POST /api/v1/machines/token mints a node token" 'd["ok"] and d["token"].count(".")==2'
NODE_TOKEN="$(json_get 'd["token"]')"
TOKEN="$NODE_TOKEN"
expect_status "a node token cannot use the user API" 401 GET /api/v1/threads
TOKEN="$ACCESS_KEY"

# Only the node runs in $NODE_ROOT, so a relative marker.txt resolves there and not on the server.
echo "marker-$RUN_ID" >"$NODE_ROOT/marker.txt"
( RUN_DIR="$NODE_ROOT" hermetic "$NODE" --connect "ws://127.0.0.1:$PORT" e2e-node "$NODE_TOKEN" ) >"$TMP/node.log" 2>&1 &
NODE_PID=$!
check "e2e-node comes online within 10 s" within 10000 machine_is online

listeners() { ss -H -ltnup 2>/dev/null | grep -c "pid=$1," || true; }
# The server must show up, or the probe itself is blind and the node's zero means nothing.
check "socket probe sees falq serve listening" test "$(listeners "$SERVE_PID")" -ge 1
check "falq-node has 0 listening ports" test "$(alive "$NODE_PID" && listeners "$NODE_PID")" = 0

make_thread e2e-remote e2e-node || true
sse_open remote e2e-remote || true
http POST /api/v1/threads/e2e-remote/send "{\"prompt\":\"REMOTE marker.txt\",\"op_id\":\"op-remote\"}"
check "a turn on the remote thread settles" within 10000 sse_settled remote done
http GET /api/v1/threads/e2e-remote
expect_json "its read_file ran on the node, through the tunnel" "any('marker-$RUN_ID' in e['text'] for e in d['events'] if e['author']=='assistant')"

echo "TOP-SECRET-OUTSIDE-$RUN_ID" >"$TMP/outside-secret.txt"
make_thread e2e-remote-esc e2e-node || true
sse_open remote_esc e2e-remote-esc || true
http POST /api/v1/threads/e2e-remote-esc/send "{\"prompt\":\"REMOTE ../outside-secret.txt\",\"op_id\":\"op-remote-escape\"}"
check "remote escape attempt settles cleanly" within 10000 sse_settled remote_esc done
http GET /api/v1/threads/e2e-remote-esc
expect_json "FALQ_NODE_ROOT confines remote read_file over the tunnel" "not any('TOP-SECRET-OUTSIDE-$RUN_ID' in e['text'] for e in d['events'] if e['author']=='assistant')"

make_thread e2e-acp e2e-node "$NODE_ROOT" || true
ACP_FIELDS='{"harness":"e2e-acp","config_overrides":{"thought_level":"high"}}'
acp_says() { sed -n "s/.*$1=\([^ ]*\).*/\1/p" <<<"$REPLY"; }
acp_heard() { grep -c "\"method\": *\"$1\"" "$NODE_ROOT/acp.log" || true; }
check "a turn in a remote ACP agent settles" run_turn acp1 e2e-acp "remote acp turn one" "$ACP_FIELDS"
ACP_PID="$(acp_says pid)"
check "the agent runs on the node, in the thread's directory" test "$(acp_says cwd)" = "$NODE_ROOT"
acp_child_of_node() { [[ -n "$ACP_PID" && "$(ps -o ppid= -p "$ACP_PID" | tr -d ' ')" == "$NODE_PID" ]]; }
check "the agent is a child process of falq-node" acp_child_of_node
check "the ACP handshake crossed the tunnel" test "$(acp_heard initialize) $(acp_heard session/new)" = "1 1"
check "its answer streamed as text_delta" test "$(sse_text acp1 text text_delta)" = "$REPLY"
check "config_overrides reached the agent" test "$(acp_heard session/set_config_option) $(acp_says thought)" = "1 high"
http GET /api/v1/threads/e2e-acp/session
expect_json "GET /threads/{id}/session shows the live ACP snapshot" 'd["machine_id"]=="e2e-node" and d["harness"]=="e2e-acp" and [(s["session_id"], json.loads(s["config_options_json"])[0]["current_value"]) for s in d["acp_sessions"]]==[("acp-e2e","high")]'
check "a second turn on the thread settles" run_turn acp2 e2e-acp "remote acp turn two" "$ACP_FIELDS"
check "it reuses the warm agent process" test -n "$ACP_PID" -a "$(acp_says pid)" = "$ACP_PID"
check "without a second handshake" test "$(acp_heard initialize) $(acp_heard session/new) $(acp_heard session/prompt)" = "1 1 2"
begin_turn acp3 e2e-acp "HANG while the node dies" "$ACP_FIELDS"
# The stream replays both earlier answers, each with one pid.
third_answer_started() { [[ "$(sse_text acp3 text text_delta | grep -o 'pid=' | wc -l)" == 3 ]]; }
check "a third turn is streaming when the node dies" within 10000 third_answer_started

kill -KILL "$NODE_PID" 2>/dev/null || true
wait "$NODE_PID" 2>/dev/null || true
check "e2e-node goes offline within 5 s of being killed" within 5000 machine_is offline
check "the interrupted ACP turn settles as failed" within 10000 sse_settled acp3 failed "$TURN_ID"
check "the remote ACP agent exits with its node" within 5000 gone "${ACP_PID:-self}"

# ---- 4b. webhooks ----

section 4b "inbound HMAC webhooks and secret redaction"
http POST /api/v1/webhooks '{"id":"wh-e2e","name":"e2e","secret":"whsec-e2e-top-secret","thread_id":"e2e-chat","prompt_template":"hook:{{body}}","enabled":true}'
expect_json "POST /api/v1/webhooks registers a webhook" 'd["ok"]'
http GET /api/v1/webhooks
expect_json "GET /api/v1/webhooks redacts plaintext secret" "not any('whsec-e2e-top-secret' in str(w) for w in d['webhooks'])"
WH_BODY='{"event":"ping"}'
WH_SIG="$(python3 -c 'import hmac,hashlib,sys; print("sha256="+hmac.new(b"whsec-e2e-top-secret", sys.argv[1].encode(), hashlib.sha256).hexdigest())' "$WH_BODY")"
TOKEN=""
http POST /api/v1/webhooks/wh-e2e "$WH_BODY" "X-Hub-Signature-256: sha256=deadbeef"
check "inbound webhook with bad HMAC is rejected with 401" test "$STATUS" = "401"
http POST /api/v1/webhooks/wh-e2e "$WH_BODY" "X-Hub-Signature-256: $WH_SIG"
check "inbound webhook with valid HMAC succeeds without bearer token" test "$STATUS" = "200"
TOKEN="$ACCESS_KEY"

# ---- 5. shutdown ----

section 5 "graceful shutdown"
# A live shell and open SSE streams are what a shutdown has to clean up.
# The MCP server is already a child, so the terminal has to be a new one.
serve_children() { cat "/proc/$SERVE_PID/task/"*/children 2>/dev/null | wc -w; }
CHILDREN="$(serve_children)"
http POST /api/v1/terminals/open "{\"id\":\"e2e-term\",\"cwd\":\"$WORK\"}"
has_new_child() { (( $(serve_children) > CHILDREN )); }
check "falq serve owns a live terminal child" within 3000 has_new_child

T0="$(now_ms)"
kill -TERM "$SERVE_PID"
if within 3000 gone "$SERVE_PID"; then
  rc=0; wait "$SERVE_PID" || rc=$?
  pass "falq serve stopped $(( $(now_ms) - T0 )) ms after SIGTERM (limit 3000)"
  check "falq serve exited 0" test "$rc" -eq 0
else
  fail "falq serve still running 3 s after SIGTERM"
fi

no_orphans() { [[ "$(our_pids)" == "$STUB_PID" ]]; }
if within 1000 no_orphans; then
  pass "0 orphan falq, falq-node or child processes"
else
  fail "orphan processes: $(our_pids | grep -vx "$STUB_PID" | xargs -r ps -o pid=,ppid=,args= -p | tr '\n' ';')"
fi

echo "==> E2E: $PASSED passed, $FAILED failed"
(( FAILED == 0 ))
