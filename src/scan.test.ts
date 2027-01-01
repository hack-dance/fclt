import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeClaudeOAuthTokens } from "../test/anthropic-token-fixtures";
import { scan } from "./scan";

function fixturePath(rel: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "test", "fixtures", rel);
}

test("scan includeConfigFrom reads scanFrom roots from ~/.ai/.facult/config.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");
  const projects = join(home, "projects");
  const repo = join(projects, "repo1");

  await mkdir(join(repo, ".git"), { recursive: true });
  await Bun.write(join(repo, "AGENTS.md"), "Hello\n");
  await Bun.write(join(repo, "CLAUDE.md"), "Claude\n");
  await Bun.write(join(repo, ".cursorrules"), "Rules\n");

  const cfgDir = join(home, ".ai", ".facult");
  await mkdir(cfgDir, { recursive: true });
  await Bun.write(
    join(cfgDir, "config.json"),
    JSON.stringify({ scanFrom: ["~/projects"] }, null, 2)
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: true,
  });

  const allAssets = res.sources.flatMap((s) => s.assets.files);
  expect(
    allAssets.some(
      (a) =>
        a.kind === "agents-instructions" && a.path === join(repo, "AGENTS.md")
    )
  ).toBe(true);
  expect(
    allAssets.some(
      (a) =>
        a.kind === "claude-instructions" && a.path === join(repo, "CLAUDE.md")
    )
  ).toBe(true);
  expect(
    allAssets.some(
      (a) =>
        a.kind === "cursor-rules-file" && a.path === join(repo, ".cursorrules")
    )
  ).toBe(true);
});

test("scan uses an exact supplied config without rereading the on-disk config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-exact-config-"));
  const home = join(dir, "home");
  const diskRepo = join(home, "disk-projects", "repo");
  const suppliedRepo = join(home, "supplied-projects", "repo");
  await mkdir(join(diskRepo, ".git"), { recursive: true });
  await mkdir(join(suppliedRepo, ".git"), { recursive: true });
  await Bun.write(join(diskRepo, "AGENTS.md"), "disk\n");
  await Bun.write(join(suppliedRepo, "AGENTS.md"), "supplied\n");
  await mkdir(join(home, ".ai", ".facult"), { recursive: true });
  await Bun.write(
    join(home, ".ai", ".facult", "config.json"),
    JSON.stringify({ scanFrom: ["~/disk-projects"] })
  );

  const result = await scan([], {
    canonicalRoot: join(home, ".ai"),
    configFrom: { scanFrom: ["~/supplied-projects"] },
    cwd: dir,
    homeDir: home,
    includeConfigFrom: true,
  });
  const fromAssets = result.sources
    .filter((source) => source.id.startsWith("from-"))
    .flatMap((source) => source.assets.files.map((asset) => asset.path));
  expect(fromAssets).toContain(join(suppliedRepo, "AGENTS.md"));
  expect(fromAssets).not.toContain(join(diskRepo, "AGENTS.md"));
});

test("scan --json does not persist global scan state unless requested", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-json-"));
  const home = join(dir, "home");
  const repo = join(dir, "repo");

  await mkdir(repo, { recursive: true });
  await Bun.write(join(repo, "AGENTS.md"), "Hello\n");

  const proc = Bun.spawn(
    [
      "bun",
      "run",
      "./src/index.ts",
      "scan",
      "--from",
      repo,
      "--from-max-visits",
      "10",
      "--json",
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  expect(code).toBe(0);
  expect(err).toBe("");
  expect(JSON.parse(out).sources.length).toBeGreaterThan(0);
  expect(
    await Bun.file(join(home, ".ai", ".facult", "sources.json")).exists()
  ).toBe(false);
});

test("scan does not read scanFrom roots when includeConfigFrom is false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");
  const projects = join(home, "projects");
  const repo = join(projects, "repo1");

  await mkdir(join(repo, ".git"), { recursive: true });
  await Bun.write(join(repo, "AGENTS.md"), "Hello\n");

  const cfgDir = join(home, ".ai", ".facult");
  await mkdir(cfgDir, { recursive: true });
  await Bun.write(
    join(cfgDir, "config.json"),
    JSON.stringify({ scanFrom: ["~/projects"] }, null, 2)
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
  });

  const allAssets = res.sources.flatMap((s) => s.assets.files);
  expect(allAssets.some((a) => a.path === join(repo, "AGENTS.md"))).toBe(false);
});

