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

make_thread() { # ID MACHINE
  http POST /api/v1/threads "{\"id\":\"$1\",\"title\":\"E2E $1\",\"cwd\":\"$WORK\",\"model\":\"\",\"harness\":\"adk\",\"machine_id\":\"$2\",\"interaction_mode\":\"default\",\"runtime_mode\":\"full-access\",\"status\":\"idle\",\"brief\":\"\",\"provider_session_ids_json\":\"{}\",\"created_at\":1,\"updated_at\":1}"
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
sse_settled() { python3 - "$TMP/$1.sse" "$2" <<'PY'
import json, sys
event = ""
for line in open(sys.argv[1], encoding="utf-8"):
    if line.startswith("event:"): event = line[6:].strip()
    elif line.startswith("data:") and event == "turn_settled":
        sys.exit(json.loads(line[5:])["phase"] != sys.argv[2])
sys.exit(1)
PY
}

# ---- fake OpenAI-compatible provider ----

# The last user message picks the script: HANG streams until the client goes away, REMOTE <path>
# asks for a read_file call and then echoes its result, and anything else gets a short streamed answer.
cat >"$TMP/stub.py" <<'PY'
import http.server, json, os, sys, time

class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def note(self, line): print(line, flush=True)
    def send(self, delta, finish=None):
        chunk = {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
        self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.flush()
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.note(f"request {self.path} model={req.get('model')} stream={req.get('stream')} auth={self.headers.get('Authorization')}")
        last = req["messages"][-1]
        prompt = str([m["content"] for m in req["messages"] if m["role"] == "user"][-1])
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
        if "REMOTE" in prompt and last["role"] != "tool":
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
( hermetic python3 -u "$TMP/stub.py" "$TMP/stub.port" ) >"$TMP/stub.log" 2>&1 &
STUB_PID=$!
within 5000 test -s "$TMP/stub.port" || die "LLM stub did not start"

cat >"$TMP/config.toml" <<TOML
[models]
default = "e2e/stub-model"

[models.providers.e2e]
kind = "openai"
base_url = "http://127.0.0.1:$(cat "$TMP/stub.port")/v1"
api_key = "e2e-not-a-real-key"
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

kill -KILL "$NODE_PID" 2>/dev/null || true
wait "$NODE_PID" 2>/dev/null || true
check "e2e-node goes offline within 5 s of being killed" within 5000 machine_is offline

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
http POST /api/v1/terminals/open "{\"id\":\"e2e-term\",\"cwd\":\"$WORK\"}"
has_child() { [[ -n "$(cat "/proc/$SERVE_PID/task/"*/children 2>/dev/null)" ]]; }
check "falq serve owns a live terminal child" within 3000 has_child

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
