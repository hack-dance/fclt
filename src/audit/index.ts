import { agentAuditCommand } from "./agent";
import { auditFixCommand } from "./fix";
import { auditSafeCommand } from "./safe";
import { staticAuditCommand } from "./static";
import { auditTuiCommand } from "./tui";

function printHelp() {
  console.log(`fclt audit — security audit for local agent assets

Usage:
  fclt audit [--from <path>] [--no-config-from]
  fclt audit fix <item> --report <exact-report.json> --dry-run [--path <path>] [--source <static|agent|combined>]
  fclt audit fix <item> --report <exact-report.json> --yes [--path <path>] [--source <static|agent|combined>]
  fclt audit safe <item> --report <exact-report.json> --yes [--rule <id>] [--location <text>] [--message <text>]
  fclt audit --non-interactive [name|mcp:<name>] [--severity <level>] [--rules <path>] [--from <path>] [--json]
  fclt audit --non-interactive ... --report-root <absolute-existing-directory>
  fclt audit --non-interactive ... --update-index
  fclt audit --non-interactive [name|mcp:<name>] --with <claude|codex> [--from <path>] [--max-items <n|all>] [--json]

Safety:
  - Audit evaluation is read-only by default and writes no report or index state.
  - --report-root writes one content-addressed <mode>-<sha256>.json report-and-receipt envelope outside every audited source.
  - safe requires that exact fresh envelope; legacy *-latest.json and detached older pairs never authorize mutation.
  - fix dry-runs without writing; --yes moves supported inline MCP secrets only through an exact-report-bound descriptor-relative commit.
  - --update-index is a separate explicit mutation of canonical generated state.
  - Report roots that overlap, traverse, alias, or symlink are rejected.

Legacy (still supported; prefer --non-interactive):
  fclt audit static ...
  fclt audit agent ...
  fclt audit tui
`);
}

const VALUE_FLAGS = new Set([
  "--from",
  "--severity",
  "--rules",
  "--report-root",
  "--with",
  "--max-items",
  "--report",
  "--source",
  "--item",
  "--rule",
  "--path",
  "--location",
  "--message",
  "--note",
]);

function auditCommandIndex(argv: string[]): number {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg && VALUE_FLAGS.has(arg)) {
      i += 1;
    } else if (arg && !arg.startsWith("-")) {
      return i;
    }
  }
  return -1;
}

export async function auditCommand(argv: string[]) {
  const nonInteractive = argv.includes("--non-interactive");
  const rest = argv.filter((arg) => arg !== "--non-interactive");
  const index = auditCommandIndex(rest);
  const firstPositional = rest[index];
  const withoutCommand = rest.filter((_, position) => position !== index);

  if (
    (argv.includes("--help") || argv.includes("-h")) &&
    firstPositional === "fix"
  ) {
    await auditFixCommand(withoutCommand);
    return;
  }
  if (
    (argv.includes("--help") || argv.includes("-h")) &&
    firstPositional === "safe"
  ) {
    await auditSafeCommand(withoutCommand);
    return;
  }
  if (argv[0] === "help" && (argv[1] === "fix" || argv[1] === "safe")) {
    if (argv[1] === "fix") {
      await auditFixCommand(["--help"]);
      return;
    }
    await auditSafeCommand(["--help"]);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    printHelp();
    return;
  }

  if (nonInteractive) {
    // Optional: allow `fclt audit --non-interactive static ...` / `... agent ...`
    const sub = firstPositional;
    const subArgs =
      sub === "static" ||
      sub === "agent" ||
      sub === "tui" ||
      sub === "wizard" ||
      sub === "fix" ||
      sub === "safe"
        ? withoutCommand
        : rest;

    if (sub === "fix") {
      await auditFixCommand(subArgs);
      return;
    }
    if (sub === "safe") {
      await auditSafeCommand(subArgs);
      return;
    }

    const hasWith =
      subArgs.includes("--with") ||
      subArgs.some((a) => a.startsWith("--with="));

    if (sub === "agent" || hasWith) {
      await agentAuditCommand(subArgs);
      return;
    }
    await staticAuditCommand(subArgs);
    return;
  }

  // Back-compat: keep subcommands working, but steer usage to the new default.
  if (firstPositional === "static") {
    console.error(
      'Deprecated: use "fclt audit --non-interactive ..." instead of "fclt audit static ...".'
    );
    await staticAuditCommand(withoutCommand);
    return;
  }
  if (firstPositional === "agent") {
    console.error(
      'Deprecated: use "fclt audit --non-interactive --with claude|codex ..." instead of "fclt audit agent ...".'
    );
    await agentAuditCommand(withoutCommand);
    return;
  }
  if (firstPositional === "tui" || firstPositional === "wizard") {
    console.error('Tip: "fclt audit" is now interactive by default.');
    await auditTuiCommand(withoutCommand);
    return;
  }
  if (firstPositional === "safe") {
    await auditSafeCommand(withoutCommand);
    return;
  }
  if (firstPositional === "fix") {
    await auditFixCommand(withoutCommand);
    return;
  }

  // Default: interactive wizard.
  await auditTuiCommand(argv);
}
