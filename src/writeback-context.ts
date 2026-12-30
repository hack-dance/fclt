import { lstatSync } from "node:fs";
import { join } from "node:path";
import { resolveCliContextRoot } from "./cli-context";
import {
  canonicalProjectAiRoot,
  facultRootDir,
  findNearestProjectAiRoot,
  pathsPhysicallyEquivalent,
  projectRootFromAiRoot,
} from "./paths";
import { resolveWritebackProject } from "./projects";

interface LinkedCheckout {
  root: string;
  primary: string;
}

function linkedCheckout(root: string | null, primary: string | null) {
  return root && primary && !pathsPhysicallyEquivalent(root, primary)
    ? { root, primary }
    : undefined;
}

// An explicit primary root can still be selected from its own linked checkout.
function invokingWorktree(
  primary: string | null,
  cwd: string,
  homeDir: string
) {
  if (!primary) {
    return;
  }
  try {
    const local = findNearestProjectAiRoot(cwd, homeDir);
    const linked =
      local && linkedCheckout(projectRootFromAiRoot(local, homeDir), primary);
    if (
      local &&
      linked &&
      pathsPhysicallyEquivalent(
        canonicalProjectAiRoot(local, homeDir),
        join(primary, ".ai")
      )
    ) {
      return linked;
    }
  } catch {
    // A broken or bare unrelated checkout cannot override an explicit destination.
    return;
  }
}

export async function resolveWritebackContext(
  args: NonNullable<Parameters<typeof resolveCliContextRoot>[0]>
): Promise<{
  rootDir: string;
  projectTag?: string;
  linked?: LinkedCheckout;
}> {
  const homeDir = args.homeDir ?? process.env.HOME ?? "";
  const cwd = args.cwd ?? process.cwd();
  if (args.scope === "global") {
    return { rootDir: resolveCliContextRoot(args) };
  }
  const environmentRootSelected =
    process.env.FACULT_ROOT_DIR?.trim() &&
    (args.scope !== "project" ||
      (process.env.FACULT_ROOT_SCOPE?.trim() === "project" &&
        projectRootFromAiRoot(facultRootDir(homeDir), homeDir)));
  if (args.rootArg || environmentRootSelected) {
    const requested = resolveCliContextRoot(args);
    const rootDir = canonicalProjectAiRoot(requested, homeDir);
    const primary = projectRootFromAiRoot(rootDir, homeDir);
    return {
      rootDir,
      linked:
        linkedCheckout(projectRootFromAiRoot(requested, homeDir), primary) ??
        invokingWorktree(primary, cwd, homeDir),
    };
  }
  const project = await resolveWritebackProject({
    cwd,
    homeDir,
  });
  const linked = project
    ? linkedCheckout(project.checkoutRoot, project.repositoryRoot)
    : undefined;
  if (project?.enrolledRoot) {
    return { rootDir: join(project.enrolledRoot, ".ai"), linked };
  }
  if (args.scope === "project") {
    throw new ProjectFallbackRefusal(project?.repositoryRoot ?? cwd);
  }
  if (!project) {
    return { rootDir: resolveCliContextRoot(args) };
  }
  return {
    rootDir: resolveCliContextRoot({ ...args, scope: "global" }),
    projectTag: project.tag,
    linked,
  };
}

const SKILL_NAME = /^(?:skills?:|skill:project:project:)?([^/:\0]+)$/;
const SKILL_PATH =
  /^(?:\.\/)*(?:@project\/)?(?:\.ai\/)?skills\/([^/:\0]+)(?:\/SKILL\.md)?\/?$/;

// This is only a presence check. A file or symlink in place of a skill
// directory must not interfere with unrelated selectors such as AGENTS.md.
function hasSkill(root: string, name: string) {
  let dir = root;
  for (const part of [".ai", "skills", name]) {
    dir = join(dir, part);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      return false;
    }
  }
  return lstatSync(join(dir, "SKILL.md"), { throwIfNoEntry: false })?.isFile();
}

/** A bare name might still refer to a different kind of asset in the primary project. */
export function worktreeSkillConflict(
  context: Awaited<ReturnType<typeof resolveWritebackContext>>,
  asset: string | undefined
) {
  const { linked } = context;
  if (!(linked && asset)) {
    return;
  }
  const selector = asset.trim().replaceAll("\\", "/");
  const name = SKILL_NAME.exec(selector)?.[1] ?? SKILL_PATH.exec(selector)?.[1];
  if (!name || name === "." || name === "..") {
    return;
  }
  if (hasSkill(linked.root, name) && !hasSkill(linked.primary, name)) {
    const skill = join(".ai", "skills", name, "SKILL.md");
    const message = `${skill} exists in the linked worktree ${linked.root} but is missing from the primary checkout ${linked.primary}. --root does not change which checkout supplies project skills. No writeback was created. Once the skill is present there, retry with --project --asset @project/skills/${name}.`;
    if (selector !== name || !projectRootFromAiRoot(context.rootDir)) {
      throw new Error(message);
    }
    return message;
  }
}

export class ProjectFallbackRefusal extends Error {
  constructor(repositoryRoot: string) {
    super(
      [
        `Refusing --project: no enrolled containing project was found for ${repositoryRoot}, and fclt will not fall back to the global destination.`,
        "Pass --root <repo>/.ai for an explicit destination, or enroll the containing checkout with `fclt project init` and retry.",
        "Worktrees and subfolders file into their containing project: enroll the main checkout (the worktree's git common-dir) and run from it, a subfolder, or any of its worktrees.",
      ].join("\n")
    );
  }
}