test("scan --from detects git hooks when .git is a file (git worktree)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const repo = join(dir, "repo1");
  const gitDir = join(dir, "repo1.gitdir");
  await mkdir(join(gitDir, "hooks"), { recursive: true });
  await Bun.write(join(gitDir, "hooks", "pre-commit"), "#!/bin/sh\necho ok\n");

  await mkdir(repo, { recursive: true });
  // Worktree-style .git file pointing to the actual gitdir.
  await Bun.write(join(repo, ".git"), "gitdir: ../repo1.gitdir\n");

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    includeGitHooks: true,
    from: [dir],
  });

  const fromSource = res.sources.find((s) => s.id === "from-1");
  expect(fromSource).toBeTruthy();

  const hooks = fromSource?.assets.files.filter((f) => f.kind === "git-hook");
  expect(
    hooks?.some((h) => h.path === join(gitDir, "hooks", "pre-commit"))
  ).toBe(true);
});

test("scan --from detects instruction files inside known tool dot-dirs (e.g. .codex/AGENTS.md)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const toolDir = join(dir, ".codex");
  await mkdir(toolDir, { recursive: true });
  await Bun.write(join(toolDir, "AGENTS.md"), "hello\n");

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [dir],
  });

  const allAssets = res.sources.flatMap((s) => s.assets.files);
  expect(
    allAssets.some(
      (a) =>
        a.kind === "agents-instructions" &&
        a.path === join(toolDir, "AGENTS.md")
    )
  ).toBe(true);
});

test("scan --from detects Factory tool surfaces", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const toolDir = join(dir, ".factory");
  await mkdir(join(toolDir, "skills", "alpha"), { recursive: true });
  await Bun.write(join(toolDir, "AGENTS.md"), "factory override\n");
  await Bun.write(
    join(toolDir, "mcp.json"),
    '{"mcpServers":{"alpha":{"url":"https://example.com/mcp","type":"http"}}}\n'
  );
  await Bun.write(join(toolDir, "skills", "alpha", "SKILL.md"), "# Alpha\n");

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [dir],
  });

  const allAssets = res.sources.flatMap((s) => s.assets.files);
  expect(
    allAssets.some(
      (a) =>
        a.kind === "agents-instructions" &&
        a.path === join(toolDir, "AGENTS.md")
    )
  ).toBe(true);

  const allSkillPaths = res.sources.flatMap((s) => s.skills.entries ?? []);
  expect(allSkillPaths).toContain(join(toolDir, "skills", "alpha"));

  const allMcpPaths = res.sources.flatMap((s) =>
    s.mcp.configs.map((cfg) => cfg.path)
  );
  expect(allMcpPaths).toContain(join(toolDir, "mcp.json"));
});

test("scan uses the runtime-active MCP container for mixed JSON configs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");
  const toolDir = join(dir, ".factory");
  const configPath = join(toolDir, "mcp.json");
  await mkdir(toolDir, { recursive: true });
  await Bun.write(
    configPath,
    `${JSON.stringify({
      servers: { active: { command: "active-command" } },
      "mcp.servers": { inactive: { command: "inactive-command" } },
    })}\n`
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [dir],
  });
  const config = res.sources
    .flatMap((source) => source.mcp.configs)
    .find((candidate) => candidate.path === configPath);
  expect(config?.servers).toEqual(["active"]);
});

test("scan --from discovers per-project .vscode/settings.json MCP servers (JSONC)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const repo = join(dir, "repo1");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, ".vscode"), { recursive: true });
  await Bun.write(
    join(repo, ".vscode", "settings.json"),
    `{\n  // comment\n  "cursor.mcpServers": {\n    "local": { "command": "node", "args": ["server.js"] },\n  }\n}\n`
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [dir],
  });

  const fromSource = res.sources.find((s) => s.id === "from-1");
  expect(fromSource).toBeTruthy();

  const cfg = fromSource?.mcp.configs.find(
    (c) => c.path === join(repo, ".vscode", "settings.json")
  );
  expect(cfg).toBeTruthy();
  expect(cfg?.servers).toEqual(["local"]);
});

