#!/usr/bin/env bash
# Validate a PAR-242 stock-runtime evidence directory without reopening an MCP
# connection, posting a widget, or replaying any provider interaction.
set -euo pipefail

fail() { printf 'par242_scan_evidence: %s\n' "$*" >&2; exit 1; }
[[ $# -eq 1 ]] || fail "usage: $0 <evidence-directory>"

evidence_dir="$1"
[[ -d "$evidence_dir" ]] || fail "prerequisite missing: evidence directory does not exist"
evidence_dir="$(cd "$evidence_dir" && pwd -P)" || fail "cannot canonicalize evidence directory"
[[ "$evidence_dir" != /private/tmp/* ]] || fail "evidence must not use /private/tmp"
[[ ! -L "$evidence_dir/manifest.json" && ! -L "$evidence_dir/events.ndjson" ]] || fail "evidence files must not be symlinks"
[[ -f "$evidence_dir/manifest.json" ]] || fail "missing manifest.json"
[[ -f "$evidence_dir/events.ndjson" ]] || fail "missing events.ndjson"

# The evidence is intentionally a two-file, redacted record. In particular,
# never retain mcp-app.html or any resource body. Do not put find in a
# conditional pipeline: a permission/I/O error must fail the scan, not look
# like a clean no-match result.
inventory="$(find "$evidence_dir" -xdev -type f -print | LC_ALL=C sort)" \
  || fail "failed to enumerate evidence files"
expected_inventory="${evidence_dir}/events.ndjson
${evidence_dir}/manifest.json"
[[ "$inventory" == "$expected_inventory" ]] || fail "evidence must contain only manifest.json and events.ndjson"
links="$(find "$evidence_dir" -xdev -type l -print -quit)" \
  || fail "failed to inspect evidence links"
[[ -z "$links" ]] || fail "evidence must not contain links"

# A failed ripgrep is only a clean result when it reports no matches (1).
# Other failures include unreadable files and must be rejected.
set +e
credential_hits="$(rg --text -n --hidden '(OPENAI|ANTHROPIC|CODEX)_(API_)?KEY=|psb_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+' "$evidence_dir" 2>&1)"
credential_status=$?
set -e
case "$credential_status" in
  0) fail "evidence contains a provider credential-like value" ;;
  1) ;;
  *) fail "failed to scan evidence for credentials: $credential_hits" ;;
esac

# `-` selects stdin as the module entrypoint; the evidence directory remains
# process.argv[2] after Node's executable and stdin-entrypoint argv entries.
node --input-type=module - "$evidence_dir" <<'NODE'
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
const expected = {
  uri: 'ui://get-time/mcp-app.html',
  runtimeVersion: '0.146.0-alpha.3.1',
  runtimeSha256: '6d8be49e49751554df16572369e636cbe02c84b208cad3dc35528c846eeca223',
  adapterCommit: 'a7ad788b93f4880c9e8d75c62bc5dbf47fba1be1',
  packageVersion: '1.7.5',
  persistenceCanary: 'par242-resource-bytes-not-persisted-v1',
};
const expectedCanarySha256 = createHash('sha256').update(expected.persistenceCanary, 'utf8').digest('hex');
const fail = (message) => { throw new Error(`par242_scan_evidence: ${message}`); };
const parse = (file) => {
  try { return JSON.parse(readFileSync(path.join(root, file), 'utf8')); }
  catch { fail(`invalid ${file}`); }
};
const manifest = parse('manifest.json');
if (manifest.schemaVersion !== 2) fail('unsupported manifest schema');
if (manifest.resource?.uri !== expected.uri || !/^[a-f0-9]{64}$/.test(manifest.resource?.sha256 ?? '')) fail('resource identity mismatch');
if (manifest.resource?.rawResourcePersisted !== false || manifest.resource?.persistenceCanary !== expected.persistenceCanary || manifest.resource?.persistenceCanarySha256 !== expectedCanarySha256) fail('resource persistence canary mismatch');
if (manifest.runtime?.version !== expected.runtimeVersion || manifest.runtime?.sha256 !== expected.runtimeSha256 || manifest.runtime?.identifier !== 'codex' || manifest.runtime?.teamIdentifier !== '2DC432GLL2' || manifest.runtime?.signer !== 'Developer ID Application: OpenAI OpCo, LLC (2DC432GLL2)') fail('runtime identity mismatch');
if (manifest.adapter?.commit !== expected.adapterCommit) fail('adapter commit mismatch');
if (manifest.stockServer?.name !== '@modelcontextprotocol/server-basic-react' || manifest.stockServer?.version !== expected.packageVersion) fail('stock server identity mismatch');
if (manifest.transport?.loopbackOnly !== true || manifest.transport?.freshServices !== true || manifest.transport?.harnessOpenedMcpConnection !== false || manifest.transport?.manualUriPath !== false || manifest.transport?.wrapperPost !== false || manifest.transport?.providerCredential !== false || manifest.transport?.mcpConnectionCount !== 1) fail('forbidden transport path recorded');
if (manifest.interaction?.autonomousSameSession !== true || manifest.interaction?.resourceReadCount !== 1 || manifest.interaction?.stockToolCallCount !== 1 || manifest.interaction?.postCount !== 1 || manifest.interaction?.stdinWriteCount !== 1 || manifest.interaction?.ttyWriteCount !== 1 || manifest.interaction?.rootPost !== true || manifest.interaction?.parentEventId !== null) fail('same-session interaction contract mismatch');
if (!Number.isInteger(manifest.interaction?.stdinBytes) || manifest.interaction.stdinBytes < 1 || manifest.interaction.stdinBytes > 131072) fail('stdin byte bound mismatch');

const rawEvents = readFileSync(path.join(root, 'events.ndjson'), 'utf8').trim();
if (!rawEvents) fail('events.ndjson is empty');
const events = rawEvents.split('\n').map((line) => {
  try { return JSON.parse(line); } catch { fail('invalid events.ndjson line'); }
});
for (const event of events) {
  const serialized = JSON.stringify(event);
  if (/<html|<main|<!doctype/i.test(serialized)) fail('events contain raw resource content');
}
const uriEvents = events.filter((event) => event?.update?._meta?.mcp_app_resource_uri === expected.uri);
if (uriEvents.length !== 2) fail('expected exactly start and completion URI events');
if (uriEvents[0].update.sessionUpdate !== 'tool_call' || uriEvents[1].update.sessionUpdate !== 'tool_call_update' || uriEvents[1].update.status !== 'completed') fail('URI event ordering mismatch');
if (uriEvents[0].update.toolCallId !== uriEvents[1].update.toolCallId) fail('URI call IDs differ');
const digestEvents = events.filter((event) => event?.update?._meta?.['mipmap.dev/ui-resource-digest-v1']);
if (digestEvents.length !== 1) fail('expected exactly one resource digest event');
const resourceDigest = digestEvents[0].update._meta['mipmap.dev/ui-resource-digest-v1'];
if (resourceDigest.algorithm !== 'sha256' || resourceDigest.digest !== manifest.resource.sha256 || resourceDigest.declaredResourceUri !== expected.uri) fail('resource digest event mismatch');
const stdin = events.filter((event) => event?.update?._meta?.['mipmap.dev/sensitive-stdin-v1']?.direction === 'stdin');
if (stdin.length !== 1 || stdin[0].update._meta['mipmap.dev/sensitive-stdin-v1'].byteLength !== manifest.interaction.stdinBytes) fail('redacted stdin event mismatch');
NODE

printf 'par242_evidence_scan=PASS\n'
