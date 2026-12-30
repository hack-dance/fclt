import { join } from "node:path";
import { aiFileExists } from "./ai-filesystem";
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
function invokingWorktree(rootDir: string) {
  const primary = projectRootFromAiRoot(rootDir);
  if (!primary) {
    return;
  }
  const local = findNearestProjectAiRoot(process.cwd());
  if (!local || pathsPhysicallyEquivalent(local, rootDir)) {
    return;
  }
  if (pathsPhysicallyEquivalent(canonicalProjectAiRoot(local), rootDir)) {
    return linkedCheckout(projectRootFromAiRoot(local), primary);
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
    return {
      rootDir,
      linked: linkedCheckout(
        projectRootFromAiRoot(requested, homeDir),
        projectRootFromAiRoot(rootDir, homeDir)
      ),
    };
  }
  const project = await resolveWritebackProject({
    cwd: args.cwd ?? process.cwd(),
    homeDir,
  });
  const linked = project
    ? linkedCheckout(project.checkoutRoot, project.repositoryRoot)
    : undefined;
  if (project?.enrolledRoot) {
    return { rootDir: join(project.enrolledRoot, ".ai"), linked };
  }
  if (args.scope === "project") {
    throw new ProjectFallbackRefusal(
      project?.repositoryRoot ?? args.cwd ?? process.cwd()
    );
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
  /^(?:@project\/)?(?:\.ai\/)?skills\/([^/:\0]+)(?:\/SKILL\.md)?$/;

/** Check before graph lookup: a short name can match a global skill in the merged graph. */
export async function assertWritebackSkill(
  context: Awaited<ReturnType<typeof resolveWritebackContext>>,
  asset: string | undefined
) {
  if (!asset) {
    return;
  }
  const selector = asset.trim().replaceAll("\\", "/");
  const name = SKILL_NAME.exec(selector)?.[1] ?? SKILL_PATH.exec(selector)?.[1];
  if (!name || name === "." || name === "..") {
    return;
  }
  const linked = context.linked ?? invokingWorktree(context.rootDir);
  if (!linked) {
    return;
  }
  const skill = join(".ai", "skills", name, "SKILL.md");
  if (
    (await aiFileExists(join(linked.root, skill), linked.root)) &&
    !(await aiFileExists(join(linked.primary, skill), linked.primary))
  ) {
    throw new Error(
      `${skill} exists in the linked worktree ${linked.root} but is missing from the primary checkout ${linked.primary}. --root does not change which checkout supplies project skills. No writeback was created. Once the skill is present there, retry with --project --asset @project/skills/${name}.`
    );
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
