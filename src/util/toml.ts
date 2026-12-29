const TOML_BARE_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isPlainObject(
  value: unknown
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function formatTomlKey(key: string): string {
  return TOML_BARE_KEY_PATTERN.test(key) ? key : JSON.stringify(key);
}

function formatTomlValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Object.prototype.toString.call(value).startsWith("[object Temporal.")) {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (isPlainObject(value)) {
    const fields = Object.entries(value).map(
      ([key, entry]) => `${formatTomlKey(key)} = ${formatTomlValue(entry)}`
    );
    return `{ ${fields.join(", ")} }`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    if (Number.isNaN(value)) {
      return "nan";
    }
    return value > 0 ? "inf" : "-inf";
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => formatTomlValue(entry)).join(", ")}]`;
  }
  throw new Error(`Unsupported TOML value: ${typeof value}`);
}

export function stringifyTomlObject(obj: Record<string, unknown>): string {
  const lines: string[] = [];

  function emitTable(table: Record<string, unknown>, pathParts: string[] = []) {
    const scalars: [string, unknown][] = [];
    const subtables: [string, Record<string, unknown>][] = [];

    for (const [key, value] of Object.entries(table)) {
      if (isPlainObject(value)) {
        subtables.push([key, value]);
      } else {
        scalars.push([key, value]);
      }
    }

    if (pathParts.length > 0) {
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(`[${pathParts.map((part) => formatTomlKey(part)).join(".")}]`);
    }

    for (const [key, value] of scalars) {
      lines.push(`${formatTomlKey(key)} = ${formatTomlValue(value)}`);
    }

    for (const [key, subtable] of subtables) {
      emitTable(subtable, [...pathParts, key]);
    }
  }

  emitTable(obj);
  return lines.join("\n");
}
