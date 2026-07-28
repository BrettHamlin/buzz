#!/usr/bin/env bash
# Fail-closed preflight and evidence verifier for the PAR-242 stock MCP Apps
# smoke. This script never opens MCP itself: Codex owns the one authorized MCP
# session through the accepted codex-acp adapter, and the scanner verifies the
# resulting redacted evidence after that runtime interaction completes.
set -euo pipefail

fail() { printf 'par242_stock_smoke: %s\n' "$*" >&2; exit 1; }
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
stock_dir="$repo_root/scripts/par242_stock_server"
adapter_dir="${PAR242_ADAPTER_DIR:-/Volumes/MicroBay/Downloads/codex-acp-par246-base-PAR-246}"
codex_bin="${PAR242_CODEX_BIN:-/Applications/ChatGPT.app/Contents/Resources/codex}"
cache_root="${PAR242_CACHE_ROOT:-/Volumes/MicroBay/Downloads/par242-cache}"

expected_manifest_sha="760812b402c5d55397a2ccf0fb6d1a253f4a517e5b9a6fb2992a23f4896940a4"
expected_lock_sha="a3ee8132c5c0fd375764645ba314b5fbae246ae285887b2975af4423df9d684a"
expected_codex_sha="6d8be49e49751554df16572369e636cbe02c84b208cad3dc35528c846eeca223"
expected_adapter_commit="a7ad788b93f4880c9e8d75c62bc5dbf47fba1be1"
expected_uri="ui://get-time/mcp-app.html"

for key in OPENAI_API_KEY OPENAI_APIKEY OPENAI_BASE_URL ANTHROPIC_API_KEY; do
  [[ -z "${!key-}" ]] || fail "$key must be unset; this smoke uses the signed ChatGPT runtime login only"
done
[[ -f "$stock_dir/package.json" && -f "$stock_dir/package-lock.json" ]] || fail "prerequisite missing: pinned stock package files"
[[ "$(shasum -a 256 "$stock_dir/package.json" | awk '{print $1}')" == "$expected_manifest_sha" ]] || fail "pin mismatch: package.json bytes"
[[ "$(shasum -a 256 "$stock_dir/package-lock.json" | awk '{print $1}')" == "$expected_lock_sha" ]] || fail "pin mismatch: package-lock.json bytes"
command -v npm >/dev/null || fail "prerequisite missing: npm"
[[ "$(npm --version)" == "11.9.0" ]] || fail "pin mismatch: npm must be 11.9.0 for the frozen lockfile"
[[ -d "$cache_root" && -w "$cache_root" ]] || fail "prerequisite missing: writable PAR-242 cache root ($cache_root)"
[[ -x "$codex_bin" ]] || fail "prerequisite missing: ChatGPT Codex runtime ($codex_bin)"
[[ "$(shasum -a 256 "$codex_bin" | awk '{print $1}')" == "$expected_codex_sha" ]] || fail "pin mismatch: Codex SHA-256"
"$codex_bin" --version | grep -Fq 'codex-cli 0.146.0-alpha.3.1' || fail "pin mismatch: Codex version"
codesign_output="$(codesign -dv --verbose=4 "$codex_bin" 2>&1)" || fail "prerequisite missing: Codex signature inspection"
grep -Fq 'Identifier=codex' <<<"$codesign_output" || fail "pin mismatch: Codex identifier"
grep -Fq 'TeamIdentifier=2DC432GLL2' <<<"$codesign_output" || fail "pin mismatch: Codex team"
grep -Fq 'Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)' <<<"$codesign_output" || fail "pin mismatch: Codex signer"
[[ -d "$adapter_dir/.git" ]] || fail "prerequisite missing: accepted codex-acp candidate ($adapter_dir)"
[[ "$(git -C "$adapter_dir" rev-parse HEAD)" == "$expected_adapter_commit" ]] || fail "pin mismatch: accepted codex-acp candidate"
[[ -z "$(git -C "$adapter_dir" status --porcelain)" ]] || fail "prerequisite failure: accepted codex-acp candidate is dirty"
[[ -f "$adapter_dir/dist/index.js" ]] || fail "prerequisite missing: accepted codex-acp build"

# The frozen package must be installed exactly from its lock, with package
# lifecycle scripts disabled. Do not use npx, npm exec, a wrapper, or a
# package-manager substitute: each could alter the stock server under test.
install_dir="$(mktemp -d "$cache_root/par242-stock.XXXXXX")" || fail "failed to create isolated stock install"
trap 'rm -rf -- "$install_dir"' EXIT
cp "$stock_dir/package.json" "$stock_dir/package-lock.json" "$install_dir/" || fail "failed to stage isolated stock install"
NPM_CONFIG_CACHE="$cache_root/npm" npm ci --ignore-scripts --no-audit --no-fund --prefix "$install_dir"
[[ -f "$install_dir/node_modules/@modelcontextprotocol/server-basic-react/dist/index.js" ]] || fail "prerequisite missing: unmodified stock server entrypoint"

# A caller may point at a completed, isolated evidence directory. The scanner
# requires the one exact ui:// URI, resource digest, signed runtime identity,
# loopback-only declaration, and redacted one-write interaction metadata. It
# rejects scripted CLI posts, harness-created MCP reads, wrappers, manual URI
# paths, provider credentials, and evidence outside the supplied directory.
if [[ -n "${PAR242_EVIDENCE_DIR-}" ]]; then
  "$repo_root/scripts/par242_scan_evidence.sh" "$PAR242_EVIDENCE_DIR"
  printf 'par242_stock_smoke=PASS\n'
  exit 0
fi

cat >&2 <<EOF
par242_stock_smoke: preflight=PASS
No evidence directory was supplied, so this invocation intentionally makes no
live claim. The required autonomous same-session run must use the exact URI
declared by the stock tool (not a manually supplied URI), the accepted adapter,
a fresh loopback-only stock service, one existing MCP connection, one PTY stdin
write no larger than 131072 bytes, and a root post with no E3 parent. Re-run
with PAR242_EVIDENCE_DIR=<isolated-run>; the scanner rejects raw widget bytes.
EOF
