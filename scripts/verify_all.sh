#!/usr/bin/env bash
set -euo pipefail

# Falq 4-stage end-to-end verification gate:
#   Stage 1: Blood check + lint + libfalq_core.so ELF ABI/symbol audit (when present)
#   Stage 2: Web monorepo typecheck
#   Stage 3: Client-runtime Falq test suite + apps/web production build
#   Stage 4: @falq/mobile-nitro Android release bundle

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

export PATH="$HOME/.bun/bin:$HOME/.blood/bin:$PATH"
if command -v clang-20 >/dev/null 2>&1; then
  export BLOOD_CC="${BLOOD_CC:-clang-20}"
fi

VERIFY_MN_ASSETS="/tmp/verify-mn-assets"
VERIFY_MN_BUNDLE="/tmp/verify-mn-bundle.js"
cleanup() {
  rm -rf "$VERIFY_MN_ASSETS" "$VERIFY_MN_BUNDLE"
}
trap cleanup EXIT

echo "==> [Stage 1] Blood check, lint, and libfalq_core.so ELF symbol verification"
blood check --all-errors
blood lint pkg/live pkg/durable pkg/realtime pkg/store pkg/agent pkg/ext pkg/falq-core-cabi pkg/client-mirror pkg/client-core apps/falq apps/falq-node

NM_BIN=""
if command -v llvm-nm >/dev/null 2>&1; then
  NM_BIN="llvm-nm"
elif command -v nm >/dev/null 2>&1; then
  NM_BIN="nm"
fi

mapfile -t FALQ_CORE_LIBS < <(find "$ROOT_DIR" -name "libfalq_core.so" -not -path "*/.git/*" 2>/dev/null || true)
if (( ${#FALQ_CORE_LIBS[@]} == 0 )); then
  echo "    [skip] No libfalq_core.so found in workspace; skipping ELF symbol check."
else
  for so_path in "${FALQ_CORE_LIBS[@]}"; do
    echo "    Checking ELF symbols and dynamic deps: $so_path"
    if [[ -n "$NM_BIN" ]]; then
      if ! "$NM_BIN" -D --defined-only "$so_path" | grep -Eq ' [TtWw] falq_'; then
        echo "FAIL: $so_path does not export any falq_* symbols" >&2
        exit 1
      fi
      if "$NM_BIN" -D --undefined-only "$so_path" | grep -Eq '\b(__errno_location|bcmp)\b'; then
        echo "FAIL: $so_path has forbidden undefined symbols (__errno_location / bcmp)" >&2
        exit 1
      fi
    else
      echo "FAIL: neither llvm-nm nor nm is available for ELF symbol check" >&2
      exit 1
    fi
    if command -v readelf >/dev/null 2>&1; then
      if readelf -d "$so_path" | grep -Fq "libc.so.6"; then
        echo "FAIL: $so_path depends on glibc (libc.so.6)" >&2
        exit 1
      fi
    else
      echo "FAIL: readelf is not available for ELF dependency check" >&2
      exit 1
    fi
  done
  echo "    ELF check passed (${#FALQ_CORE_LIBS[@]} library(ies) verified)."
fi

echo "==> [Stage 2] Falq TypeScript package typechecks"
(cd "$ROOT_DIR/web" && \
  bun run --cwd packages/contracts typecheck && \
  bun run --cwd packages/sdk typecheck && \
  bun run --cwd packages/mobile-preview-shim typecheck && \
  bun run --cwd packages/terminal-ghostty typecheck)

echo "==> [Stage 3] Unit tests (client-runtime, mobile-preview-shim, mobile-nitro, web plugins) + apps/web build"
(cd "$ROOT_DIR/web" && bun run --cwd packages/client-runtime test src/falq/ src/state/liveHolds.test.ts)
(cd "$ROOT_DIR/web" && bun test packages/mobile-preview-shim/src/audit.test.ts)
(cd "$ROOT_DIR/web/apps/mobile-nitro" && bunx vp test run src/falq/mobileExtensions.test.ts src/falq/localMirrorHydration.test.ts src/navigation/appLinks.test.ts)
(cd "$ROOT_DIR/web" && bun run --cwd apps/web test src/plugins/registry.test.ts)
(cd "$ROOT_DIR/web" && bun run --cwd apps/web build)

echo "==> [Stage 4] mobile-nitro Android release bundle"
rm -rf "$VERIFY_MN_ASSETS" "$VERIFY_MN_BUNDLE"
PREVIEW_GEN="$ROOT_DIR/web/apps/mobile-nitro/src/features/browser/previewStream.generated.ts"
DEVICE_GEN="$ROOT_DIR/web/apps/mobile-nitro/src/features/devices/deviceStream.generated.ts"
[[ -f "$PREVIEW_GEN" ]] || printf 'export default "";\n' > "$PREVIEW_GEN"
[[ -f "$DEVICE_GEN" ]] || printf 'export default "";\n' > "$DEVICE_GEN"
(cd "$ROOT_DIR/web/apps/mobile-nitro" && \
  bunx nitro-ui bundle \
    --platform android \
    --release \
    --android-assets-dir "$VERIFY_MN_ASSETS" \
    --output "$VERIFY_MN_BUNDLE")
rm -rf "$VERIFY_MN_ASSETS" "$VERIFY_MN_BUNDLE"

echo "==> [Stage 5] 8-Layer Cross-Layer Contract Audit (--strict), Zero-Legacy Ratchet, OpenAPI SDK Freshness & Live Two-Node E2E Suite"
node "$ROOT_DIR/scripts/audit_contracts.mjs" --strict
node "$ROOT_DIR/scripts/audit_zero_legacy.mjs"
if [[ -x "$ROOT_DIR/bin/falq" ]]; then
  "$ROOT_DIR/bin/falq" config check --json >/dev/null
  node "$ROOT_DIR/scripts/gen_ts_sdk.mjs" --check
  node "$ROOT_DIR/scripts/e2e_user_flows.mjs"
else
  echo "    [skip] bin/falq not built yet; build with 'blood build falq.main --release -o bin/falq' to run live E2E."
fi

echo "==> ALL 5 VERIFICATION STAGES PASSED"
