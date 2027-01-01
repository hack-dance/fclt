import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "migration retries a failed copy instead of accepting a partial store",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "migrate-"));
    const legacy = join(home, "legacy");
    const source = join(legacy, "skills", "sample", "SKILL.md");
    await mkdir(join(legacy, "skills", "sample"), { recursive: true });
    await Bun.write(source, "# Example");
    const migrate = () =>
      Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "index.ts"),
          "migrate",
          "--from",
          legacy,
        ],
        {
          cwd: home,
          env: { ...process.env, HOME: home },
        }
      );
    await chmod(source, 0);
    try {
      const first = migrate();
      expect(first.exitCode).not.toBe(0);
      expect(first.stderr.toString()).toContain("EACCES");
    } finally {
      await chmod(source, 0o600);
    }
    const retry = migrate();
    expect(retry.exitCode).toBe(0);
    expect(retry.stdout.toString()).not.toContain("Nothing to do");
    expect(
      await readFile(join(home, ".ai", "skills", "sample", "SKILL.md"), "utf8")
    ).toBe("# Example");
    expect(
      (await readdir(home)).filter((name) => name.startsWith(".ai-migrate-"))
    ).toEqual([]);
  }
);

test("migration creates a missing parent for its destination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "migration-parent-"));
  const home = join(dir, "home");
  const legacy = join(dir, "legacy");
  await Bun.write(join(legacy, "skills", "sample", "SKILL.md"), "Example");
  const result = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "index.ts"),
      "migrate",
      "--from",
      legacy,
    ],
    { cwd: dir, env: { ...process.env, HOME: home, USERPROFILE: home } }
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(
    await readFile(join(home, ".ai", "skills", "sample", "SKILL.md"), "utf8")
  ).toBe("Example");
});
