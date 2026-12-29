import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { facultStateDir, legacyExternalFacultStateDir } from "./paths";
import { readJsonObjectIfPresent } from "./util/json";

export type SourceTrustLevel = "trusted" | "review" | "blocked";

export interface SourceTrustPolicy {
  level: SourceTrustLevel;
  note?: string;
  updatedAt: string;
  updatedBy: "user";
}

export interface SourceTrustState {
  version: 1;
  updatedAt: string;
  sources: Record<string, SourceTrustPolicy>;
}

const SOURCE_TRUST_VERSION = 1;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function sourceTrustPath(home: string): string {
  return join(facultStateDir(home), "trust", "sources.json");
}

function legacySourceTrustPath(home: string): string {
  return join(legacyExternalFacultStateDir(home), "trust", "sources.json");
}

/** No prototype, so names such as "__proto__" are stored like any other. */
function emptySources(): Record<string, SourceTrustPolicy> {
  return Object.create(null) as Record<string, SourceTrustPolicy>;
}

function normalizeSourceName(name: string): string {
  return name.trim();
}

function parseTrustLevel(raw: unknown): SourceTrustLevel | null {
  if (raw !== "trusted" && raw !== "review" && raw !== "blocked") {
    return null;
  }
  return raw;
}

function parsePolicy(raw: unknown): SourceTrustPolicy | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const level = parseTrustLevel(raw.level);
  if (!level) {
    return null;
  }
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "";
  if (!updatedAt) {
    return null;
  }
  const updatedBy = raw.updatedBy === "user" ? "user" : "user";
  const note = typeof raw.note === "string" ? raw.note.trim() : undefined;
  return {
    level,
    note: note || undefined,
    updatedAt,
    updatedBy,
  };
}

export function defaultSourceTrustLevel(args: {
  sourceName: string;
}): SourceTrustLevel {
  // Builtin templates are local/offline and safe as a trusted base.
  if (args.sourceName === "facult") {
    return "trusted";
  }
  // External and custom sources default to review.
  return "review";
}

export function sourceTrustLevelFor(args: {
  sourceName: string;
  state: SourceTrustState;
}): {
  level: SourceTrustLevel;
  explicit: boolean;
  policy?: SourceTrustPolicy;
} {
  const name = normalizeSourceName(args.sourceName);
  const policy = Object.hasOwn(args.state.sources, name)
    ? args.state.sources[name]
    : undefined;
  if (policy) {
    return {
      level: policy.level,
      explicit: true,
      policy,
    };
  }
  return {
    level: defaultSourceTrustLevel({ sourceName: name }),
    explicit: false,
  };
}

export async function loadSourceTrustState(opts?: {
  homeDir?: string;
}): Promise<SourceTrustState> {
  const home = opts?.homeDir ?? homedir();
  const paths = [sourceTrustPath(home), legacySourceTrustPath(home)];
  for (const path of paths) {
    const parsed = await readJsonObjectIfPresent(path, "source trust state");
    if (!parsed) {
      continue;
    }
    if (
      parsed.version !== undefined &&
      parsed.version !== SOURCE_TRUST_VERSION
    ) {
      throw new Error(`Unsupported source trust state version: ${path}`);
    }
    if (!isPlainObject(parsed.sources)) {
      throw new Error(`Source trust state has no valid "sources": ${path}`);
    }

    const sources = emptySources();
    for (const [name, value] of Object.entries(parsed.sources)) {
      const normalized = normalizeSourceName(name);
      const policy = parsePolicy(value);
      if (!(normalized && policy) || Object.hasOwn(sources, normalized)) {
        throw new Error(
          `Unrecognized or duplicate source trust policy for "${name}": ${path}`
        );
      }
      sources[normalized] = policy;
    }

    return {
      version: SOURCE_TRUST_VERSION,
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : new Date(0).toISOString(),
      sources,
    };
  }

  return {
    version: SOURCE_TRUST_VERSION,
    updatedAt: new Date(0).toISOString(),
    sources: emptySources(),
  };
}

export async function saveSourceTrustState(args: {
  state: SourceTrustState;
  homeDir?: string;
}): Promise<void> {
  const home = args.homeDir ?? homedir();
  const path = sourceTrustPath(home);
  await mkdir(join(facultStateDir(home), "trust"), { recursive: true });
  await Bun.write(path, `${JSON.stringify(args.state, null, 2)}\n`);
}

export async function setSourceTrustPolicy(args: {
  sourceName: string;
  level: SourceTrustLevel;
  note?: string;
  homeDir?: string;
  now?: () => Date;
}): Promise<SourceTrustState> {
  const home = args.homeDir ?? homedir();
  const now = args.now ? args.now() : new Date();
  const state = await loadSourceTrustState({ homeDir: home });
  const sourceName = normalizeSourceName(args.sourceName);
  if (!sourceName) {
    throw new Error("Source name cannot be empty.");
  }

  state.sources[sourceName] = {
    level: args.level,
    note: args.note?.trim() || undefined,
    updatedAt: now.toISOString(),
    updatedBy: "user",
  };
  state.updatedAt = now.toISOString();
  await saveSourceTrustState({ state, homeDir: home });
  return state;
}

export async function clearSourceTrustPolicy(args: {
  sourceName: string;
  homeDir?: string;
  now?: () => Date;
}): Promise<SourceTrustState> {
  const home = args.homeDir ?? homedir();
  const now = args.now ? args.now() : new Date();
  const state = await loadSourceTrustState({ homeDir: home });
  const sourceName = normalizeSourceName(args.sourceName);
  if (!sourceName) {
    throw new Error("Source name cannot be empty.");
  }

  delete state.sources[sourceName];
  state.updatedAt = now.toISOString();
  await saveSourceTrustState({ state, homeDir: home });
  return state;
}
