import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AiWritebackRecord, addWriteback, aiCommand } from "./ai";
import {
  sequentialTestArtifactIds,
  setArtifactIdGeneratorForTests,
} from "./ai-ids";
import { facultAiWritebackQueuePath } from "./paths";

let tempHome: string | null = null;
const originalHome = process.env.HOME;
const originalRoot = process.env.FACULT_ROOT_DIR;
const originalRootScope = process.env.FACULT_ROOT_SCOPE;
const originalLocalState = process.env.FACULT_LOCAL_STATE_DIR;
const originalCwd = process.cwd();
const proposalEvidenceArgs = (ref: string) => ["--evidence", `session:${ref}`];
const allowEmptyEvidenceArgs = ["--allow-empty-evidence"];

async function makeTempHome(): Promise<string> {
  const dir = join(
    tmpdir(),
    "fclt-ai-cli-tests",
    `ai-cli-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  await mkdir(dir, { recursive: true });
  return dir;
}

async function captureConsole(fn: () => Promise<void>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const prevLog = console.log;
  const prevError = console.error;
  const prevWrite = process.stdout.write;
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ) => {
    logs.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
    );
    const done =
      typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return true;
  }) as typeof process.stdout.write;
  console.log = (...args: Parameters<typeof console.log>) => {
    logs.push(args.map((value) => String(value)).join(" "));
  };
  console.error = (...args: Parameters<typeof console.error>) => {
    errors.push(args.map((value) => String(value)).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = prevLog;
    console.error = prevError;
    process.stdout.write = prevWrite;
  }
  return { logs, errors };
}

beforeEach(() => {
  setArtifactIdGeneratorForTests(sequentialTestArtifactIds());
});

afterEach(async () => {
  setArtifactIdGeneratorForTests(null);
  process.chdir(originalCwd);
  for (const [key, value] of Object.entries({
    HOME: originalHome,
    FACULT_ROOT_DIR: originalRoot,
    FACULT_ROOT_SCOPE: originalRootScope,
    FACULT_LOCAL_STATE_DIR: originalLocalState,
  })) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  process.exitCode = 0;
  if (tempHome) {
    await rm(tempHome, { recursive: true, force: true });
  }
  tempHome = null;
});

describe("ai CLI", () => {
  it.each([
    false,
    true,
  ])("skips malformed queue lines and warns only on stderr (json=%s)", async (json) => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    process.env.FACULT_LOCAL_STATE_DIR = join(tempHome, "state");
    process.chdir(tempHome);
    const records: AiWritebackRecord[] = [];
    for (const summary of ["First good record", "Second good record"]) {
      records.push(
        await addWriteback({
          homeDir: tempHome,
          rootDir,
          kind: "capability_gap",
          summary,
          evidence: [{ type: "session", ref: "malformed-queue-test" }],
        })
      );
    }
    const queuePath = facultAiWritebackQueuePath(tempHome, rootDir);
    const content = [
      JSON.stringify(records[0]),
      "",
      "{invalid-queue-record",
      JSON.stringify(records[1]),
      "",
    ].join("\n");
    await Bun.write(queuePath, content);

    const out = await captureConsole(async () => {
      await aiCommand(["writeback", "list", ...(json ? ["--json"] : [])]);
    });

    expect(process.exitCode ?? 0).toBe(0);
    expect(out.errors).toEqual([
      `Warning: skipping invalid JSON in ${queuePath} at line 3`,
    ]);
    const stdout = out.logs.join("\n");
    expect(stdout).not.toContain("Warning:");
    expect(stdout).not.toContain("invalid-queue-record");
    if (json) {
      expect(JSON.parse(stdout)).toEqual(JSON.parse(JSON.stringify(records)));
    } else {
      for (const record of records) {
        expect(stdout).toContain(record.id);
        expect(stdout).toContain(record.summary);
      }
    }
    expect(await Bun.file(queuePath).text()).toBe(content);
  });

  it("repairs a configured scheduler through the CLI without activating it", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    process.env.FACULT_ROOT_DIR = join(tempHome, ".ai");
    process.env.FACULT_LOCAL_STATE_DIR = join(tempHome, "state");
    process.chdir(tempHome);
    const { enableEvolutionLoop } = await import("./evolution-loop");
    const { facultCodexAutomationOwnershipPath } = await import("./paths");
    const enabled = await enableEvolutionLoop({
      homeDir: tempHome,
      rootDir: process.env.FACULT_ROOT_DIR,
      scope: "global",
    });
    const path = join(enabled.automationPath, "automation.toml");
    const current = (await Bun.file(path).text())
      .replace('managed_by = "fclt-evolution-loop"\n', "")
      .replace('status = "ACTIVE"', 'status = "PAUSED"');
    await Bun.write(path, current);
    await rm(
      facultCodexAutomationOwnershipPath(
        tempHome,
        enabled.config.automationName
      )
    );
    const preview = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "repair-scheduler",
        "--global",
        "--dry-run",
        "--json",
      ]);
    });
    expect(preview.errors).toEqual([]);
    expect(JSON.parse(preview.logs.join("\n"))).toMatchObject({
      repaired: false,
      status: "PAUSED",
    });
    const applied = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "repair-scheduler",
        "--global",
        "--approve",
        "--json",
      ]);
    });
    expect(applied.errors).toEqual([]);
    expect(JSON.parse(applied.logs.join("\n"))).toMatchObject({
      repaired: true,
      status: "PAUSED",
    });
    expect(await Bun.file(path).text()).toBe(current);
  });

  it("returns JSON recovery when the loop fails before a report exists", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    process.env.FACULT_ROOT_DIR = join(tempHome, ".ai");
    process.chdir(tempHome);
    const out = await captureConsole(async () => {
      await aiCommand(["loop", "run", "--global", "--json"]);
    });
    expect(out.errors).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.logs.join("\n"))).toMatchObject({
      status: "failed",
      phase: "command",
      queueAvailable: false,
      error: expect.stringContaining("disabled"),
      recovery: expect.stringContaining("preflight"),
    });
  });

  it.each([
    "run",
    "preflight",
  ])("returns JSON for %s context resolution failures", async (sub) => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    Reflect.deleteProperty(process.env, "FACULT_ROOT_DIR");
    Reflect.deleteProperty(process.env, "FACULT_ROOT_SCOPE");
    process.chdir(tempHome);
    const out = await captureConsole(async () => {
      await aiCommand(["loop", sub, "--project", "--json"]);
    });
    expect(out.errors).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.logs.join("\n"))).toMatchObject({
      status: "failed",
      phase: "command",
      queueAvailable: false,
      error: expect.any(String),
    });
  });

  it("reports a disabled preflight without invoking the loop", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    process.env.FACULT_ROOT_DIR = join(tempHome, ".ai");
    process.chdir(tempHome);
    const out = await captureConsole(async () => {
      await aiCommand(["loop", "preflight", "--global", "--json"]);
    });
    expect(out.errors).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(out.logs.join("\n"))).toMatchObject({
      status: "blocked",
      enabled: false,
      loopInvoked: false,
    });
  });

  it("routes read-only source tools through the ai namespace with a custom global root", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, "custom-capability");
    process.chdir(tempHome);
    const recipe = await captureConsole(async () => {
      await aiCommand([
        "review",
        "sources",
        "init",
        "--id",
        "notes",
        "--type",
        "markdown",
        "--path",
        "notes/*.md",
        "--file-root",
        "home",
        "--root",
        rootDir,
        "--global",
        "--json",
      ]);
    });
    expect(recipe.errors).toEqual([]);
    const entry = JSON.parse(recipe.logs.join("\n"));
    expect(entry).toMatchObject({
      configPath: join(rootDir, "reconciliation.json"),
      writes: [],
      source: { id: "notes", root: "home" },
    });
    expect(await Bun.file(entry.configPath).exists()).toBe(false);
    await Bun.write(
      entry.configPath,
      JSON.stringify({ version: 1, sources: [entry.source] })
    );
    await Bun.write(join(tempHome, "notes/log.md"), "# evidence\n");
    for (const command of ["preview", "doctor"]) {
      const output = await captureConsole(async () => {
        await aiCommand([
          "review",
          "sources",
          command,
          "--root",
          rootDir,
          "--global",
          "--json",
        ]);
      });
      expect(output.errors).toEqual([]);
      expect(JSON.parse(output.logs.join("\n"))).toMatchObject({
        version: 1,
        configPath: entry.configPath,
        contentScanned: false,
        inputs: [
          {
            sourceId: "notes",
            root: tempHome,
            files: [
              { path: join(tempHome, "notes/log.md"), state: "available" },
            ],
          },
        ],
      });
    }
  });

  it("initializes and runs a structured source review through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(rootDir, { recursive: true });
    process.chdir(tempHome);

    const initOut = await captureConsole(async () => {
      await aiCommand(["review", "init", "--json"]);
    });
    expect(initOut.errors).toEqual([]);
    expect(JSON.parse(initOut.logs.join("\n"))).toMatchObject({
      created: true,
    });

    const reviewOut = await captureConsole(async () => {
      await aiCommand([
        "review",
        "reconcile",
        "--since",
        "2026-07-03T00:00:00Z",
        "--until",
        "2026-07-10T00:00:00Z",
        "--json",
      ]);
    });
    expect(reviewOut.errors).toEqual([]);
    expect(JSON.parse(reviewOut.logs.join("\n"))).toMatchObject({
      version: 1,
      coverageComplete: true,
      degraded: false,
      signals: [],
    });
  });

  it("refuses to infer an empty evolution review before configured sources are reconciled", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(rootDir, { recursive: true });
    await Bun.write(
      join(rootDir, "reconciliation.json"),
      `${JSON.stringify({
        version: 1,
        sources: [{ id: "writebacks", type: "writebacks" }],
      })}\n`
    );
    process.chdir(tempHome);

    const assessOut = await captureConsole(async () => {
      await aiCommand(["evolve", "assess", "--json"]);
    });
    expect(assessOut.errors).toEqual([]);
    expect(JSON.parse(assessOut.logs.join("\n"))).toMatchObject({
      recommendation: "reconcile_sources",
      reconciliation: {
        configured: true,
        signalCount: 0,
      },
    });
  });

  it("enables, reports, and disables the scheduled loop through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(rootDir, { recursive: true });
    await Bun.write(
      join(rootDir, "reconciliation.json"),
      `${JSON.stringify({
        version: 1,
        sources: [{ id: "writebacks", type: "writebacks" }],
      })}\n`
    );
    process.chdir(tempHome);

    const enabledOut = await captureConsole(async () => {
      await aiCommand(["loop", "enable", "--global", "--json"]);
    });
    expect(enabledOut.errors).toEqual([]);
    expect(JSON.parse(enabledOut.logs.join("\n"))).toMatchObject({
      config: { enabled: true, scope: "global" },
      dryRun: false,
    });

    const statusOut = await captureConsole(async () => {
      await aiCommand(["loop", "status", "--global", "--json"]);
    });
    expect(statusOut.errors).toEqual([]);
    expect(JSON.parse(statusOut.logs.join("\n"))).toMatchObject({
      configured: true,
      health: "degraded",
      scheduler: { registered: true, status: "ACTIVE" },
      schedulerObservation: { state: "never_observed" },
    });

    const runOut = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "run",
        "--global",
        "--scheduled",
        "--since",
        "2026-01-01",
        "--json",
      ]);
    });
    expect(runOut.errors).toEqual([]);
    expect(JSON.parse(runOut.logs.join("\n"))).toMatchObject({
      status: "complete",
      trigger: "scheduled",
    });
    const reportOut = await captureConsole(async () => {
      await aiCommand(["loop", "report", "--global", "--json"]);
    });
    expect(reportOut.errors).toEqual([]);
    expect(JSON.parse(reportOut.logs.join("\n"))).toMatchObject({
      status: "complete",
      trigger: "scheduled",
    });

    const activityOut = await captureConsole(async () => {
      await aiCommand(["loop", "activity", "--global", "--json"]);
    });
    expect(activityOut.errors).toEqual([]);
    const activityText = activityOut.logs.join("\n");
    expect(JSON.parse(activityText)).toMatchObject({
      version: 1,
      mode: "latest",
      snapshot: "embedded",
      scope: "global",
      run: { status: "complete" },
    });
    expect(activityText).not.toContain(tempHome);

    const historyOut = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "history",
        "--global",
        "--since",
        "2026-01-01T00:00:00.000Z",
        "--limit",
        "1",
        "--json",
      ]);
    });
    expect(historyOut.errors).toEqual([]);
    const historyText = historyOut.logs.join("\n");
    expect(JSON.parse(historyText)).toMatchObject({
      version: 1,
      kind: "activity-history",
      mode: "timeline",
      filters: { scope: "global" },
      capabilities: { externalMutation: false, export: false },
      events: [{ type: "run", action: "run-recorded", scopeId: "global" }],
      page: { limit: 1 },
    });
    expect(historyText).not.toContain(tempHome);

    const allHistoryOut = await captureConsole(async () => {
      await aiCommand(["loop", "history", "--json"]);
    });
    expect(allHistoryOut.errors).toEqual([]);
    expect(JSON.parse(allHistoryOut.logs.join("\n"))).toMatchObject({
      filters: { scope: "all" },
      coverage: { configuredScopes: 1 },
    });

    const allActivityOut = await captureConsole(async () => {
      await aiCommand(["loop", "activity", "--json"]);
    });
    expect(allActivityOut.errors).toEqual([]);
    expect(JSON.parse(allActivityOut.logs.join("\n"))).toMatchObject({
      version: 2,
      kind: "activity-set",
      mode: "latest",
      scope: "all",
      coverage: {
        configuredScopes: 1,
        reportingScopes: 1,
        unavailableScopes: 0,
      },
      feeds: [{ scopeId: "global", feed: { scope: "global" } }],
    });

    const readableActivity = await captureConsole(async () => {
      await aiCommand(["loop", "activity", "--global"]);
    });
    expect(readableActivity.logs.join("\n")).toContain(
      "configured coverage was checked"
    );

    const disabledOut = await captureConsole(async () => {
      await aiCommand(["loop", "disable", "--global", "--json"]);
    });
    expect(disabledOut.errors).toEqual([]);
    expect(JSON.parse(disabledOut.logs.join("\n"))).toMatchObject({
      config: { enabled: false },
      changed: true,
    });
  });

  it("keeps an explicit global CLI scope for a custom global root", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, "shared", ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(rootDir, { recursive: true });
    process.chdir(tempHome);

    const enabledOut = await captureConsole(async () => {
      await aiCommand(["loop", "enable", "--global", "--json"]);
    });
    expect(enabledOut.errors).toEqual([]);
    const enabled = JSON.parse(enabledOut.logs.join("\n"));
    expect(enabled).toMatchObject({
      config: {
        enabled: true,
        scope: "global",
        automationName: "fclt-evolution-global",
      },
    });
    expect(
      await Bun.file(join(enabled.automationPath, "automation.toml")).text()
    ).toContain(
      `fclt ai loop run --global --root '${rootDir}' --scheduled --json`
    );
    await aiCommand(["loop", "run", "--global", "--root", rootDir, "--json"]);
    Reflect.deleteProperty(process.env, "FACULT_ROOT_DIR");
    const allActivityOut = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "activity",
        "--all",
        "--root",
        rootDir,
        "--json",
      ]);
    });
    expect(allActivityOut.errors).toEqual([]);
    expect(JSON.parse(allActivityOut.logs.join("\n"))).toMatchObject({
      version: 2,
      feeds: [{ scopeId: "global", feed: { scope: "global" } }],
    });
    const allHistoryOut = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "history",
        "--all",
        "--root",
        rootDir,
        "--json",
      ]);
    });
    expect(allHistoryOut.errors).toEqual([]);
    expect(JSON.parse(allHistoryOut.logs.join("\n"))).toMatchObject({
      kind: "activity-history",
      filters: { scope: "all" },
      coverage: { configuredScopes: 1 },
      runs: [{ scopeId: "global" }],
    });
    const globalHistoryOut = await captureConsole(async () => {
      await aiCommand([
        "loop",
        "history",
        "--global",
        "--root",
        rootDir,
        "--json",
      ]);
    });
    expect(globalHistoryOut.errors).toEqual([]);
    expect(JSON.parse(globalHistoryOut.logs.join("\n"))).toMatchObject({
      kind: "activity-history",
      filters: { scope: "global" },
      coverage: { configuredScopes: 1 },
      runs: [{ scopeId: "global" }],
    });
    const implicitAllActivityOut = await captureConsole(async () => {
      await aiCommand(["loop", "activity", "--root", rootDir, "--json"]);
    });
    expect(implicitAllActivityOut.errors).toEqual([
      "All-scope activity accepts only a global --root; use --project for one project",
    ]);
    process.env.FACULT_ROOT_DIR = rootDir;
    process.exitCode = 0;
    const automationPath = join(enabled.automationPath, "automation.toml");
    await Bun.write(
      automationPath,
      (await Bun.file(automationPath).text()).replace(
        'managed_by = "fclt-evolution-loop"\n',
        'managed_by = "another-owner"\n'
      )
    );
    const disabledOut = await captureConsole(async () => {
      await aiCommand(["loop", "disable", "--global"]);
    });
    expect(disabledOut.logs.join("\n")).toContain("scheduler was not paused");
    expect(disabledOut.logs.join("\n")).not.toContain("Paused evolution loop");
    expect(process.exitCode).toBe(1);
  });

  it("parses kind aliases in both flag forms and preserves canonical output", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    process.env.FACULT_ROOT_DIR = join(tempHome, ".ai");
    await mkdir(process.env.FACULT_ROOT_DIR, { recursive: true });
    process.chdir(tempHome);
    const inputs = [
      ["--kind", " Weak-Verification "],
      ["--kind=weak_verification"],
      ["--kind=WEAK-VERIFICATION"],
      ["--kind", "custom_signal"],
    ];
    for (const [index, kindArgs] of inputs.entries()) {
      const output = await captureConsole(() =>
        aiCommand([
          "writeback",
          "add",
          "--global",
          ...kindArgs,
          "--summary",
          `Independent signal ${index}`,
          ...proposalEvidenceArgs(`kind-parser-${index}`),
          "--json",
        ])
      );
      expect(output.errors).toEqual([]);
      const record = JSON.parse(output.logs.join("\n")) as AiWritebackRecord;
      expect(record.kind).toBe(
        index === 3 ? "custom_signal" : "weak_verification"
      );
    }
    const grouped = await captureConsole(() =>
      aiCommand(["writeback", "group", "--global", "--by=kind", "--json"])
    );
    expect(grouped.errors).toEqual([]);
    expect(JSON.parse(grouped.logs.join("\n"))).toMatchObject([
      { key: "custom_signal", kinds: ["custom_signal"], count: 1 },
      { key: "weak_verification", kinds: ["weak_verification"], count: 3 },
    ]);
  });

  it("records and lists writebacks through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(rootDir, { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify({ version: 1, generatedAt: "2026-03-18T00:00:00.000Z", nodes: {}, edges: [] }, null, 2)}\n`
    );
    process.chdir(tempHome);

    const addOut = await captureConsole(async () => {
      await aiCommand([
        "writeback",
        "add",
        "--kind",
        "capability_gap",
        "--summary",
        "Need a project operating layer review.",
        ...allowEmptyEvidenceArgs,
      ]);
    });
    expect(addOut.errors).toEqual([]);
    expect(addOut.logs.join("\n")).toContain("WB-20260101-00000001");

    await aiCommand([
      "writeback",
      "link",
      "WB-20260101-00000001",
      "--issue",
      "TICKET-791",
    ]);
    await aiCommand([
      "writeback",
      "disposition",
      "WB-20260101-00000001",
      "--type",
      "task",
      "--target",
      "TICKET-791",
      "--expected-outcome",
      "The closed loop is measurable.",
    ]);

    const listOut = await captureConsole(async () => {
      await aiCommand(["writeback", "list"]);
    });
    expect(listOut.errors).toEqual([]);
    expect(listOut.logs.join("\n")).toContain("WB-20260101-00000001");
    expect(listOut.logs.join("\n")).toContain("capability_gap");

    const showOut = await captureConsole(async () => {
      await aiCommand(["writeback", "show", "WB-20260101-00000001"]);
    });
    expect(showOut.logs.join("\n")).toContain('"issueLinks": [');
    expect(showOut.logs.join("\n")).toContain('"disposition": "task"');
  });

  it("rejects evidence-free writebacks unless explicitly allowed", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(rootDir, { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify({ version: 1, generatedAt: "2026-03-18T00:00:00.000Z", nodes: {}, edges: [] }, null, 2)}\n`
    );
    process.chdir(tempHome);

    const addOut = await captureConsole(async () => {
      await aiCommand([
        "writeback",
        "add",
        "--kind",
        "capability_gap",
        "--summary",
        "Need evidence to persist this.",
      ]);
    });
    expect(addOut.logs).toEqual([]);
    expect(addOut.errors.join("\n")).toContain(
      "writeback add requires at least one evidence item"
    );
  });

  it("returns one parseable redacted JSON record for typed writeback callers", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(join(rootDir, ".facult", "ai"), { recursive: true });
    await Bun.write(
      join(rootDir, ".facult", "ai", "graph.json"),
      `${JSON.stringify({ version: 1, generatedAt: "2026-07-13T00:00:00.000Z", nodes: {}, edges: [] })}\n`
    );
    process.chdir(tempHome);
    const basicCredential = ["dXNlcjpw", "YXNzd29yZA=="].join("");
    const awsAccessKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const jwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "signaturevalue",
    ].join(".");
    const privateKey = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "private-material",
      ["-----END", "PRIVATE KEY-----"].join(" "),
    ].join("\n");

    const addOut = await captureConsole(async () => {
      await aiCommand([
        "writeback",
        "add",
        "--kind",
        "tool_friction",
        "--summary",
        `Authorization: Basic ${basicCredential}; ${awsAccessKey}; ${jwt}`,
        "--details",
        privateKey,
        "--evidence",
        "session:typed-output",
        "--json",
      ]);
    });
    const output = addOut.logs.join("\n");
    expect(addOut.errors).toEqual([]);
    expect(JSON.parse(output)).toMatchObject({
      id: "WB-20260101-00000001",
      capture: { category: "friction", sensitivity: "internal" },
    });
    expect(output).not.toContain(basicCredential);
    expect(output).not.toContain(awsAccessKey);
    expect(output).not.toContain(jwt);
    expect(output).not.toContain("private-material");
  });

  it("supports grouping and summarizing writebacks through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    const verificationPath = join(rootDir, "instructions", "VERIFICATION.md");
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(verificationPath, "# Verification\n");
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "instruction:global:global:VERIFICATION": {
              id: "instruction:global:global:VERIFICATION",
              kind: "instruction",
              name: "VERIFICATION",
              sourceKind: "global",
              scope: "global",
              canonicalRef: "@ai/instructions/VERIFICATION.md",
              path: verificationPath,
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(tempHome);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "weak_verification",
      "--summary",
      "Checks were too shallow.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("group-1"),
    ]);
    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "false_positive",
      "--summary",
      "Passing checks did not prove correctness.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("group-2"),
    ]);

    const groupOut = await captureConsole(async () => {
      await aiCommand(["writeback", "group", "--by", "asset"]);
    });
    expect(groupOut.errors).toEqual([]);
    expect(groupOut.logs.join("\n")).toContain(
      "@ai/instructions/VERIFICATION.md"
    );

    const summarizeOut = await captureConsole(async () => {
      await aiCommand(["writeback", "summarize", "--by", "kind"]);
    });
    expect(summarizeOut.errors).toEqual([]);
    expect(summarizeOut.logs.join("\n")).toContain("weak_verification");
    expect(summarizeOut.logs.join("\n")).toContain("false_positive");

    const domainOut = await captureConsole(async () => {
      await aiCommand(["writeback", "group", "--by", "domain"]);
    });
    expect(domainOut.errors).toEqual([]);
    expect(domainOut.logs.join("\n")).toContain("unassigned");
  });

  it("accepts context flags before writeback and evolve operation names", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    const verificationPath = join(rootDir, "instructions", "VERIFICATION.md");
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(verificationPath, "# Verification\n");
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "instruction:global:global:VERIFICATION": {
              id: "instruction:global:global:VERIFICATION",
              kind: "instruction",
              name: "VERIFICATION",
              sourceKind: "global",
              scope: "global",
              canonicalRef: "@ai/instructions/VERIFICATION.md",
              path: verificationPath,
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(tempHome);

    const addOut = await captureConsole(async () => {
      await aiCommand([
        "writeback",
        "--global",
        "add",
        "--kind",
        "weak_verification",
        "--summary",
        "Global checks were too shallow.",
        "--asset",
        "instruction:VERIFICATION",
        ...proposalEvidenceArgs("global-before-subcommand"),
      ]);
    });
    expect(addOut.errors).toEqual([]);
    expect(addOut.logs.join("\n")).toContain("WB-20260101-00000001");

    const proposeOut = await captureConsole(async () => {
      await aiCommand(["evolve", "--global", "propose"]);
    });
    expect(proposeOut.errors).toEqual([]);
    expect(proposeOut.logs.join("\n")).toContain("EV-20260101-00000001");

    const draftOut = await captureConsole(async () => {
      await aiCommand(["evolve", "--global", "draft", "EV-20260101-00000001"]);
    });
    expect(draftOut.errors).toEqual([]);
    expect(draftOut.logs.join("\n")).toContain("Drafted EV-20260101-00000001");
  });

  it("generates and shows proposals through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await Bun.write(
      join(rootDir, "instructions", "VERIFICATION.md"),
      "# Verification\n"
    );
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "instruction:global:global:VERIFICATION": {
              id: "instruction:global:global:VERIFICATION",
              kind: "instruction",
              name: "VERIFICATION",
              sourceKind: "global",
              scope: "global",
              canonicalRef: "@ai/instructions/VERIFICATION.md",
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(tempHome);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "weak_verification",
      "--summary",
      "Verification guidance is too shallow.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("show-proposal"),
    ]);

    const proposeOut = await captureConsole(async () => {
      await aiCommand(["evolve", "propose"]);
    });
    expect(proposeOut.errors).toEqual([]);
    expect(proposeOut.logs.join("\n")).toContain("EV-20260101-00000001");

    const showOut = await captureConsole(async () => {
      await aiCommand(["evolve", "show", "EV-20260101-00000001"]);
    });
    expect(showOut.errors).toEqual([]);
    expect(showOut.logs.join("\n")).toContain(
      "@ai/instructions/VERIFICATION.md"
    );
  });

  it("assesses evolution readiness before mutating proposal state", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    const verificationPath = join(rootDir, "instructions", "VERIFICATION.md");
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(verificationPath, "# Verification\n");
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "instruction:global:global:VERIFICATION": {
              id: "instruction:global:global:VERIFICATION",
              kind: "instruction",
              name: "VERIFICATION",
              sourceKind: "global",
              scope: "global",
              canonicalRef: "@ai/instructions/VERIFICATION.md",
              path: verificationPath,
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(tempHome);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "bad_default",
      "--summary",
      "The git fallback guidance missed a macOS sandbox edge case.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("assess-singleton"),
    ]);

    const singletonOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "assess",
        "--asset",
        "instruction:VERIFICATION",
        "--json",
      ]);
    });
    expect(singletonOut.errors).toEqual([]);
    const singleton = JSON.parse(singletonOut.logs.join("\n")) as {
      recommendation: string;
      writebackCount: number;
      approvalRequired: boolean;
      sourceWritebacks: string[];
      suggestedCommands: { mutating: string[] };
    };
    expect(singleton.recommendation).toBe("record_more_writeback");
    expect(singleton.writebackCount).toBe(1);
    expect(singleton.approvalRequired).toBe(false);
    expect(singleton.sourceWritebacks).toEqual(["WB-20260101-00000001"]);
    expect(singleton.suggestedCommands.mutating.join("\n")).toContain(
      "writeback add"
    );

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "bad_default",
      "--summary",
      "The same fallback guidance failed in another sandboxed macOS run.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("assess-repeat"),
    ]);

    const repeatedOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "assess",
        "--asset",
        "instruction:VERIFICATION",
        "--json",
      ]);
    });
    expect(repeatedOut.errors).toEqual([]);
    const repeated = JSON.parse(repeatedOut.logs.join("\n")) as {
      recommendation: string;
      writebackCount: number;
      repeatedSignal: boolean;
      suggestedCommands: { mutating: string[] };
    };
    expect(repeated.recommendation).toBe("propose");
    expect(repeated.writebackCount).toBe(2);
    expect(repeated.repeatedSignal).toBe(true);
    expect(repeated.suggestedCommands.mutating).toContain(
      'fclt ai evolve propose --asset "instruction:VERIFICATION" --json'
    );

    await aiCommand([
      "evolve",
      "propose",
      "--asset",
      "instruction:VERIFICATION",
    ]);
    const existingOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "assess",
        "--asset",
        "instruction:VERIFICATION",
        "--json",
      ]);
    });
    expect(existingOut.errors).toEqual([]);
    const existing = JSON.parse(existingOut.logs.join("\n")) as {
      recommendation: string;
      activeProposalIds: string[];
    };
    expect(existing.recommendation).toBe("review_existing_proposal");
    expect(existing.activeProposalIds).toEqual(["EV-20260101-00000001"]);
  });

  it("drafts existing skill evolution against SKILL.md", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    const skillDir = join(rootDir, "skills", "capability-evolution");
    const skillPath = join(skillDir, "SKILL.md");
    await mkdir(skillDir, { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(skillPath, "# capability-evolution\n");
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "skill:global:global:capability-evolution": {
              id: "skill:global:global:capability-evolution",
              kind: "skill",
              name: "capability-evolution",
              sourceKind: "global",
              scope: "global",
              canonicalRef: "@ai/skills/capability-evolution",
              path: skillDir,
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(tempHome);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "capability_gap",
      "--summary",
      "Evolution reviews need a disposition table instead of repeated no-op summaries.",
      "--asset",
      "skill:capability-evolution",
      "--confidence",
      "high",
      ...proposalEvidenceArgs("skill-disposition-gap"),
    ]);

    const proposeOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "propose",
        "--asset",
        "skill:capability-evolution",
        "--json",
      ]);
    });
    expect(proposeOut.errors).toEqual([]);
    const proposals = JSON.parse(proposeOut.logs.join("\n")) as Array<{
      id: string;
      kind: string;
      targets: string[];
    }>;
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.kind).toBe("update_asset");
    expect(proposals[0]?.targets).toEqual(["@ai/skills/capability-evolution"]);

    const draftOut = await captureConsole(async () => {
      await aiCommand(["evolve", "draft", "EV-20260101-00000001"]);
    });
    expect(draftOut.errors).toEqual([]);
    const showOut = await captureConsole(async () => {
      await aiCommand(["evolve", "show", "EV-20260101-00000001", "--json"]);
    });
    expect(showOut.errors).toEqual([]);
    const drafted = JSON.parse(showOut.logs.join("\n")) as {
      draftRefs: string[];
    };
    const patchPath = drafted.draftRefs.find((pathValue) =>
      pathValue.endsWith(".patch")
    );
    expect(patchPath).toBeTruthy();
    const patchText = await Bun.file(patchPath as string).text();
    expect(patchText).toContain("skills/capability-evolution/SKILL.md");
  });

  it("supports draft, accept, apply, reject, and supersede through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    const targetPath = join(rootDir, "instructions", "VERIFICATION.md");
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(targetPath, "# Verification\n");
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "instruction:global:global:VERIFICATION": {
              id: "instruction:global:global:VERIFICATION",
              kind: "instruction",
              name: "VERIFICATION",
              sourceKind: "global",
              scope: "global",
              canonicalRef: "@ai/instructions/VERIFICATION.md",
              path: targetPath,
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(tempHome);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "weak_verification",
      "--summary",
      "First proposal input.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("draft-first"),
    ]);
    await aiCommand(["evolve", "propose"]);

    const draftOut = await captureConsole(async () => {
      await aiCommand(["evolve", "draft", "EV-20260101-00000001"]);
    });
    expect(draftOut.errors).toEqual([]);
    expect(draftOut.logs.join("\n")).toContain("Drafted EV-20260101-00000001");

    const reviewOut = await captureConsole(async () => {
      await aiCommand(["evolve", "review", "EV-20260101-00000001", "--json"]);
    });
    expect(reviewOut.errors).toEqual([]);
    expect(JSON.parse(reviewOut.logs.join(""))).toMatchObject({
      id: "EV-20260101-00000001",
      status: "in_review",
    });

    const acceptOut = await captureConsole(async () => {
      await aiCommand(["evolve", "accept", "EV-20260101-00000001"]);
    });
    expect(acceptOut.errors).toEqual([]);
    expect(acceptOut.logs.join("\n")).toContain(
      "Accepted EV-20260101-00000001"
    );

    const applyOut = await captureConsole(async () => {
      await aiCommand(["evolve", "apply", "EV-20260101-00000001"]);
    });
    expect(applyOut.errors).toEqual([]);
    expect(applyOut.logs.join("\n")).toContain("Applied EV-20260101-00000001");

    const targetText = await Bun.file(targetPath).text();
    expect(targetText).toContain(
      "Facult Evolution Applied: EV-20260101-00000001"
    );

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "false_positive",
      "--summary",
      "Second proposal input.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("draft-second"),
    ]);
    await aiCommand(["evolve", "propose"]);

    const rejectOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "reject",
        "EV-20260101-00000002",
        "--reason",
        "Not ready yet.",
      ]);
    });
    expect(rejectOut.errors).toEqual([]);
    expect(rejectOut.logs.join("\n")).toContain(
      "Rejected EV-20260101-00000002"
    );

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "missing_examples",
      "--summary",
      "Third proposal input.",
      "--asset",
      "instruction:VERIFICATION",
      ...proposalEvidenceArgs("draft-third"),
    ]);
    await aiCommand(["evolve", "propose"]);

    const supersedeOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "supersede",
        "EV-20260101-00000002",
        "--by",
        "EV-20260101-00000003",
      ]);
    });
    expect(supersedeOut.errors).toEqual([]);
    expect(supersedeOut.logs.join("\n")).toContain(
      "Superseded EV-20260101-00000002"
    );
  });

  it("supports project-to-global promotion through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const globalRoot = join(tempHome, ".ai");
    const projectRoot = join(tempHome, "work", "repo");
    const rootDir = join(projectRoot, ".ai");
    const targetPath = join(rootDir, "instructions", "TESTING.md");
    await mkdir(join(globalRoot, "instructions"), { recursive: true });
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(targetPath, "# Testing\n");
    await Bun.write(
      join(projectRoot, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify(
        {
          version: 1,
          generatedAt: "2026-03-18T00:00:00.000Z",
          nodes: {
            "instruction:project:project:TESTING": {
              id: "instruction:project:project:TESTING",
              kind: "instruction",
              name: "TESTING",
              sourceKind: "project",
              scope: "project",
              canonicalRef: "@project/instructions/TESTING.md",
              path: targetPath,
            },
          },
          edges: [],
        },
        null,
        2
      )}\n`
    );
    process.chdir(projectRoot);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "reusable_pattern",
      "--summary",
      "Promote this pattern globally.",
      "--asset",
      "instruction:TESTING",
      "--root",
      rootDir,
      ...proposalEvidenceArgs("promote-cli"),
    ]);
    await aiCommand(["evolve", "propose", "--root", rootDir]);

    const promoteOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "promote",
        "EV-20260101-00000001",
        "--to",
        "global",
        "--root",
        rootDir,
      ]);
    });
    expect(promoteOut.errors).toEqual([]);
    expect(promoteOut.logs.join("\n")).toContain(
      "Promoted EV-20260101-00000002"
    );
    expect(promoteOut.logs.join("\n")).toContain("@ai/instructions/TESTING.md");
  });

  it("supports revising drafts and applying create_instruction proposals through the ai namespace", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const rootDir = join(tempHome, ".ai");
    process.env.FACULT_ROOT_DIR = rootDir;
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(tempHome, ".ai", ".facult", "ai"), { recursive: true });
    await Bun.write(
      join(tempHome, ".ai", ".facult", "ai", "graph.json"),
      `${JSON.stringify({ version: 1, generatedAt: "2026-03-18T00:00:00.000Z", nodes: {}, edges: [] }, null, 2)}\n`
    );
    process.chdir(tempHome);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "missing_context",
      "--summary",
      "Work units doc is missing.",
      "--suggested-destination",
      "@ai/instructions/WORK_UNITS.md",
      ...proposalEvidenceArgs("create-instruction-cli"),
    ]);
    await aiCommand(["evolve", "propose"]);

    await aiCommand(["evolve", "draft", "EV-20260101-00000001"]);
    const reviseOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "draft",
        "EV-20260101-00000001",
        "--append",
        "Add a rule about explicit verification plans.",
      ]);
    });
    expect(reviseOut.errors).toEqual([]);
    expect(reviseOut.logs.join("\n")).toContain("Drafted EV-20260101-00000001");

    await aiCommand(["evolve", "accept", "EV-20260101-00000001"]);
    await aiCommand(["evolve", "apply", "EV-20260101-00000001"]);
    const verifyOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "verify",
        "EV-20260101-00000001",
        "--effectiveness",
        "improved",
        "--evidence",
        "test:cli-post-apply",
        "--allow-early",
      ]);
    });
    expect(verifyOut.errors).toEqual([]);
    expect(verifyOut.logs.join("\n")).toContain(
      "Verified EV-20260101-00000001 as improved"
    );

    const targetText = await Bun.file(
      join(rootDir, "instructions", "WORK_UNITS.md")
    ).text();
    expect(targetText).toContain(
      "Add a rule about explicit verification plans."
    );
  });

  it("keeps custom-global writeback, review, and apply state in global scope", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    Reflect.deleteProperty(process.env, "FACULT_ROOT_DIR");
    Reflect.deleteProperty(process.env, "FACULT_ROOT_SCOPE");
    process.env.FACULT_LOCAL_STATE_DIR = join(tempHome, "state");
    const rootDir = join(tempHome, "shared", ".ai");
    const defaultTarget = join(
      tempHome,
      ".ai",
      "instructions",
      "CUSTOM_GLOBAL.md"
    );
    await mkdir(join(rootDir, "instructions"), { recursive: true });
    await mkdir(join(rootDir, ".facult", "ai"), { recursive: true });
    await Bun.write(
      join(rootDir, ".facult", "ai", "graph.json"),
      `${JSON.stringify({ version: 1, generatedAt: "2026-07-11T00:00:00.000Z", nodes: {}, edges: [] }, null, 2)}\n`
    );
    process.chdir(tempHome);
    const scopeArgs = ["--global", "--root", rootDir];

    const writebackOut = await captureConsole(async () => {
      await aiCommand([
        "writeback",
        "add",
        "--kind",
        "missing_context",
        "--summary",
        "Custom global context is missing.",
        "--suggested-destination",
        "@ai/instructions/CUSTOM_GLOBAL.md",
        ...proposalEvidenceArgs("custom-global-cli"),
        ...scopeArgs,
      ]);
    });
    expect(writebackOut.errors).toEqual([]);
    expect(writebackOut.logs.join("\n")).toContain('"scope": "global"');

    await aiCommand(["evolve", "propose", ...scopeArgs]);
    await aiCommand(["evolve", "draft", "EV-20260101-00000001", ...scopeArgs]);
    await aiCommand(["evolve", "accept", "EV-20260101-00000001", ...scopeArgs]);
    const applyOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "apply",
        "EV-20260101-00000001",
        ...scopeArgs,
      ]);
    });
    expect(applyOut.errors).toEqual([]);
    expect(applyOut.logs.join("\n")).toContain("Applied EV-20260101-00000001");
    expect(
      await Bun.file(join(rootDir, "instructions", "CUSTOM_GLOBAL.md")).exists()
    ).toBe(true);
    expect(await Bun.file(defaultTarget).exists()).toBe(false);

    const statusOut = await captureConsole(async () => {
      await aiCommand(["review", "status", "--json", ...scopeArgs]);
    });
    expect(statusOut.errors).toEqual([]);
    const status = JSON.parse(statusOut.logs.join("\n")) as {
      statePath: string;
    };
    expect(status.statePath).toContain(join("state", "global", "ai", "global"));
    expect(status.statePath).not.toContain(join("state", "projects"));
  });

  it("applies low-risk project instruction proposals after draft without accept", async () => {
    tempHome = await makeTempHome();
    process.env.HOME = tempHome;
    const projectRoot = join(tempHome, "work", "repo");
    const rootDir = join(projectRoot, ".ai");
    await mkdir(rootDir, { recursive: true });
    await mkdir(join(projectRoot, ".ai", ".facult", "ai", "project"), {
      recursive: true,
    });
    await Bun.write(
      join(projectRoot, ".ai", ".facult", "ai", "project", "graph.json"),
      `${JSON.stringify({ version: 1, generatedAt: "2026-03-18T00:00:00.000Z", nodes: {}, edges: [] }, null, 2)}\n`
    );
    process.chdir(projectRoot);

    await aiCommand([
      "writeback",
      "add",
      "--kind",
      "missing_context",
      "--summary",
      "Local project context doc is missing.",
      "--suggested-destination",
      "@project/instructions/WORK_UNITS.md",
      "--root",
      rootDir,
      ...proposalEvidenceArgs("project-create-cli"),
    ]);
    await aiCommand(["evolve", "propose", "--root", rootDir]);
    await aiCommand([
      "evolve",
      "draft",
      "EV-20260101-00000001",
      "--root",
      rootDir,
    ]);

    const applyOut = await captureConsole(async () => {
      await aiCommand([
        "evolve",
        "apply",
        "EV-20260101-00000001",
        "--root",
        rootDir,
      ]);
    });
    expect(applyOut.errors).toEqual([]);
    expect(applyOut.logs.join("\n")).toContain("Applied EV-20260101-00000001");

    const targetText = await Bun.file(
      join(rootDir, "instructions", "WORK_UNITS.md")
    ).text();
    expect(targetText).toContain("Local project context doc is missing.");
  });
});
