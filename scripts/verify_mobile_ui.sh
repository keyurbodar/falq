#!/usr/bin/env bash
set -euo pipefail

# Headless verification & Vulkan PNG render runner for pkg/ui-falq (falq mobile UI).
#
# Usage:
#   scripts/verify_mobile_ui.sh                           # check + lint + test + headless PNG render
#   scripts/verify_mobile_ui.sh --out /tmp/ui.png         # custom PNG output path
#   scripts/verify_mobile_ui.sh --frames 4                # custom frame count (default: 2)
#   scripts/verify_mobile_ui.sh --entry ui_falq.main      # custom Blood entry point
#   scripts/verify_mobile_ui.sh --skip-render             # check + lint + test only
#
# Environment overrides:
#   BLOOD_CC          Compiler wrapper (defaults to $HOME/.local/bin/wgpu-cc if executable)
#   BLOOD_TOOLCHAIN   Blood toolchain version override (e.g. 0.0.25)
#   VK_ICD_FILENAMES  Vulkan ICD JSON (defaults to Mesa Lavapipe /usr/share/vulkan/icd.d/lvp_icd.json)
#   UI_FALQ_PKG       Package directory (default: pkg/ui-falq)
#   UI_FALQ_ENTRY     Blood entry symbol for headless render (default: ui_falq.main)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

export PATH="$HOME/.blood/bin:$HOME/.local/bin:$PATH"

if [[ -z "${BLOOD_CC:-}" ]]; then
  if [[ -x "$HOME/.local/bin/wgpu-cc" ]]; then
    export BLOOD_CC="$HOME/.local/bin/wgpu-cc"
  elif command -v clang-20 >/dev/null 2>&1; then
    export BLOOD_CC="clang-20"
  fi
fi

if [[ -z "${VK_ICD_FILENAMES:-}" && -f /usr/share/vulkan/icd.d/lvp_icd.json ]]; then
  export VK_ICD_FILENAMES="/usr/share/vulkan/icd.d/lvp_icd.json"
fi

UI_PKG="${UI_FALQ_PKG:-pkg/ui-falq}"
UI_ENTRY="${UI_FALQ_ENTRY:-ui_falq.main}"
OUT_PNG="/tmp/falq-mobile-ui.png"
FRAMES="2"
SKIP_RENDER=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      OUT_PNG="${2:?--out requires a path}"
      shift 2
      ;;
    --frames)
      FRAMES="${2:?--frames requires an integer}"
      shift 2
      ;;
    --entry)
      UI_ENTRY="${2:?--entry requires an entry name}"
      shift 2
      ;;
    --toolchain)
      export BLOOD_TOOLCHAIN="${2:?--toolchain requires a version}"
      shift 2
      ;;
    --skip-render)
      SKIP_RENDER=1
      shift
      ;;
    -h|--help)
      sed -n '3,19p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown flag: $1" >&2
      exit 2
      ;;
  esac
done

echo "==> [Env] blood=$(command -v blood) ($(blood --version 2>&1 | head -n1))"
echo "==> [Env] BLOOD_CC=${BLOOD_CC:-<unset>} VK_ICD_FILENAMES=${VK_ICD_FILENAMES:-<unset>}"

if [[ ! -d "$UI_PKG" ]]; then
  echo "==> [Notice] $UI_PKG does not exist yet (pre-Slice 1)."
  echo "==> [Check] Verifying wgpu-native + Lavapipe harness prerequisites..."
  [[ -x "$HOME/.local/bin/wgpu-cc" ]] || { echo "FAIL: $HOME/.local/bin/wgpu-cc missing" >&2; exit 1; }
  [[ -f "$HOME/.local/wgpu-native/include/webgpu/webgpu.h" ]] || { echo "FAIL: wgpu-native headers missing" >&2; exit 1; }
  [[ -f "$HOME/.local/wgpu-native/lib/libwgpu_native.so" ]] || { echo "FAIL: libwgpu_native.so missing" >&2; exit 1; }
  [[ -f "${VK_ICD_FILENAMES:-/usr/share/vulkan/icd.d/lvp_icd.json}" ]] || { echo "FAIL: Lavapipe Vulkan ICD missing" >&2; exit 1; }
  echo "==> HARNESS READY (waiting for $UI_PKG)"
  exit 0
fi

echo "==> [Stage 1] blood check --all-errors"
blood check --all-errors

echo "==> [Stage 2] blood lint $UI_PKG"
blood lint "$UI_PKG"

echo "==> [Stage 3] uncached tests ($UI_PKG)"
BLOOD_NO_VERDICT_CACHE=1 blood test "$UI_PKG"

if [[ "$SKIP_RENDER" -eq 0 ]]; then
  echo "==> [Stage 4] headless Vulkan PNG render ($UI_ENTRY -> $OUT_PNG, frames=$FRAMES)"
  if [[ -z "${BLOOD_CC:-}" || ! -x "$BLOOD_CC" ]]; then
    echo "FAIL: BLOOD_CC must point to an executable wgpu-cc wrapper for headless PNG rendering" >&2
    exit 1
  fi
  if [[ -z "${VK_ICD_FILENAMES:-}" || ! -f "$VK_ICD_FILENAMES" ]]; then
    echo "FAIL: VK_ICD_FILENAMES must point to a valid Vulkan ICD JSON (e.g. Lavapipe)" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$OUT_PNG")"
  rm -f "$OUT_PNG"
  render_bin="$(mktemp /tmp/falq-ui-headless-XXXXXX)"
  trap 'rm -f "$render_bin"' EXIT

  blood build "$UI_ENTRY" -o "$render_bin"
  "$render_bin" --headless-render "$OUT_PNG" --frames "$FRAMES"

  if [[ ! -s "$OUT_PNG" ]]; then
    echo "FAIL: headless render did not produce a non-empty PNG at $OUT_PNG" >&2
    exit 1
  fi
  png_magic="$(od -An -tx1 -N8 "$OUT_PNG" | tr -d ' \n')"
  if [[ "$png_magic" != "89504e470d0a1a0a" ]]; then
    echo "FAIL: $OUT_PNG does not have a valid PNG header (got $png_magic)" >&2
    exit 1
  fi
  echo "    OK: $(file -b "$OUT_PNG") ($(stat -c%s "$OUT_PNG") bytes)"
fi

echo "==> VERIFY MOBILE UI PASSED"
