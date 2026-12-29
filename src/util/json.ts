import { readFile } from "node:fs/promises";
import { getNodeValue, parse as parseJsonc, parseTree } from "jsonc-parser";

type JsoncParseError = { error: number; offset: number; length: number };

/**
 * Parse JSON, falling back to JSONC (comments + trailing commas).
 *
 * This is mainly needed for VS Code-like settings files (`settings.json`) which
 * are commonly JSONC.
 */
export function parseJsonLenient(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // fall through to JSONC
  }

  const errors: JsoncParseError[] = [];
  const value = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });

  if (errors.length) {
    const first = errors[0];
    throw new Error(
      `JSONC Parse error at offset ${first?.offset ?? 0} (code ${first?.error ?? "unknown"})`
    );
  }

  return value as unknown;
}

export async function readStateTextIfPresent(
  path: string,
  label: string
): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new Error(`Cannot read ${label}: ${path}`);
  }
}

/** Only a missing file permits fallback to defaults or legacy state. */
export async function readJsonObjectIfPresent(
  path: string,
  label: string
): Promise<Record<string, unknown> | null> {
  const text = await readStateTextIfPresent(path, label);
  if (text === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Unlike parse(), getNodeValue builds null-prototype objects and
    // preserves policies named "__proto__" in commented JSON.
    const errors: JsoncParseError[] = [];
    const tree = parseTree(text, errors, { allowTrailingComma: true });
    if (tree && errors.length === 0) {
      parsed = getNodeValue(tree);
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Cannot parse ${label}: ${path}. Repair or restore the file, then retry.`
    );
  }
  return parsed as Record<string, unknown>;
}