test("scan summarizes Claude settings hooks + permissions (fixture)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const settingsPath = join(home, ".claude", "settings.json");
  await mkdir(join(home, ".claude"), { recursive: true });
  await Bun.write(
    settingsPath,
    await Bun.file(fixturePath("claude/settings.json")).text()
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
  });

  const claude = res.sources.find((s) => s.id === "claude");
  expect(claude).toBeTruthy();

  const asset = claude?.assets.files.find(
    (f) => f.kind === "claude-settings" && f.path === settingsPath
  );
  expect(asset).toBeTruthy();
  expect(asset?.summary?.hookEvents).toEqual(["postToolUse", "preToolUse"]);
  expect(
    (asset?.summary?.hookCommands as unknown[]).some((c) =>
      String(c).includes("<redacted>")
    )
  ).toBe(true);
  expect(
    (asset?.summary?.hookCommands as unknown[]).some((c) =>
      String(c).includes("sk-")
    )
  ).toBe(false);
  expect(asset?.summary?.hookTypes).toEqual(["command"]);
  expect(asset?.summary?.permissionsAllowCount).toBe(2);
});

test("scan summarizes Cursor project hooks.json (fixture)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const hooksPath = join(dir, ".cursor", "hooks.json");
  await mkdir(join(dir, ".cursor"), { recursive: true });
  await Bun.write(
    hooksPath,
    await Bun.file(fixturePath("cursor/hooks.json")).text()
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
  });

  const cursorProject = res.sources.find((s) => s.id === "cursor-project");
  expect(cursorProject).toBeTruthy();

  const asset = cursorProject?.assets.files.find(
    (f) => f.kind === "cursor-hook" && f.path === hooksPath
  );
  expect(asset).toBeTruthy();
  expect(asset?.summary?.hookEvents).toEqual(["postCommit", "preCommit"]);
  expect(
    (asset?.summary?.hookCommands as unknown[]).some((c) =>
      String(c).includes("<redacted>")
    )
  ).toBe(true);
  expect(
    (asset?.summary?.hookCommands as unknown[]).some((c) =>
      String(c).includes("github_pat_")
    )
  ).toBe(false);
});

test("scan masks whole Claude OAuth tokens in hook commands", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");
  const hooksPath = join(dir, ".cursor", "hooks.json");
  await mkdir(join(dir, ".cursor"), { recursive: true });
  await Bun.write(
    hooksPath,
    JSON.stringify({
      hooks: {
        preCommit: [{ command: `echo ${fakeClaudeOAuthTokens.join(" ")}` }],
      },
    })
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
  });

  const hooks = res.sources
    .find((source) => source.id === "cursor-project")
    ?.assets.files.find((asset) => asset.path === hooksPath);
  expect(hooks?.summary?.hookCommands).toEqual(["echo <redacted> <redacted>"]);
});

test("default scan records MCP config parse errors for invalid JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const mcpPath = join(home, ".cursor", "mcp.json");
  await mkdir(join(home, ".cursor"), { recursive: true });
  await Bun.write(
    mcpPath,
    await Bun.file(fixturePath("json/invalid.json")).text()
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
  });

  const cursor = res.sources.find((s) => s.id === "cursor");
  expect(cursor).toBeTruthy();

  const cfg = cursor?.mcp.configs.find((c) => c.path === mcpPath);
  expect(cfg).toBeTruthy();
  expect(cfg?.error && cfg.error.length > 0).toBe(true);
});

test("default scan records optional config read errors per file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-read-errors-"));
  const home = join(dir, "home");
  const jsonPath = join(home, ".cursor", "mcp.json");
  const tomlPath = join(home, ".codex", "config.toml");
  const assetPath = join(home, ".claude", "settings.json");
  for (const path of [jsonPath, tomlPath, assetPath]) {
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, "{}\n");
  }
  const unreadablePaths = new Set([jsonPath, tomlPath, assetPath]);

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
    readText: async (path) => {
      if (unreadablePaths.has(path)) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return await Bun.file(path).text();
    },
  });

  const configs = res.sources.flatMap((source) => source.mcp.configs);
  const assets = res.sources.flatMap((source) => source.assets.files);
  expect(configs.find((config) => config.path === jsonPath)?.error).toContain(
    "permission denied"
  );
  expect(configs.find((config) => config.path === tomlPath)?.error).toContain(
    "permission denied"
  );
  expect(assets.find((asset) => asset.path === assetPath)?.error).toContain(
    "permission denied"
  );
});

