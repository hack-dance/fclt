import { expect, it } from "bun:test";
import { parse as parseYaml } from "yaml";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

it("publishes checksummed SBOM-bearing release assets with build provenance", async () => {
  const workflowText = await Bun.file(
    new URL("../.github/workflows/release.yml", import.meta.url)
  ).text();
  const workflow: unknown = parseYaml(workflowText);
  expect(isPlainObject(workflow)).toBe(true);
  if (!(isPlainObject(workflow) && isPlainObject(workflow.jobs))) {
    throw new Error("Release workflow jobs are missing.");
  }
  const publishAssets = workflow.jobs["publish-assets"];
  if (!isPlainObject(publishAssets)) {
    throw new Error("Release publish-assets job is missing.");
  }
  expect(publishAssets["runs-on"]).toBe("ubuntu-latest");
  expect(publishAssets.permissions).toEqual({
    attestations: "write",
    contents: "write",
    "id-token": "write",
  });
  if (!Array.isArray(publishAssets.steps)) {
    throw new Error("Release publish-assets steps are missing.");
  }
  const steps = publishAssets.steps.filter(isPlainObject);
  const sbomIndex = steps.findIndex(
    (step) => step.uses === "anchore/sbom-action@v0"
  );
  const checksumIndex = steps.findIndex(
    (step) => step.name === "Generate release checksums"
  );
  const attestationIndex = steps.findIndex(
    (step) => step.uses === "actions/attest-build-provenance@v3"
  );
  const uploadIndex = steps.findIndex(
    (step) => step.uses === "softprops/action-gh-release@v2"
  );
  expect(sbomIndex).toBeGreaterThan(-1);
  expect(checksumIndex).toBeGreaterThan(sbomIndex);
  expect(attestationIndex).toBeGreaterThan(checksumIndex);
  expect(uploadIndex).toBeGreaterThan(attestationIndex);

  const sbom = steps[sbomIndex];
  const attestation = steps[attestationIndex];
  expect(isPlainObject(sbom?.with) ? sbom.with.format : undefined).toBe(
    "spdx-json"
  );
  expect(
    isPlainObject(attestation?.with)
      ? String(attestation.with["subject-path"])
      : ""
  ).toContain("SHA256SUMS");
});

it("runs every pre-release check before semantic-release can publish", async () => {
  const text = await Bun.file(
    new URL("../.github/workflows/release.yml", import.meta.url)
  ).text();
  const { jobs } = parseYaml(text);
  const release = jobs["semantic-release"];
  const checks = [jobs["verify-linux"], jobs["test-shard"]];

  expect(release.needs).toEqual(["verify-linux", "test-shard"]);
  expect(release.steps[0].run.trim().split("\n")).toEqual(
    release.needs.map(
      (job: string) => `test "\${{ needs.${job}.result }}" = success`
    )
  );
  for (const job of [release, ...checks]) {
    expect(job.if).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    for (const step of job.steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
  }
  expect(jobs["test-shard"].strategy.matrix).toEqual({ shard: [1, 2, 3] });
  expect(
    checks.flatMap((job) =>
      job.steps.flatMap((step: { run?: string }) => step.run ?? [])
    )
  ).toEqual([
    "bun install --frozen-lockfile",
    "bun run check",
    "bun run type-check",
    "bun run build",
    "bun run build:verify",
    "bun run pack:dry-run",
    "bun install --frozen-lockfile",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expands this literal at runtime.
    "./scripts/test-safe.sh --ci --shard=${{ matrix.shard }}/${{ strategy.job-total }}",
  ]);
});

it("publishes npm through OIDC without a stored publish token", async () => {
  const text = await Bun.file(
    new URL("../.github/workflows/release.yml", import.meta.url)
  ).text();
  const workflow = parseYaml(text);
  const job = workflow.jobs["publish-npm"];
  expect(job["runs-on"]).toBe("ubuntu-latest");
  expect(job.permissions["id-token"]).toBe("write");
  expect(JSON.stringify(job)).not.toContain("NPM_TOKEN");
  expect(JSON.stringify(job)).not.toContain("NODE_AUTH_TOKEN");
  expect(
    job.steps.some(
      (step: Record<string, unknown>) =>
        step.run === "npm publish --access public --provenance"
    )
  ).toBe(true);
});

it("keeps CI and release runtime pins consistent", async () => {
  const versions: Record<string, string[]> = { bun: [], node: [] };
  for (const name of ["ci", "release"]) {
    const workflow: unknown = parseYaml(
      await Bun.file(
        new URL(`../.github/workflows/${name}.yml`, import.meta.url)
      ).text()
    );
    if (!(isPlainObject(workflow) && isPlainObject(workflow.jobs))) {
      throw new Error("Workflow jobs are missing.");
    }
    for (const job of Object.values(workflow.jobs)) {
      if (!(isPlainObject(job) && Array.isArray(job.steps))) {
        continue;
      }
      for (const step of job.steps.filter(isPlainObject)) {
        if (!isPlainObject(step.with)) {
          continue;
        }
        for (const runtime of ["bun", "node"]) {
          const version = step.with[`${runtime}-version`];
          if (typeof version === "string") {
            versions[runtime]!.push(version);
          }
        }
      }
    }
  }
  for (const [runtime, expected] of [
    ["bun", "1.4.4"],
    ["node", "24.22.1"],
  ] as const) {
    expect(versions[runtime]!.length).toBeGreaterThan(0);
    expect([...new Set(versions[runtime]!)]).toEqual([expected]);
  }
});
