// Auth and request framing are owned by the executor/transport. Check again
// at dispatch: imported or legacy settings may not have passed the API gate.
export const BLOCKED_HEADER_OVERRIDES = new Set([
  "host", "content-length", "content-type", "connection", "transfer-encoding",
  "authorization", "cookie", "proxy-authorization", "x-relay-target", "x-relay-path",
]);

// HTTP field names are case-insensitive. Do not let fetch join conflicting
// values or let a second source silently replace the first one.
export function mergeCompatibleHeaders(built, overrides) {
  const fields = new Map();
  for (const source of [built, overrides]) {
    for (const [name, value] of Object.entries(source || {})) {
      const key = name.toLowerCase();
      if (typeof value !== "string" || /[\r\n\0]/.test(value) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return null;
      if (BLOCKED_HEADER_OVERRIDES.has(key) && (source !== built || (key !== "authorization" && key !== "content-type"))) return null;
      const previous = fields.get(key);
      if (previous && previous[1] !== value) return null;
      if (!previous) fields.set(key, [name, value]);
    }
  }
  return Object.fromEntries(fields.values());
}
