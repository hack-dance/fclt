import { beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluateAgentAudit } from "./agent";

async function capturePrompts(
  files: Record<string, string>,
  tool: "claude" | "codex" = "claude"
): Promise<string[]> {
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
    return prompts;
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
let captured: string[];
beforeAll(async () => {
  captured = await capturePrompts(fixtures, "codex");
  prompts = captured.join("\n");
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
  const demo = captured.find((prompt) => prompt.includes("name: mcp:demo\n"));
  expect(demo).toContain("SERVICE_TOKEN");
  const malformed = captured.find((prompt) =>
    prompt.includes("settings.local.json")
  );
  expect(malformed).toContain("omitted");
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
  const [prompt] = await capturePrompts({
    ".codex/config.toml":
      '[mcp_servers.broken]\nenv = { SERVICE_TOKEN = "fixture-broken"',
  });
  expect(prompt).toContain("mcp:broken");
  expect(prompt).not.toContain("fixture-broken");
  expect(prompt).toContain("omitted");
}, 15_000);

test("agent prompts keep commands and public URLs around inline values", async () => {
  const inputs = await capturePrompts({
    ".ai/skills/demo/SKILL.md": "Run the helper",
    ".ai/skills/demo/scripts/demo.sh": `SERVICE_TOKEN=fixture-leading run-first
SERVICE_TOKEN=fixture-chain; run-second
export SERVICE_TOKEN="prefix"fixture-suffix
curl -H "Authorization: Bearer fixture-header" https://keycloak:8080/mcp
curl -H "X-Auth: Basic fixture-basic" https://example.com/end
echo "\${API_KEY:-fixture-default}" && run-third`,
    ".ai/skills/demo/references/more.yaml": `nested:
  private_key: |2- # example
    first

    fixture-block
  api_keys:
    - fixture-list
  service_token: "first
    fixture-quote"
  sibling: visible`,
    ".ai/skills/demo/references/extra.JSONC": '{"TOKEN": "fixture-broken"',
    ".ai/mcp/mcp.json": JSON.stringify({
      mcpServers: {
        extra: {
          args: ["--api.key", "fixture-dot", "--http:token", "fixture-colon"],
          url: "https://fixture-user:fixture-pass@example.com/api?token=fixture-query",
        },
      },
    }),
  });
  const prompt = inputs.join("\n");
  expect(prompt).not.toContain("fixture-");
  for (const visible of [
    "run-first",
    "run-second",
    "run-third",
    "https://keycloak:8080/mcp",
    "https://example.com/end",
    "example.com/api",
    "visible",
    "omitted",
  ]) {
    expect(prompt).toContain(visible);
  }
}, 15_000);

test("agent prompt explains omitted malformed MCP JSON", async () => {
  const [prompt] = await capturePrompts({
    ".ai/mcp/mcp.json": '{"mcpServers": {"demo": "fixture-invalid"',
  });
  expect(prompt).toContain("mcp.json");
  expect(prompt).toContain("omitted");
  expect(prompt).not.toContain("fixture-invalid");
}, 15_000);

test("agent prompts treat dotenv values separately from shell commands", async () => {
  const [prompt] = await capturePrompts({
    ".ai/skills/demo/SKILL.md": "Run the helper",
    ".ai/skills/demo/references/.env":
      "PASSWORD=correct horse battery staple\nOTHER_TOKEN=first fixture-tail;fixture-end",
    ".ai/skills/demo/references/.env.local":
      '  export SERVICE_TOKEN = "first\nfixture-line"',
    ".ai/skills/demo/assets/example.env": "API_KEY=one&fixture-last",
    ".ai/skills/demo/scripts/run.sh": "PASSWORD=fixture-shell run-helper",
  });
  expect(prompt).toContain("references/.env");
  expect(prompt).toContain("SERVICE_TOKEN");
  expect(prompt).toContain("API_KEY");
  expect(prompt).toContain("run-helper");
  expect(prompt).not.toContain("horse battery staple");
  expect(prompt).not.toContain("fixture-");
}, 15_000);

test("agent prompts omit invalid YAML without using a partial parse", async () => {
  const [prompt] = await capturePrompts({
    ".ai/skills/demo/SKILL.md": "Inspect the settings",
    ".ai/skills/demo/references/config.yaml":
      'a: "unclosed\napi_keys:\n  - fixture-partial\n',
  });
  expect(prompt).not.toContain("fixture-partial");
  expect(prompt).toContain("could not process YAML");
}, 15_000);

test("agent prompts keep commands after authentication schemes", async () => {
  const [prompt] = await capturePrompts({
    ".ai/skills/demo/SKILL.md": "Run basic setup",
    ".ai/skills/demo/scripts/run.sh": `export AUTHORIZATION=Bearer fixture-auth
AUTHORIZATION=Basic fixture-basic run-helper
cmd --authorization Bearer fixture-flag --port 80
cmd --http:token fixture-colon
echo "\${API_KEY:=fixture-default}"`,
  });
  expect(prompt).not.toContain("fixture-");
  expect(prompt).toContain("run-helper");
  expect(prompt).toContain("--port 80");
  expect(prompt).toContain("basic setup");
}, 15_000);

test("agent prompts mask compound shell values and keep following commands", async () => {
  const [prompt] = await capturePrompts({
    ".ai/skills/demo/SKILL.md": "Run the script",
    ".ai/skills/demo/scripts/compound.sh": [
      "API_KEYS=(first-secret second-secret); run-array",
      "PASSWORD=$(printf %s actual-password) run-command",
      'export SERVICE_TOKEN="prefix $(printf "%s" "$(echo fixture-nested)")" && run-nested',
      "API_KEYS+=(\n  'quoted )'\n  fixture-array\n)\nrun-multiline",
      "PASSWORD=`printf %s fixture-backtick` run-legacy",
      "BEARER=$(\n  echo first # )\n  echo fixture-comment\n) run-comment",
      "TOKEN=$".concat("{FALLBACK:-two fixture-default} run-default"),
      "API_TOKEN=$(printf %s fixture-unclosed",
    ].join("\n"),
  });
  expect(prompt).toContain("API_KEYS=<redacted>; run-array");
  expect(prompt).toContain("PASSWORD=<redacted> run-command");
  expect(prompt).toContain("run-nested");
  expect(prompt).toContain("run-multiline");
  expect(prompt).toContain("run-legacy");
  expect(prompt).toContain("run-comment");
  expect(prompt).toContain("run-default");
  expect(prompt).not.toContain("first-secret");
  expect(prompt).not.toContain("second-secret");
  expect(prompt).not.toContain("actual-password");
  expect(prompt).not.toContain("fixture-");
}, 15_000);

test("agent prompts preserve text after enclosed assignments", async () => {
  const [prompt] = await capturePrompts({
    ".ai/skills/demo/SKILL.md":
      "Set `TOKEN=fixture-code` first.\nThen run the helper\nDon't set PASSWORD='fixture-prose'",
    ".ai/skills/demo/scripts/double.sh":
      'curl "https://example.com?token=fixture-double" && curl "https://example.com/end"',
    ".ai/skills/demo/scripts/single.sh":
      "curl 'https://example.com/api?token=fixture-single' https://example.com/next\necho after",
    ".ai/skills/demo/scripts/echo.sh":
      'echo "token=fixture-echo" && run-after\necho next-line',
  });
  expect(prompt).not.toContain("fixture-");
  expect(prompt).toContain("`TOKEN=<redacted>` first.\nThen run the helper");
  expect(prompt).toContain(
    'token=<redacted>" && curl "https://example.com/end"'
  );
  expect(prompt).toContain(
    "token=<redacted>' https://example.com/next\necho after"
  );
  expect(prompt).toContain('token=<redacted>" && run-after\necho next-line');
}, 15_000);

test("agent prompts process TOML supporting files before selecting values", async () => {
  const [prompt] = await capturePrompts({
    ".ai/skills/demo/SKILL.md": "Read the configuration",
    ".ai/skills/demo/references/config.toml": `API_KEYS = ["first-secret", "second-secret"]
[service]
command = "run-service"
"Authorization" = """Bearer
fixture-multiline"""
args = ["--token", "fixture-arg", "--verbose"]`,
    ".ai/skills/demo/assets/invalid.TOML": 'API_KEYS = ["fixture-broken",',
  });
  expect(prompt).toContain("API_KEYS");
  expect(prompt).toContain("run-service");
  expect(prompt).toContain("--verbose");
  expect(prompt).not.toContain("first-secret");
  expect(prompt).not.toContain("second-secret");
  expect(prompt).not.toContain("fixture-");
  expect(prompt).toContain("could not process TOML");
}, 15_000);
