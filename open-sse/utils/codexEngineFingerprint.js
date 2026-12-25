// Engine fingerprint headers for the "Send as Codex" preset.
//
// Gateways that only accept official Codex clients (codex_cli_only) check
// three factors AND: paired identity (UA first segment == originator), a
// parseable Codex version inside the allowed range, and an engine fingerprint
// (at least one `x-codex-*` header). The stored preset only carries the three
// identity headers, so requests are completed here at send time.
//
// All volatile IDs are generated per request (except the installation id,
// which is stable per connection when one is known): they are never stored
// on the node, so two connections cannot look like one device.
import { createHash, randomUUID } from "node:crypto";
import { getCodexCliVersion } from "./codexCliVersion.js";

const CODEX_ORIGINATOR = "codex_cli_rs";
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CODEX_UA_RE = /^codex_cli_rs\/(\d+\.\d+\.\d+)(.*)$/;

// Identity and engine keys are always owned by this helper; any stored copy
// is ignored so an edited/stale value cannot split the identity.
const OWNED_HEADERS = new Set([
  "originator",
  "user-agent",
  "version",
  "session-id",
  "session_id",
  "conversation_id",
  "thread-id",
  "thread_id",
  "x-client-request-id",
  "x-codex-window-id",
  "x-codex-installation-id",
  "x-codex-turn-metadata",
]);

function stableUuidv4(seed) {
  const b = createHash("sha256").update(seed).digest().subarray(0, 16);
  const buf = Buffer.from(b);
  buf[6] = (buf[6] & 0x0f) | 0x40;
  buf[8] = (buf[8] & 0x3f) | 0x80;
  const hex = buf.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function resolveIdentity(customHeaders) {
  const storedUa = Object.entries(customHeaders).find(
    ([name, value]) => typeof name === "string" && name.toLowerCase() === "user-agent" && typeof value === "string",
  )?.[1];
  const match = typeof storedUa === "string" ? CODEX_UA_RE.exec(storedUa.trim()) : null;
  if (match) {
    return {
      originator: CODEX_ORIGINATOR,
      userAgent: storedUa.trim(),
      version: match[1],
    };
  }
  const version = getCodexCliVersion();
  return {
    originator: CODEX_ORIGINATOR,
    userAgent: `${CODEX_ORIGINATOR}/${VERSION_RE.test(version) ? version : "0.177.4"}`,
    version: VERSION_RE.test(version) ? version : "0.177.4",
  };
}

function resolveInstallationId(customHeaders, connectionId) {
  const stored = Object.entries(customHeaders).find(
    ([name, value]) => typeof name === "string" && name.toLowerCase() === "x-codex-installation-id" && typeof value === "string",
  )?.[1];
  if (typeof stored === "string" && stored.trim()) return stored.trim();
  if (connectionId) return stableUuidv4(`9router:codex-installation:${connectionId}`);
  return randomUUID();
}

/**
 * Complete stored Codex fingerprint headers into the full wire fingerprint.
 * Non-string, non-owned headers are preserved; identity and engine headers
 * are always rewritten so the values stay mutually consistent.
 * @param {object} [customHeaders] stored preset headers (originator/UA/version)
 * @param {{ connectionId?: string }} [options]
 * @returns {object} fresh headers object
 */
export function withCodexEngineFingerprint(customHeaders, options = {}) {
  const source = customHeaders && typeof customHeaders === "object" && !Array.isArray(customHeaders)
    ? customHeaders
    : {};
  const out = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof name !== "string" || typeof value !== "string") continue;
    if (OWNED_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }

  const { originator, userAgent, version } = resolveIdentity(source);
  const installationId = resolveInstallationId(source, options.connectionId);
  const sessionId = randomUUID();
  const threadId = sessionId;
  const windowId = `${threadId}:0`;
  const turnMetadata = JSON.stringify({
    installation_id: installationId,
    session_id: sessionId,
    thread_id: threadId,
    turn_id: randomUUID(),
    window_id: windowId,
    turn_started_at_unix_ms: Date.now(),
  });

  return {
    ...out,
    originator,
    "User-Agent": userAgent,
    version,
    "session-id": sessionId,
    session_id: sessionId,
    conversation_id: sessionId,
    "thread-id": threadId,
    "x-client-request-id": randomUUID(),
    "x-codex-window-id": windowId,
    "x-codex-installation-id": installationId,
    "x-codex-turn-metadata": turnMetadata,
  };
}
