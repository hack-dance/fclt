import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const binary = join(
  import.meta.dir,
  "..",
  "dist",
  process.platform === "win32" ? "fclt.exe" : "fclt"
);

for (const success of [false, true]) {
  test.skipIf(success && !existsSync(binary))(
    `binary verifier removes temporary directories on ${success ? "success" : "failure"}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "verifier-"));
      try {
        const run = Bun.spawnSync(
          [
            process.execPath,
            join(import.meta.dir, "verify-binary.ts"),
            success ? binary : join(root, "missing"),
          ],
          {
            cwd: root,
            env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root },
          }
        );
        if (success) {
          expect(run.exitCode, run.stderr.toString()).toBe(0);
        } else {
          expect(run.exitCode).not.toBe(0);
          expect(run.stderr.toString()).toContain("missing");
        }
        expect(
          (await readdir(root)).filter((name) =>
            name.startsWith("fclt-binary-")
          )
        ).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000
  );
}