test("scan --from sets truncated + warnings when exceeding maxResults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const root = join(dir, "root");
  for (let i = 0; i < 10; i += 1) {
    const p = join(root, `proj-${i}`);
    await mkdir(p, { recursive: true });
    await Bun.write(join(p, "SKILL.md"), `skill ${i}\n`);
  }

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [root],
    fromOptions: {
      ignoreDirNames: [],
      maxVisits: 1000,
      maxResults: 3,
    },
  });

  const fromSource = res.sources.find((s) => s.id === "from-1");
  expect(fromSource).toBeTruthy();
  expect(fromSource?.truncated).toBe(true);
  expect(
    (fromSource?.warnings ?? []).some((w) =>
      w.includes("exceeded maxResults=3")
    )
  ).toBe(true);
});

test("scan --from sets truncated + warnings when exceeding maxVisits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const root = join(dir, "root");
  await mkdir(join(root, "child"), { recursive: true });
  await Bun.write(join(root, "child", "SKILL.md"), "x\n");

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [root],
    fromOptions: {
      ignoreDirNames: [],
      maxVisits: 1,
      maxResults: 1000,
    },
  });

  const fromSource = res.sources.find((s) => s.id === "from-1");
  expect(fromSource).toBeTruthy();
  expect(fromSource?.truncated).toBe(true);
  expect(
    (fromSource?.warnings ?? []).some((w) => w.includes("exceeded maxVisits=1"))
  ).toBe(true);
});

test("scan --from respects ignoreDirNames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const root = join(dir, "root");
  await mkdir(join(root, "vendor"), { recursive: true });
  await Bun.write(join(root, "vendor", "SKILL.md"), "ignored\n");

  await mkdir(join(root, "keep"), { recursive: true });
  await Bun.write(join(root, "keep", "SKILL.md"), "kept\n");

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [root],
    fromOptions: {
      ignoreDirNames: ["vendor"],
      maxVisits: 1000,
      maxResults: 1000,
    },
  });

  const fromSource = res.sources.find((s) => s.id === "from-1");
  expect(fromSource).toBeTruthy();

  const entries = fromSource?.skills.entries ?? [];
  expect(entries.some((p) => p.includes(`${join("root", "vendor")}`))).toBe(
    false
  );
  expect(entries.some((p) => p.includes(`${join("root", "keep")}`))).toBe(true);
});

test("scan --from handles unreadable directories gracefully", async () => {
  if (process.platform === "win32") {
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const root = join(dir, "root");
  const ok = join(root, "ok");
  const unreadable = join(root, "unreadable");
  await mkdir(ok, { recursive: true });
  await Bun.write(join(ok, "AGENTS.md"), "hello\n");

  await mkdir(unreadable, { recursive: true });
  await Bun.write(join(unreadable, "SKILL.md"), "nope\n");

  await chmod(unreadable, 0o000);
  try {
    const res = await scan([], {
      cwd: dir,
      homeDir: home,
      includeConfigFrom: false,
      from: [root],
      fromOptions: {
        ignoreDirNames: [],
        maxVisits: 1000,
        maxResults: 1000,
      },
    });

    const allAssets = res.sources.flatMap((s) => s.assets.files);
    expect(allAssets.some((a) => a.path === join(ok, "AGENTS.md"))).toBe(true);
  } finally {
    // Restore permissions so the temp dir can be cleaned up.
    await chmod(unreadable, 0o700).catch(() => undefined);
  }
});

test("scan --from ignores *_node_modules trees (docker volumes) by default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const root = join(dir, "root");
  const vol = join(
    root,
    "event-agent_node_modules",
    "react-dropzone",
    ".husky"
  );
  await mkdir(vol, { recursive: true });
  const hook = join(vol, "pre-commit");
  await Bun.write(hook, "#!/bin/sh\necho nope\n");

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [root],
  });

  const fromSource = res.sources.find((s) => s.id === "from-1");
  expect(fromSource).toBeTruthy();
  const husky = (fromSource?.assets.files ?? []).filter(
    (f) => f.kind === "husky"
  );
  expect(husky.length).toBe(0);
});

