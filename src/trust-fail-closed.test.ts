import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditReportPersistenceSupported } from "./audit/safe-openat";
import {
  loadAuditSuppressions,
  recordAuditSuppressions,
} from "./audit/suppressions";
import { facultStateDir } from "./paths";
import { checkRemoteUpdates, installRemoteItem } from "./remote";
import {
  parseManifestIntegrity,
  parseManifestSignature,
  parseManifestSignatureKeys,
} from "./remote-manifest-integrity";
import { readIndexSources } from "./remote-sources";
import {
  clearSourceTrustPolicy,
  loadSourceTrustState,
  setSourceTrustPolicy,
  sourceTrustLevelFor,
} from "./source-trust";

let home = "";

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "fclt-fail-closed-")));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function writeState(relativePath: string, text: string): Promise<string> {
  const path = join(facultStateDir(home), relativePath);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, text, { mode: 0o600 });
  return path;
}

const POLICY = { level: "blocked", updatedAt: "2026-01-01T00:00:00.000Z" };

describe("source trust state", () => {
  it("preserves a __proto__ block in commented state across edits", async () => {
    await writeState(
      "trust/sources.json",
      `// Local policy\n{"sources":{"__proto__":${JSON.stringify(POLICY)},}}`
    );
    await setSourceTrustPolicy({
      sourceName: "other",
      level: "review",
      homeDir: home,
    });
    const state = await loadSourceTrustState({ homeDir: home });
    expect(sourceTrustLevelFor({ sourceName: "__proto__", state }).level).toBe(
      "blocked"
    );
  });

  it("handles names that exist on Object.prototype", async () => {
    await setSourceTrustPolicy({
      sourceName: "__proto__",
      level: "blocked",
      homeDir: home,
    });
    const state = await loadSourceTrustState({ homeDir: home });
    expect(sourceTrustLevelFor({ sourceName: "__proto__", state }).level).toBe(
      "blocked"
    );
    expect(sourceTrustLevelFor({ sourceName: "constructor", state })).toEqual({
      level: "review",
      explicit: false,
    });
  });

  it("treats a missing file as empty", async () => {
    expect((await loadSourceTrustState({ homeDir: home })).sources).toEqual({});
  });

  const damaged: [string, string][] = [
    ["empty file", ""],
    ["truncated file", '{"version":1,"sources":{"example":{"level":"blo'],
    ["non-object file", "[]"],
    ["missing sources", '{"version":1}'],
    ["newer version", JSON.stringify({ version: 2, sources: {} })],
    [
      "duplicate name",
      JSON.stringify({
        version: 1,
        sources: {
          example: POLICY,
          " example ": { ...POLICY, level: "trusted" },
        },
      }),
    ],
    [
      "unknown level",
      JSON.stringify({
        version: 1,
        sources: { example: { ...POLICY, level: "Blocked" } },
      }),
    ],
  ];
  for (const [label, text] of damaged) {
    it(`rejects and preserves state: ${label}`, async () => {
      const path = await writeState("trust/sources.json", text);
      await expect(loadSourceTrustState({ homeDir: home })).rejects.toThrow();
      await expect(
        setSourceTrustPolicy({
          sourceName: "other",
          level: "trusted",
          homeDir: home,
        })
      ).rejects.toThrow();
      await expect(
        clearSourceTrustPolicy({ sourceName: "other", homeDir: home })
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(text);
    });
  }
});

describe("manifest verification settings", () => {
  it("keeps absent settings optional", () => {
    expect(parseManifestIntegrity(undefined)).toBeUndefined();
    expect(parseManifestSignature(undefined)).toBeUndefined();
    expect(parseManifestSignatureKeys(undefined)).toEqual([]);
    expect(parseManifestSignatureKeys([{ id: "a" }])[0]?.status).toBe("active");
  });

  it("never reads a revoked key as active", () => {
    expect(
      parseManifestSignatureKeys([{ id: "a", status: " Revoked " }])[0]?.status
    ).toBe("revoked");
    for (const status of ["compromised", "", false, null]) {
      expect(() => parseManifestSignatureKeys([{ id: "a", status }])).toThrow();
    }
  });

  it("rejects unrecognized integrity and signature settings", () => {
    for (const raw of ["sha512-AAAA", "sha256:short", "", 1]) {
      expect(() => parseManifestIntegrity(raw)).toThrow();
    }
    for (const raw of [
      { algorithm: "rsa", value: "AAAA" },
      { algorithm: 1, value: "AAAA" },
      { keyId: "a" },
      "",
      1,
    ]) {
      expect(() => parseManifestSignature(raw)).toThrow();
    }
    for (const raw of [
      {},
      ["a"],
      [{ status: "revoked" }],
      [{ id: "a", status: "revoked" }, { id: " a " }],
    ]) {
      expect(() => parseManifestSignatureKeys(raw)).toThrow();
    }
  });
});

describe("source index config", () => {
  it("accepts a source with no verification settings", async () => {
    await writeState(
      "indices.json",
      JSON.stringify({ indices: [{ name: "example", url: "/index.json" }] })
    );
    const sources = await readIndexSources(home, home);
    expect(sources.find(({ name }) => name === "example")?.kind).toBe(
      "manifest"
    );
  });

  it("keeps sibling key ids and global revocations", async () => {
    await writeState(
      "indices.json",
      JSON.stringify({
        signatureKeys: [{ id: "a", status: "revoked" }],
        indices: [
          {
            name: "example",
            url: "/index.json",
            signature: "AAAA",
            keyId: "a",
            signatureKeys: [{ id: "a", status: "active" }],
          },
        ],
      })
    );
    const source = (await readIndexSources(home, home)).find(
      ({ name }) => name === "example"
    );
    expect(source?.signature?.keyId).toBe("a");
    expect(source?.signatureKeys?.[0]?.status).toBe("revoked");
  });

  const damaged: [string, string][] = [
    ["truncated file", '{"indices":['],
    ["non-array list", '{"indices":{}}'],
    ["non-object source", '{"indices":[1]}'],
    [
      "duplicate source",
      JSON.stringify({
        indices: [{ name: "example", url: "/index.json" }],
        sources: [{ name: " example ", url: "/index.json" }],
      }),
    ],
    [
      "reserved source name",
      '{"indices":[{"name":"__proto__","url":"/index.json"}]}',
    ],
    ["nameless source", '{"indices":[{"url":"/index.json"}]}'],
    ["source without url", '{"indices":[{"name":"smithery"}]}'],
    ["invalid url", '{"indices":[{"name":"smithery","url":1}]}'],
    [
      "unenforced provider pin",
      JSON.stringify({
        indices: [
          {
            name: "smithery",
            provider: "smithery",
            integrity: `sha256:${"a".repeat(64)}`,
          },
        ],
      }),
    ],
    ...[
      { integrity: null },
      { integrity: "sha256-AAAA" },
      { signatureKeys: [], trustedKeys: [{ id: "a", status: "revoked" }] },
      { signature: null },
      { signature: { value: "AAAA", keyId: 1 } },
      { signatureKeys: null },
      { integrity: "sha512-AAAA" },
      { signature: { algorithm: "rsa", value: "AAAA" } },
      { signature: 1 },
      { signature: { value: "AAAA" }, signatureAlgorithm: "rsa" },
      { signature: { value: "AAAA" }, keyId: "a" },
      { signatureAlgorithm: "rsa", sig: "AAAA" },
      { signatureAlgorithm: "rsa", signature: "AAAA" },
      { signatureKeys: [{ id: "a", status: "compromised" }] },
    ].map((settings): [string, string] => [
      JSON.stringify(settings),
      JSON.stringify({
        indices: [{ name: "example", url: "/index.json", ...settings }],
      }),
    ]),
  ];
  for (const [label, text] of damaged) {
    it(`stops instead of dropping the config: ${label}`, async () => {
      await writeState("indices.json", text);
      await expect(readIndexSources(home, home)).rejects.toThrow(
        "source index config"
      );
    });
  }
});

describe("audit suppression store", () => {
  it("treats a missing store as empty", async () => {
    expect(await loadAuditSuppressions(home)).toEqual([]);
  });

  const damaged = [
    "",
    "null",
    '{"entries":[',
    "{}",
    '{"version":2,"entries":[]}',
    '{"version":1,"entries":[{}]}',
    '{"version":1,"entries":[null]}',
    '{"version":1,"entries":[{"key":""}]}',
  ];
  for (const text of damaged) {
    it(`rejects and preserves store: ${JSON.stringify(text)}`, async () => {
      const path = await writeState("audit/suppressions.json", text);
      await expect(loadAuditSuppressions(home)).rejects.toThrow("damaged");
      if (auditReportPersistenceSupported()) {
        await expect(
          recordAuditSuppressions({ homeDir: home, selected: [] })
        ).rejects.toThrow("damaged");
      }
      expect(await readFile(path, "utf8")).toBe(text);
    });
  }
});

describe("remote install state", () => {
  const damaged = [
    "",
    '{"items":[',
    "{}",
    '{"version":2,"items":[]}',
    '{"version":1,"items":[{"ref":"example:item"}]}',
    JSON.stringify({
      version: 1,
      items: [
        {
          ref: "other:item",
          index: "example",
          itemId: "item",
          type: "skill",
          installedAs: "item",
          path: "/item",
        },
      ],
    }),
  ];
  for (const text of damaged) {
    it(`stops before any write: ${JSON.stringify(text)}`, async () => {
      const rootDir = join(home, "root");
      const path = join(rootDir, "remote", "installed.json");
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, text, { mode: 0o600 });

      const manifestPath = join(home, "index.json");
      await writeState(
        "indices.json",
        JSON.stringify({ indices: [{ name: "example", url: manifestPath }] })
      );
      const fetchText = () =>
        Promise.resolve(
          JSON.stringify({
            items: [
              {
                id: "item",
                type: "skill",
                skill: { name: "item", files: { "SKILL.md": "# Item\n" } },
              },
            ],
          })
        );

      const args = { homeDir: home, rootDir, cwd: home, fetchText };
      await expect(checkRemoteUpdates(args)).rejects.toThrow("install state");
      await expect(
        installRemoteItem({ ...args, ref: "example:item" })
      ).rejects.toThrow("install state");
      expect(await readFile(path, "utf8")).toBe(text);
      expect(await readdir(rootDir)).toEqual(["remote"]);
    });
  }
});
