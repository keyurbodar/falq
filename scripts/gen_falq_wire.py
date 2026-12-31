#!/usr/bin/env python3
"""Generate `crates/falq-wire/src/generated.rs` from `crates/falq-wire/contracts-ir.json`."""

import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
IR_PATH = ROOT / "crates/falq-wire/contracts-ir.json"
OUT_PATH = ROOT / "crates/falq-wire/src/generated.rs"


def main() -> None:
    ir = json.loads(IR_PATH.read_text())
    src_commit = ir["sourceCommit"]
    ws_count = ir["wsRpcCount"]
    http_count = ir["httpEndpointCount"]
    ws_rpcs = ir["wsRpcs"]

    streams = sorted(tag for tag, r in ws_rpcs.items() if r.get("isStream"))

    lines = [
        "//! AUTO-GENERATED from `crates/falq-wire/contracts-ir.json` (pristine T3 Code `packages/contracts`).",
        "//! Do not hand-edit — regenerate via `bun packages/contracts/scripts/export-contracts.ts && python3 scripts/gen_falq_wire.py`.",
        "",
        f"pub const SOURCE_COMMIT: &str = {json.dumps(src_commit)};",
        f"pub const WS_RPC_COUNT: usize = {ws_count};",
        f"pub const HTTP_ENDPOINT_COUNT: usize = {http_count};",
        "",
        "/// Returns `true` iff `tag` is a streaming RPC in `@t3tools/contracts` `WsRpcGroup`.",
        "#[must_use]",
        "pub fn is_ws_stream(tag: &str) -> bool {",
        "    matches!(",
        "        tag,",
    ]
    for i, s in enumerate(streams):
        prefix = "        " if i == 0 else "        | "
        lines.append(f"{prefix}{json.dumps(s)}")
    lines += [
        "    )",
        "}",
        "",
        "/// Returns the primary domain-specific Effect v4 `_tag` error name for any of the 285 WS RPCs.",
        "#[must_use]",
        "pub fn primary_error_tag(tag: &str) -> &'static str {",
        "    match tag {",
    ]
    for tag in sorted(ws_rpcs.keys()):
        tags = [t for t in ws_rpcs[tag].get("errorTags", []) if t != "EnvironmentAuthorizationError"]
        primary = tags[0] if tags else "ServerRpcError"
        lines.append(f"        {json.dumps(tag)} => {json.dumps(primary)},")
    lines += [
        '        _ => "ServerRpcError",',
        "    }",
        "}",
        "",
        "/// Returns all Effect v4 `_tag` error names accepted by `@t3tools/contracts` for `tag`.",
        "#[must_use]",
        "pub fn ws_error_tags(tag: &str) -> &'static [&'static str] {",
        "    match tag {",
    ]
    for tag in sorted(ws_rpcs.keys()):
        tags = ws_rpcs[tag].get("errorTags", [])
        arr = ", ".join(json.dumps(t) for t in tags)
        lines.append(f"        {json.dumps(tag)} => &[{arr}],")
    lines += [
        "        _ => &[],",
        "    }",
        "}",
        "",
    ]

    OUT_PATH.write_text("\n".join(lines))
    print(f"Generated {OUT_PATH} ({len(streams)} stream RPCs, {len(ws_rpcs)} total WS RPCs)")


if __name__ == "__main__":
    main()
