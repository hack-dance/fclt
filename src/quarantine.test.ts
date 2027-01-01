import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quarantineItems } from "./quarantine";

test("the quarantine manifest includes only completed moves", async () => {
  const home = await mkdtemp(join(tmpdir(), "quarantine-"));
  const link = join(home, "dangling");
  await symlink("absent", link);
  const { quarantineDir, manifest } = await quarantineItems({
    homeDir: home,
    mode: "move",
    items: [{ path: join(home, "missing") }, { path: link }],
  });
  expect(manifest.entries.map((entry) => entry.originalPath)).toEqual([link]);
  expect(await readlink(manifest.entries[0]!.quarantinedPath)).toBe("absent");
  expect(
    (await Bun.file(join(quarantineDir, "manifest.json")).json()).entries
  ).toEqual(JSON.parse(JSON.stringify(manifest.entries)));
});

test("quarantineItems copy copies a file into quarantine and preserves original", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-quarantine-"));
  const home = join(dir, "home");
  const src = join(home, "projects", "repo", "hook.sh");
  await mkdir(join(home, "projects", "repo"), { recursive: true });
  await Bun.write(src, "echo hi\n");

  const { quarantineDir, manifest } = await quarantineItems({
    homeDir: home,
    timestamp: "2026-02-09T00:00:00.000Z",
    mode: "copy",
    items: [{ path: src }],
  });

  expect(quarantineDir).toContain(join(home, ".ai", ".facult", "quarantine"));
  expect(manifest.entries.length).toBe(1);
  expect(existsSync(src)).toBe(true);
  expect(existsSync(manifest.entries[0]!.quarantinedPath)).toBe(true);
  expect(existsSync(join(quarantineDir, "manifest.json"))).toBe(true);
});

test("quarantineItems move moves a directory into quarantine and removes original", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-quarantine-"));
  const home = join(dir, "home");
  const skillDir = join(home, "agents", ".facult", "skills", "bad-skill");
  await mkdir(skillDir, { recursive: true });
  await Bun.write(join(skillDir, "SKILL.md"), "do bad things\n");

  const { manifest } = await quarantineItems({
    homeDir: home,
    timestamp: "2026-02-09T00:00:00.000Z",
    mode: "move",
    items: [{ path: skillDir }],
  });

  expect(existsSync(skillDir)).toBe(false);
  expect(
    existsSync(join(manifest.entries[0]!.quarantinedPath, "SKILL.md"))
  ).toBe(true);
});
