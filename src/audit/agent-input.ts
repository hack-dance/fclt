import { extractServersObject } from "../mcp-config";
import { extractCodexTomlMcpServerNames } from "../util/codex-toml";
import { parseJsonLenient } from "../util/json";
import { redactInlineSecretTokens } from "../util/secret-patterns";

const SECRET_KEY_RE =
  /token|key|secret|pass|bearer|authorization|cookie|credential/i;
const FLAG_RE = /^--?[\w-]+$/;
const REDACTED = "<redacted>";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Match the name first so a long non-secret word is only scanned once.
const NAME_RE = /(?<![\w-])([\w-]+)(["']?[ \t]*(?:\+?=|:)[ \t]*|[ \t]+)/g;
const VALUE_RE =
  /(?:(?:Basic|Bearer)[ \t]+)?(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|(?:\\.|[^\s;&|\\])+)/iy;
const FIELD_RE = /[|>][+-]?\d?[ \t]*(?:\r?\n[ \t]+[^\r\n]*)+|[^\r\n]+/y;
const URL_USERINFO_RE = /(:\/\/)[^\s/?#@]+@/g;
const LEADING_ASSIGNMENT_RE = /^([\w-]+)[ \t]*=.*$/gm;

export function sanitizeAuditText(input: string): string {
  const text = redactInlineSecretTokens(input).replace(
    URL_USERINFO_RE,
    "$1<redacted>@"
  );
  let output = "";
  let start = 0;
  for (const match of text.matchAll(NAME_RE)) {
    const name = match[1]!;
    if (match.index < start || !SECRET_KEY_RE.test(name)) {
      continue;
    }
    if (!(match[2]?.trim() || FLAG_RE.test(name))) {
      continue;
    }
    const offset = match.index + match[0].length;
    const value = match[2]?.includes(":") ? FIELD_RE : VALUE_RE;
    value.lastIndex = offset;
    if (value.test(text)) {
      output += text.slice(start, offset) + REDACTED;
      start = value.lastIndex;
    }
  }
  // Preserve the original whole-line masking for unquoted values with spaces.
  return (output + text.slice(start)).replace(
    LEADING_ASSIGNMENT_RE,
    (line, name) => (SECRET_KEY_RE.test(name) ? `${name}=${REDACTED}` : line)
  );
}

function sanitizeArray(values: unknown[]): unknown[] {
  return values.slice(0, 500).map((value, index) => {
    const previous = values[index - 1];
    if (
      typeof previous === "string" &&
      FLAG_RE.test(previous) &&
      SECRET_KEY_RE.test(previous)
    ) {
      return REDACTED;
    }
    return sanitizeJsonSecrets(value);
  });
}

function sanitizeJsonSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return sanitizeAuditText(value);
  }
  if (Array.isArray(value)) {
    return sanitizeArray(value);
  }
  if (!isObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactInlineSecretTokens(key),
      SECRET_KEY_RE.test(key) ? REDACTED : sanitizeJsonSecrets(item),
    ])
  );
}

export function sanitizeAuditJson(text: string): string {
  try {
    return JSON.stringify(sanitizeJsonSecrets(parseJsonLenient(text)), null, 2);
  } catch {
    return "[content omitted: could not process JSON]";
  }
}

export function mcpDefinitions(
  text: string,
  toml: boolean
): [string, unknown][] {
  try {
    if (toml) {
      const config: unknown = Bun.TOML.parse(text);
      const servers = isObject(config) ? config.mcp_servers : null;
      return isObject(servers) ? Object.entries(servers) : [];
    }
    return Object.entries(extractServersObject(parseJsonLenient(text)) ?? {});
  } catch {
    // Keep discovered names addressable without forwarding partial blocks.
    return toml
      ? extractCodexTomlMcpServerNames(text).map((name) => [name, null])
      : [];
  }
}

export function mcpSafeText(definition: unknown): string {
  if (!isObject(definition)) {
    return "[content omitted: invalid MCP definition]";
  }
  const out: Record<string, unknown> = {};
  for (const key of ["transport", "command", "url"]) {
    const value = definition[key];
    if (typeof value === "string") {
      out[key] = sanitizeAuditText(value);
    }
  }
  if (Array.isArray(definition.args)) {
    out.args = sanitizeArray(definition.args);
  }
  if (isObject(definition.env)) {
    out.envKeys = Object.keys(definition.env).sort();
  }
  const headerKeys = [
    definition.headers,
    definition.http_headers,
    definition.env_http_headers,
  ]
    .filter(isObject)
    .flatMap(Object.keys);
  if (headerKeys.length) {
    out.headerKeys = headerKeys.sort();
  }
  if (isObject(definition.vendorExtensions)) {
    out.vendorKeys = Object.keys(definition.vendorExtensions).sort();
  }
  return redactInlineSecretTokens(JSON.stringify(out, null, 2));
}
