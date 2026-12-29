import { beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluateAgentAudit } from "./agent";

async function capturePrompts(
  files: Record<string, string>,
  tool: "claude" | "codex" = "claude"
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "audit-input-"));
  const home = join(dir, "home");
  try {
    for (const [path, text] of Object.entries(files)) {
      const file = join(home, path);
      await mkdir(dirname(file), { recursive: true });
      await Bun.write(file, text);
    }
    const prompts: string[] = [];
    await evaluateAgentAudit({
      argv: ["--with", tool],
      homeDir: home,
      cwd: dir,
      runner: (_, prompt) => {
        prompts.push(prompt);
        return Promise.resolve({
          output: { passed: true, findings: [], notes: "" },
        });
      },
    });
    return prompts.join("\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const fixtures = {
  ".codex/config.toml": `
[mcp_servers.demo]
command = "demo-server"
args = ["--api-key", "fixture-toml-arg", "--token=fixture-inline-arg", "--port", "8080"]
env = { SERVICE_TOKEN = "fixture-inline-env" }

[mcp_servers.remote]
url = "https://example.com/mcp"
http_headers = { "Authorization" = "Bearer fixture-header" }

[mcp_servers.remote.env]
"QUOTED_TOKEN" = "fixture-quoted"
OTHER_TOKEN = """first
fixture-multiline"""
`,
  ".ai/mcp/mcp.json": JSON.stringify({
    mcpServers: {
      local: {
        command: "local-server",
        args: ["--api-key", "fixture-json-arg", "--mode", "verbose"],
        env: { LOCAL_TOKEN: "fixture-env" },
      },
    },
  }),
  ".ai/skills/demo/SKILL.md": "Run the helper",
  ".ai/skills/demo/scripts/helper.sh": `export SERVICE_TOKEN=fixture-export
  SERVICE_TOKEN=fixture-indent
FOO=1 SERVICE_TOKEN=fixture-prefix cmd
echo done`,
  ".ai/skills/demo/references/config.yaml": "service_token: fixture-yaml",
  ".claude/settings.json": JSON.stringify({
    headers: { Authorization: "Bearer fixture-auth" },
    hooks: { setup: [{ command: "export SERVICE_TOKEN=fixture-hook" }] },
  }),
  ".claude/settings.local.json": '{"SERVICE_TOKEN":"fixture-malformed",',
  ".config/claude/settings.json": JSON.stringify({
    LARGE_TOKEN: "fixture-large",
    description: "x".repeat(200_000),
  }),
};

let prompts: string;
beforeAll(async () => {
  prompts = await capturePrompts(fixtures, "codex");
}, 30_000);

for (const label of [
  "inline-env",
  "quoted",
  "header",
  "multiline",
  "toml-arg",
  "inline-arg",
  "json-arg",
  "export",
  "indent",
  "prefix",
  "yaml",
  "auth",
  "hook",
  "malformed",
  "large",
]) {
  test(`agent prompts omit the ${label} value`, () => {
    expect(prompts.includes(`fixture-${label}`)).toBe(false);
  });
}

test("agent prompts retain useful context and explain omissions", () => {
  for (const visible of [
    "demo-server",
    "local-server",
    "verbose",
    "8080",
    "https://example.com/mcp",
    "SERVICE_TOKEN",
    "QUOTED_TOKEN",
    "OTHER_TOKEN",
    "LOCAL_TOKEN",
    "Authorization",
    "echo done",
    "FOO=1",
    "cmd",
    "export SERVICE_TOKEN",
    "config.yaml",
    "settings.local.json",
    "service_token",
    "LARGE_TOKEN",
    "omitted",
  ]) {
    expect(prompts.includes(visible), visible).toBe(true);
  }
  expect(prompts.includes("fixture-env")).toBe(false);
  expect(prompts.length).toBeLessThan(220_000);
});

test("agent prompt explains omitted invalid TOML", async () => {
  const prompt = await capturePrompts({
    ".codex/config.toml":
      '[mcp_servers.broken]\nenv = { SERVICE_TOKEN = "fixture-broken"',
  });
  expect(prompt).toContain("mcp:broken");
  expect(prompt).not.toContain("fixture-broken");
  expect(prompt).toContain("omitted");
}, 15_000);
