import { basename } from "node:path";
import { parseEnv } from "node:util";
import { parse as parseYaml } from "yaml";
import { extractServersObject } from "../mcp-config";
import { parseJsonLenient } from "../util/json";
import { redactInlineSecretTokens } from "../util/secret-patterns";

const SECRET_KEY_RE =
  /token|key|secret|pass|bearer|authorization|cookie|credential/i;
const FLAG_RE = /^--?[\w.:-]+$/;
const REDACTED = "<redacted>";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A field at the start of a line may have a nested or multiline YAML value.
// Only consume more deeply indented lines, leaving sibling fields visible.
const LINE_BREAK_RE = /\r?\n/;
const FIELD_RE = /^([ \t]*(?:-[ \t]+)?)(["']?[\w.-]+["']?[ \t]*:)(?=[ \t]|$)/;
function maskFields(input: string): string {
  const lines: string[] = [];
  let hiddenIndent: number | undefined;
  for (const line of input.split(LINE_BREAK_RE)) {
    if (hiddenIndent !== undefined) {
      const content = line.trimStart();
      if (!content || line.length - content.length > hiddenIndent) {
        continue;
      }
      hiddenIndent = undefined;
    }
    const field = FIELD_RE.exec(line);
    if (field && SECRET_KEY_RE.test(field[2]!)) {
      lines.push(`${field[0]} ${REDACTED}`);
      hiddenIndent = field[1]!.length;
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
}

// Scan names separately so a long non-secret word is only scanned once.
const NAME_RE =
  /(?<![\w.-])(--?[\w.:-]+|[\w.-]+)(["']?[ \t]*(?:\+?=|:(?=[ \t])|:[-=])[ \t]*|[ \t]+)/g;
const SCHEME_RE = /(?:Basic|Bearer)[ \t]+/iy;
const WORD_BOUNDARY_RE = /[\s;&|]/;
const HEADER_RE = /(?:(?:Basic|Bearer)[ \t]+)?[^\s"';|&}]+/iy;
const AUTH_SCHEME_RE = /^(?:Basic|Bearer)$/i;
const URL_USERINFO_RE = /(:\/\/)[^\s/?#@]+@/g;

// Only a top-level separator ends a shell value. If a quote or expansion
// never closes, withhold the remainder instead of guessing where it ends.
function shellValueEnd(
  text: string,
  offset: number,
  parameter: boolean
): number {
  const closers: string[] = parameter ? ["}"] : [];
  SCHEME_RE.lastIndex = offset;
  let i = SCHEME_RE.test(text) ? SCHEME_RE.lastIndex : offset;
  for (; i < text.length; i++) {
    const c = text[i]!;
    const close = closers.at(-1);
    if (c === close) {
      closers.pop();
      if (parameter && closers.length === 0) {
        return i;
      }
      continue;
    }
    if (close === "'") {
      continue;
    }
    if (c === "\\") {
      i++;
    } else if (c === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) {
      i++;
      closers.push(text[i] === "(" ? ")" : "}");
    } else if (c === "`") {
      closers.push(c);
    } else if (close !== '"' && (c === '"' || c === "'")) {
      closers.push(c);
    } else if (close !== '"' && c === "(") {
      closers.push(")");
    } else if (
      close === ")" &&
      c === "#" &&
      WORD_BOUNDARY_RE.test(text[i - 1]!)
    ) {
      // A closing parenthesis in a comment cannot end a substitution.
      i = text.indexOf("\n", i);
      if (i < 0) {
        return text.length;
      }
    } else if (!close && WORD_BOUNDARY_RE.test(c)) {
      return i;
    }
  }
  return text.length;
}

function valueEnd(
  text: string,
  offset: number,
  separator: string,
  scheme: boolean
) {
  if (scheme || separator.endsWith(":")) {
    HEADER_RE.lastIndex = offset;
    return HEADER_RE.test(text) ? HEADER_RE.lastIndex : offset;
  }
  return shellValueEnd(text, offset, separator.startsWith(":"));
}

// Lowercase "basic" is common in prose. Treat it as a scheme in value position.
function isAuthScheme(name: string, text: string, index: number): boolean {
  if (!AUTH_SCHEME_RE.test(name)) {
    return false;
  }
  if (name === "Basic" || name === "Bearer") {
    return true;
  }
  let previous = index - 1;
  while (text[previous] === " " || text[previous] === "\t") {
    previous--;
  }
  return previous < 0 || ":=\"'\n".includes(text[previous]!);
}

export function sanitizeAuditText(input: string): string {
  const text = maskFields(redactInlineSecretTokens(input)).replace(
    URL_USERINFO_RE,
    "$1<redacted>@"
  );
  let output = "";
  let start = 0;
  for (const match of text.matchAll(NAME_RE)) {
    if (match.index < start) {
      continue;
    }
    const name = match[1]!;
    const separator = match[2]!.trim();
    const scheme = !separator && isAuthScheme(name, text, match.index);
    const assignment = separator || FLAG_RE.test(name);
    if (!(scheme || (assignment && SECRET_KEY_RE.test(name)))) {
      continue;
    }
    const offset = match.index + match[0].length;
    const end = valueEnd(text, offset, separator, scheme);
    if (end > offset) {
      output += text.slice(start, offset) + REDACTED;
      start = end;
    }
  }
  return output + text.slice(start);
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
    if (typeof value === "string" && value.startsWith("-")) {
      const equals = value.indexOf("=");
      const flag = value.slice(0, equals);
      if (equals > 0 && FLAG_RE.test(flag) && SECRET_KEY_RE.test(flag)) {
        return `${flag}=${REDACTED}`;
      }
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

const JSON_FILE_RE = /\.jsonc?$/i;
const YAML_FILE_RE = /\.ya?ml$/i;
const DOTENV_FILE_RE = /^(?:\.env|\.?dotenv)(?:\.|$)|\.env$/i;

export function sanitizeAuditFile(path: string, text: string): string {
  if (DOTENV_FILE_RE.test(basename(path))) {
    // Spaces and shell delimiters can be part of a dotenv value.
    try {
      const envKeys = Object.keys(parseEnv(text)).sort();
      return redactInlineSecretTokens(JSON.stringify({ envKeys }));
    } catch {
      return "[content omitted: could not process dotenv]";
    }
  }
  const yaml = YAML_FILE_RE.test(path);
  if (!(yaml || JSON_FILE_RE.test(path))) {
    return sanitizeAuditText(text);
  }
  try {
    const parsed: unknown = yaml
      ? parseYaml(text, { logLevel: "error", maxAliasCount: 0 })
      : parseJsonLenient(text);
    return JSON.stringify(sanitizeJsonSecrets(parsed), null, 2);
  } catch {
    return `[content omitted: could not process ${yaml ? "YAML" : "JSON"}]`;
  }
}

export function mcpDefinitions(
  text: string,
  toml: boolean
): [string, unknown][] | null {
  try {
    if (toml) {
      const config: unknown = Bun.TOML.parse(text);
      const servers = isObject(config) ? config.mcp_servers : null;
      return isObject(servers) ? Object.entries(servers) : [];
    }
    return Object.entries(extractServersObject(parseJsonLenient(text)) ?? {});
  } catch {
    return null;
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
    out.headerKeys = [...new Set(headerKeys)].sort();
  }
  if (isObject(definition.vendorExtensions)) {
    out.vendorKeys = Object.keys(definition.vendorExtensions).sort();
  }
  return redactInlineSecretTokens(JSON.stringify(out, null, 2));
}
