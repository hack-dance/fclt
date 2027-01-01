import { expect, test } from "bun:test";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFixtureGit } from "../test/git-fixture";

for (const operation of ["root", "exposure"]) {
  test(`Git ${operation} uses the requested repository under inherited Git variables`, async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "git-context-")));
    const target = join(home, "target");
    const other = join(home, "other");
    for (const repoDir of [target, other]) {
      await runFixtureGit({
        argv: ["init", "--quiet", repoDir],
        repoDir,
        homeDir: home,
      });
    }
    const path = join(target, "example.md");
    await Bun.write(path, "tracked");
    await runFixtureGit({
      argv: ["add", "example.md"],
      repoDir: target,
      cwd: target,
      homeDir: home,
    });
    const script =
      operation === "root"
        ? 'import {findGitRootFromPath} from "./src/remote"; console.log(JSON.stringify(findGitRootFromPath(process.argv[1])));'
        : 'import {getGitPathExposure} from "./src/util/git"; console.log(JSON.stringify(await getGitPathExposure(process.argv[1])));';
    const result = Bun.spawnSync(
      [process.execPath, "-e", script, operation === "root" ? target : path],
      {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          HOME: home,
          GIT_DIR: join(other, ".git"),
          GIT_WORK_TREE: other,
          GIT_INDEX_FILE: join(other, ".git", "index"),
        },
      }
    );
    expect(result.exitCode).toBe(0);
    const value = JSON.parse(result.stdout.toString());
    if (operation === "root") {
      expect(value).toBe(target);
    } else {
      expect(value).toMatchObject({ repoRoot: target, state: "tracked" });
    }
  });
}
