import { join } from "node:path";
import { resolveCliContextRoot } from "./cli-context";
import {
  canonicalProjectAiRoot,
  facultRootDir,
  projectRootFromAiRoot,
} from "./paths";
import { resolveWritebackProject } from "./projects";

export async function resolveWritebackContext(
  args: NonNullable<Parameters<typeof resolveCliContextRoot>[0]>
): Promise<{
  rootDir: string;
  projectTag?: string;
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
    return {
      rootDir: canonicalProjectAiRoot(resolveCliContextRoot(args), homeDir),
    };
  }
  const project = await resolveWritebackProject({
    cwd: args.cwd ?? process.cwd(),
    homeDir,
  });
  if (project?.enrolledRoot) {
    return { rootDir: join(project.enrolledRoot, ".ai") };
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
  };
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
