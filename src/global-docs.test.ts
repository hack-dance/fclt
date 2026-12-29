import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinSyncDefaultsEnabled } from "./builtin";
import {
  planToolConfigSync,
  syncToolGlobalDocs,
  syncToolRules,
} from "./global-docs";

test("global documents and rules without a final newline converge after one sync", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "global-docs-"));
  const rootDir = join(homeDir, ".ai");
  const toolHome = join(homeDir, ".codex");
  const args = {
    homeDir,
    rootDir,
    tool: "codex",
    toolHome,
    rulesDir: join(toolHome, "rules"),
  };
  await Bun.write(join(rootDir, "AGENTS.global.md"), "Guidance");
  await Bun.write(
    join(rootDir, "tools", "codex", "rules", "sample.rules"),
    "Rule"
  );
  expect((await syncToolGlobalDocs(args)).write).toHaveLength(1);
  expect((await syncToolRules(args)).write).toHaveLength(1);
  expect([
    ...(await syncToolGlobalDocs({ ...args, dryRun: true })).write,
    ...(await syncToolRules({ ...args, dryRun: true })).write,
  ]).toEqual([]);
});

for (const contents of [
  '[[providers]]\nname = "demo"\n',
  "created = 2025-01-01T12:00:00Z\n",
]) {
  test(`managed config preserves ${contents.trim()} from live TOML`, async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "tool-config-"));
    const rootDir = join(homeDir, ".ai");
    const toolConfigPath = join(homeDir, ".codex", "config.toml");
    await Bun.write(
      join(rootDir, "tools", "codex", "config.toml"),
      'model = "sample"\n'
    );
    await Bun.write(toolConfigPath, contents);
    const plan = await planToolConfigSync({
      homeDir,
      rootDir,
      tool: "codex",
      toolConfigPath,
    });
    expect(Bun.TOML.parse(plan.contents!)).toEqual({
      ...Bun.TOML.parse(contents),
      model: "sample",
    });
  });
}

test("local sync_defaults overrides the tracked setting", async () => {
  const root = await mkdtemp(join(tmpdir(), "builtin-config-"));
  await Bun.write(
    join(root, "config.toml"),
    "[builtin]\nsync_defaults = true\n"
  );
  await Bun.write(
    join(root, "config.local.toml"),
    "[builtin]\nsync_defaults = false\n"
  );
  expect(await builtinSyncDefaultsEnabled(root)).toBe(false);
});
