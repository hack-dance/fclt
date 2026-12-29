import { isAbsolute, resolve } from "node:path";
import { facultStateDir, legacyExternalFacultStateDir } from "./paths";
import {
  type ManifestSignature,
  type ManifestSignatureKey,
  manifestSetting,
  parseManifestIntegrity,
  parseManifestSignature,
  parseManifestSignatureKeys,
} from "./remote-manifest-integrity";
import {
  BUILTIN_INDEX_NAME,
  BUILTIN_INDEX_URL,
  type IndexSource,
  KNOWN_PROVIDER_SOURCES,
} from "./remote-types";
import { readJsonObjectIfPresent } from "./util/json";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function parseEntrySignature(
  entry: Record<string, unknown>
): ManifestSignature | undefined {
  const synthetic = {
    algorithm: entry.signatureAlgorithm,
    value:
      typeof entry.signature === "string"
        ? manifestSetting(entry, "signature", "sig")
        : entry.sig,
    keyId: manifestSetting(entry, "keyId", "signatureKeyId", "kid"),
    publicKey: manifestSetting(entry, "publicKey", "publicKeyPem"),
    publicKeyPath: manifestSetting(entry, "publicKeyPath", "keyPath"),
  };
  // Any one of these fields means a signature was meant to be checked.
  const hasFields = Object.values(synthetic).some(
    (value) => value !== undefined
  );
  if (entry.signature !== undefined && typeof entry.signature !== "string") {
    if (hasFields) {
      throw new Error(
        "Signature settings must all be inside the signature object."
      );
    }
    return parseManifestSignature(entry.signature);
  }
  return hasFields ? parseManifestSignature(synthetic) : undefined;
}

function mergeSignatureKeys(
  globalKeys: ManifestSignatureKey[],
  sourceKeys: ManifestSignatureKey[]
): ManifestSignatureKey[] {
  const merged = new Map<string, ManifestSignatureKey>();
  for (const key of globalKeys) {
    merged.set(key.id, key);
  }
  for (const key of sourceKeys) {
    // A source cannot reinstate a key that is revoked for every source.
    if (merged.get(key.id)?.status !== "revoked") {
      merged.set(key.id, key);
    }
  }
  return Array.from(merged.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export async function readIndexSources(
  home: string,
  cwd: string
): Promise<IndexSource[]> {
  const out: IndexSource[] = [
    { name: BUILTIN_INDEX_NAME, url: BUILTIN_INDEX_URL, kind: "builtin" },
  ];
  const configPaths = [
    resolve(facultStateDir(home), "indices.json"),
    resolve(legacyExternalFacultStateDir(home), "indices.json"),
  ];
  let obj: Record<string, unknown> | null = null;
  let configPath = "";
  for (const candidate of configPaths) {
    obj = await readJsonObjectIfPresent(candidate, "source index config");
    if (obj) {
      configPath = candidate;
      break;
    }
  }
  if (!obj) {
    return out;
  }

  // Dropping a damaged entry would also drop its integrity and signature
  // checks, or fall back to an unpinned builtin provider of the same name.
  try {
    const globalKeys = parseManifestSignatureKeys(
      manifestSetting(obj, "signatureKeys", "trustedKeys", "keys")
    );
    const configuredNames = new Set<string>();
    const candidateLists: unknown[] = [obj.indices, obj.sources];
    for (const list of candidateLists) {
      if (list === undefined) {
        continue;
      }
      if (!Array.isArray(list)) {
        throw new Error("Source list must be an array.");
      }
      for (const entry of list) {
        if (!isPlainObject(entry)) {
          throw new Error("Source must be an object.");
        }
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!name) {
          throw new Error("Source has no name.");
        }
        if (name === "__proto__") {
          throw new Error(`Source name "${name}" is reserved.`);
        }
        if (configuredNames.has(name)) {
          throw new Error(`Source "${name}" is configured more than once.`);
        }
        configuredNames.add(name);
        if (
          (entry.url != null && typeof entry.url !== "string") ||
          (entry.provider != null && typeof entry.provider !== "string")
        ) {
          throw new Error(`Source "${name}" has an invalid url or provider.`);
        }
        const provider =
          typeof entry.provider === "string" ? entry.provider.trim() : "";
        const providerDefault = resolveKnownIndexSource(provider);
        const rawUrl = typeof entry.url === "string" ? entry.url.trim() : "";
        const integrity = parseManifestIntegrity(
          manifestSetting(entry, "integrity", "checksum")
        );
        const signature = parseEntrySignature(entry);
        const sourceKeys = parseManifestSignatureKeys(
          manifestSetting(entry, "signatureKeys", "trustedKeys", "keys")
        );
        const signatureKeys = mergeSignatureKeys(globalKeys, sourceKeys);

        if (providerDefault) {
          if (integrity || signature) {
            throw new Error(
              `Source "${name}" sets integrity or signature checks, which provider sources do not support.`
            );
          }
          out.push({
            name,
            kind: providerDefault.kind,
            url: rawUrl || providerDefault.url,
            integrity,
            signature,
            signatureKeys: signatureKeys.length ? signatureKeys : undefined,
          });
          continue;
        }

        if (!rawUrl) {
          throw new Error(`Source "${name}" has no url or known provider.`);
        }
        const resolvedUrl =
          rawUrl.startsWith("http://") ||
          rawUrl.startsWith("https://") ||
          rawUrl.startsWith("file://") ||
          isAbsolute(rawUrl)
            ? rawUrl
            : resolve(cwd, rawUrl);
        out.push({
          name,
          url: resolvedUrl,
          kind: "manifest",
          integrity,
          signature,
          signatureKeys: signatureKeys.length ? signatureKeys : undefined,
        });
      }
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid source index config: ${configPath}: ${reason}`);
  }

  const dedup = new Map<string, IndexSource>();
  for (const source of out) {
    dedup.set(source.name, source);
  }
  return Array.from(dedup.values()).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
}

export function resolveKnownIndexSource(name: string): IndexSource | null {
  const source = KNOWN_PROVIDER_SOURCES[name];
  if (!(Object.hasOwn(KNOWN_PROVIDER_SOURCES, name) && source)) {
    return null;
  }
  return { ...source };
}
