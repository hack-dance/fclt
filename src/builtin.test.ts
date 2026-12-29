import { expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  facultBuiltinCodexPluginRoot,
  facultBuiltinPackRoot,
  OPERATING_MODEL_AGENTS_GLOBAL_TEMPLATE,
} from "./builtin";
import {
  BUILTIN_FCLT_CODEX_PLUGIN_BINARY_FILES,
  BUILTIN_FCLT_CODEX_PLUGIN_FILES,
  BUILTIN_OPERATING_MODEL_FILES,
} from "./builtin-assets";

test("npm package includes builtin operating-model assets", async () => {
  const packageJson = JSON.parse(await readFile("package.json", "utf8")) as {
    files?: string[];
  };

  expect(packageJson.files).toContain("assets/**/*.md");
  expect(packageJson.files).toContain("assets/**/*.toml");
  expect(packageJson.files).toContain("plugins/fclt/**/*.cjs");
  expect(packageJson.files).toContain("plugins/fclt/**/*.png");
  expect(
    await Bun.file(
      join(facultBuiltinPackRoot(), "instructions", "EVOLUTION.md")
    ).exists()
  ).toBe(true);
  expect(
    await Bun.file(
      join(facultBuiltinPackRoot(), "agents", "evolution-planner", "agent.toml")
    ).exists()
  ).toBe(true);
  expect(
    await Bun.file(
      join(facultBuiltinPackRoot(), OPERATING_MODEL_AGENTS_GLOBAL_TEMPLATE)
    ).exists()
  ).toBe(true);
  expect(
    await Bun.file(join(facultBuiltinPackRoot(), "AGENTS.global.md")).exists()
  ).toBe(false);
});

test("embedded builtin assets match source pack files", async () => {
  const root = facultBuiltinPackRoot();
  for (const [relativePath, content] of Object.entries(
    BUILTIN_OPERATING_MODEL_FILES
  )) {
    expect(await Bun.file(join(root, relativePath)).text()).toBe(content);
  }
});

test("embedded builtin codex plugin assets match source plugin files", async () => {
  const root = facultBuiltinCodexPluginRoot();
  for (const [relativePath, content] of Object.entries(
    BUILTIN_FCLT_CODEX_PLUGIN_FILES
  )) {
    expect(await Bun.file(join(root, relativePath)).text()).toBe(content);
  }
  for (const [relativePath, base64] of Object.entries(
    BUILTIN_FCLT_CODEX_PLUGIN_BINARY_FILES
  )) {
    expect(
      Buffer.from(await Bun.file(join(root, relativePath)).arrayBuffer())
    ).toEqual(Buffer.from(base64, "base64"));
  }
});

test("fresh operating-model installs include referenced verification guidance", async () => {
  const home = await mkdtemp(join(tmpdir(), "builtin-guidance-"));
  const result = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "index.ts"),
      "templates",
      "init",
      "operating-model",
      "--global",
    ],
    { cwd: home, env: { ...process.env, HOME: home } }
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const dir = join(home, ".ai", "instructions");
  const missing: string[] = [];
  for (const name of ["FEEDBACK_LOOPS.md", "VERIFICATION.md"]) {
    if (!(await Bun.file(join(dir, name)).exists())) {
      missing.push(name);
    }
  }
  expect(missing).toEqual([]);
});

test("every pack and plugin asset is embedded", async () => {
  for (const [root, files] of [
    [facultBuiltinPackRoot(), BUILTIN_OPERATING_MODEL_FILES],
    [
      facultBuiltinCodexPluginRoot(),
      {
        ...BUILTIN_FCLT_CODEX_PLUGIN_FILES,
        ...BUILTIN_FCLT_CODEX_PLUGIN_BINARY_FILES,
      },
    ],
  ] as const) {
    const paths = await Array.fromAsync(
      new Bun.Glob("**/*.{md,cjs,js,json,toml,png}").scan({
        cwd: root,
        dot: true,
        onlyFiles: true,
      })
    );
    expect(paths.map((p) => p.replaceAll("\\", "/")).sort()).toEqual(
      Object.keys(files).sort()
    );
  }
});