test("default scan discovers Windows-style VS Code settings.json MCP servers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const settingsDir = join(home, "AppData", "Roaming", "Code", "User");
  await mkdir(settingsDir, { recursive: true });
  const settingsPath = join(settingsDir, "settings.json");
  await Bun.write(
    settingsPath,
    `{\n  "mcpServers": {\n    "filesystem": { "command": "node", "args": ["server.js"] }\n  }\n}\n`
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
  });

  const vscode = res.sources.find((s) => s.id === "vscode");
  expect(vscode).toBeTruthy();

  const cfg = vscode?.mcp.configs.find((c) => c.path === settingsPath);
  expect(cfg).toBeTruthy();
  expect(cfg?.servers).toEqual(["filesystem"]);
});

test("default scan discovers Windows-style Cursor settings.json MCP servers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "facult-scan-"));
  const home = join(dir, "home");

  const settingsDir = join(home, "AppData", "Roaming", "Cursor", "User");
  await mkdir(settingsDir, { recursive: true });
  const settingsPath = join(settingsDir, "settings.json");
  await Bun.write(
    settingsPath,
    `{\n  "cursor.mcpServers": {\n    "local": { "command": "node", "args": ["server.js"] }\n  }\n}\n`
  );

  const res = await scan([], {
    cwd: dir,
    homeDir: home,
    includeConfigFrom: false,
    from: [],
  });

  const cursor = res.sources.find((s) => s.id === "cursor");
  expect(cursor).toBeTruthy();

  const cfg = cursor?.mcp.configs.find((c) => c.path === settingsPath);
  expect(cfg).toBeTruthy();
  expect(cfg?.servers).toEqual(["local"]);
});

for (const file of [".git", "commondir"]) {
  test(`tracked scan reports a worktree read failure for ${file}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "scan-worktree-"));
    const repo = join(dir, "repo");
    const gitDir = join(dir, "metadata");
    const home = join(dir, "home");
    await Bun.write(join(repo, ".git"), "gitdir: ../metadata\n");
    await Bun.write(join(gitDir, "commondir"), "../common\n");
    await Bun.write(join(dir, "common", "hooks", "pre-commit"), "echo ok\n");
    const unreadable = file === ".git" ? join(repo, file) : join(gitDir, file);
    let attempted = false;
    const result = scan([], {
      cwd: dir,
      homeDir: home,
      from: [repo],
      includeConfigFrom: false,
      includeGitHooks: true,
      readText: async (path) => {
        if (path === unreadable) {
          attempted = true;
          throw new Error("metadata unavailable");
        }
        return await Bun.file(path).text();
      },
    });
    const failure = await result.then(
      () => null,
      (error: Error) => error
    );
    expect(attempted).toBe(true);
    expect(failure?.message).toContain("metadata unavailable");
  });
}

test("reports truncated Claude plugin hook discovery", async () => {
  const home = await mkdtemp(join(tmpdir(), "scan-limit-"));
  const plugins = join(home, ".claude", "plugins");
  const installPath = join(plugins, "cache", "sample", "1");
  await Bun.write(
    join(plugins, "installed_plugins.json"),
    JSON.stringify({ plugins: { sample: [{ installPath }] } })
  );
  await mkdir(join(installPath, "hooks"), { recursive: true });
  for (let index = 0; index < 501; index += 1) {
    await Bun.write(
      join(installPath, "hooks", `hook-${index}.sh`),
      "echo ok\n"
    );
  }
  const result = await scan([], {
    cwd: home,
    homeDir: home,
    includeConfigFrom: false,
  });
  const files = result.sources.flatMap((s) =>
    s.assets.files.filter((f) => f.kind === "claude-plugin-hook")
  );
  expect(files).toHaveLength(500);
  const pluginsSource = result.sources.find(
    (source) => source.id === "claude-plugins"
  );
  expect(pluginsSource?.truncated).toBe(true);
  expect(pluginsSource?.warnings?.join(" ")).toContain("500 hook");
});
