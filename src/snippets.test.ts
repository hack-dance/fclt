import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findSnippet,
  listSnippets,
  renderSnippet,
  renderSnippetText,
  syncAll,
  syncFile,
  validateSnippetMarkerName,
  validateSnippetMarkersInText,
} from "./snippets";

let temp: string | null = null;

afterEach(async () => {
  if (!temp) {
    return;
  }
  try {
    await rm(temp, { recursive: true, force: true });
  } catch {
    // ignore
  }
  temp = null;
});

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "facult-snippets-"));
  temp = dir;
  return dir;
}

describe("validateSnippetMarkerName", () => {
  it("accepts valid marker names", () => {
    const valid = [
      "alpha",
      "alpha-beta",
      "alpha_beta",
      "alpha/beta",
      "alpha/beta_gamma",
      "a1_b2-c3/d4",
    ];
    for (const name of valid) {
      expect(validateSnippetMarkerName(name)).toBeNull();
    }
  });

  it("rejects invalid marker names", () => {
    const invalid = [
      "",
      " alpha",
      "alpha ",
      "alpha beta",
      "/alpha",
      "alpha/",
      "alpha//beta",
      "alpha..",
      "../alpha",
      "alpha/../beta",
      "alpha\\beta",
      "alpha:beta",
    ];

    for (const name of invalid) {
      expect(validateSnippetMarkerName(name)).not.toBeNull();
    }
  });
});

describe("validateSnippetMarkersInText", () => {
  it("returns errors with file path and line number", () => {
    const text = [
      "line 1",
      "<!-- fclty:good/name -->",
      "<!-- fclty:bad name -->",
      "<!-- /fclty:good/name -->",
    ].join("\n");

    const errors = validateSnippetMarkersInText(text, "/tmp/file.md");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("/tmp/file.md:3");
    expect(errors[0]).toContain("invalid snippet marker name");
  });
});

describe("snippet includes", () => {
  async function fixture(files: Record<string, string>) {
    const rootDir = await makeTempRoot();
    for (const [name, body] of Object.entries(files)) {
      await Bun.write(join(rootDir, "snippets", `${name}.md`), body);
    }
    return rootDir;
  }

  it("inserts the body inline each time a scoped include appears", async () => {
    const rootDir = await fixture({
      "global/a": "See {{> global/policy/b}}, then {{> global/policy/b}}.\n",
      "global/policy/b": "review\r\n",
    });
    expect(await renderSnippet({ marker: "global/a", rootDir })).toMatchObject({
      content: "See review, then review.\n",
    });
  });

  it("syncs nested project and global includes without whitespace churn", async () => {
    const rootDir = await fixture({
      "global/a": "Start\n{{> example/b}}\nEnd",
      "projects/example/b": "{{> global/c}}\n",
      "global/c": "Review\n",
    });
    const filePath = join(rootDir, "agents", "AGENTS.md");
    const original = "<!-- fclty:a -->\nOLD\n<!-- /fclty:a -->";
    await Bun.write(filePath, original);
    const [result] = await syncAll({ rootDir });
    expect(result?.errors).toEqual([]);
    expect(await Bun.file(filePath).text()).toBe(
      original.replace("OLD", "Start\nReview\nEnd")
    );
    const padded = original.replace("OLD", "Start  \r\nReview\t\nEnd");
    await Bun.write(filePath, padded);
    expect((await syncFile({ rootDir, filePath })).changed).toBe(false);
    expect(await Bun.file(filePath).text()).toBe(padded);
  });

  it("allows eight levels and rejects the ninth", async () => {
    const files: Record<string, string> = { "global/9": "done" };
    for (let i = 0; i < 9; i++) {
      files[`global/${i}`] = `{{> global/${i + 1}}}`;
    }
    const rootDir = await fixture(files);
    expect(await renderSnippet({ marker: "global/1", rootDir })).toMatchObject({
      content: "done",
    });
    expect(await renderSnippet({ marker: "global/0", rootDir })).toEqual({
      error: expect.stringContaining("depth exceeds 8"),
    });
  });

  it("names the chain for indirect and direct cycles", async () => {
    const rootDir = await fixture({
      "global/a": "{{> global/b}}",
      "global/b": "{{> global/a}}",
      "global/c": "{{> global/c}}",
    });
    expect(await renderSnippet({ marker: "global/a", rootDir })).toEqual({
      error: "Snippet include cycle: global/a -> global/b -> global/a",
    });
    expect(await renderSnippet({ marker: "global/c", rootDir })).toEqual({
      error: "Snippet include cycle: global/c -> global/c",
    });
  });

  it("reports a missing child and its parent without applying earlier edits", async () => {
    const rootDir = await fixture({
      "global/a": "updated",
      "global/b": "{{> global/missing}}",
    });
    const text =
      "<!-- fclty:a --><!-- /fclty:a -->\n<!-- fclty:b --><!-- /fclty:b -->";
    const filePath = join(rootDir, "target.md");
    await Bun.write(filePath, text);
    const result = await syncFile({ filePath, rootDir });
    expect(result.errors).toEqual([
      `${filePath}:2: Snippet not found: global/missing (included by b)`,
    ]);
    expect(result.changed).toBe(false);
    expect(await Bun.file(filePath).text()).toBe(text);
  });

  it("validates include names before lookup", async () => {
    const rootDir = await fixture({ "global/a": "{{> global/../outside}}" });
    expect(await renderSnippet({ marker: "global/a", rootDir })).toEqual({
      error: expect.stringContaining("path traversal"),
    });
  });
});

describe("snippets sync", () => {
  it("syncFile injects global snippet content", async () => {
    const root = await makeTempRoot();
    await mkdir(join(root, "snippets", "global"), { recursive: true });
    await Bun.write(
      join(root, "snippets", "global", "qualitychecklist.md"),
      "Hello\nWorld\n"
    );

    const filePath = join(root, "agents", "CLAUDE.md");
    await mkdir(join(root, "agents"), { recursive: true });
    await Bun.write(
      filePath,
      [
        "# Title",
        "",
        "<!-- fclty:qualitychecklist -->",
        "OLD",
        "<!-- /fclty:qualitychecklist -->",
        "",
      ].join("\n")
    );

    const res = await syncFile({ filePath, rootDir: root });
    expect(res.errors).toEqual([]);
    expect(res.changed).toBe(true);
    expect(
      res.changes.some(
        (c) => c.marker === "qualitychecklist" && c.status === "updated"
      )
    ).toBe(true);

    const next = await Bun.file(filePath).text();
    expect(next).toBe(
      "# Title\n\n<!-- fclty:qualitychecklist -->\nHello\nWorld\n<!-- /fclty:qualitychecklist -->\n"
    );

    const res2 = await syncFile({ filePath, rootDir: root });
    expect(res2.errors).toEqual([]);
    expect(res2.changed).toBe(false);
  });

  it("syncFile prefers project snippet for implicit markers", async () => {
    const root = await makeTempRoot();
    await mkdir(join(root, "snippets", "global"), { recursive: true });
    await mkdir(join(root, "snippets", "projects", "myproj"), {
      recursive: true,
    });
    await Bun.write(
      join(root, "snippets", "global", "qualitychecklist.md"),
      "GLOBAL\n"
    );
    await Bun.write(
      join(root, "snippets", "projects", "myproj", "qualitychecklist.md"),
      "PROJECT\n"
    );

    const repo = join(root, "repo", "myproj");
    await mkdir(join(repo, ".git"), { recursive: true });
    const filePath = join(repo, "CLAUDE.md");
    await Bun.write(
      filePath,
      [
        "<!-- fclty:qualitychecklist -->",
        "OLD",
        "<!-- /fclty:qualitychecklist -->",
      ].join("\n")
    );

    const res = await syncFile({ filePath, rootDir: root });
    expect(res.errors).toEqual([]);

    const next = await Bun.file(filePath).text();
    expect(next).toContain(
      "<!-- fclty:qualitychecklist -->\nPROJECT\n<!-- /fclty:qualitychecklist -->"
    );
  });

  it("explicit global scope bypasses project overrides", async () => {
    const root = await makeTempRoot();
    await mkdir(join(root, "snippets", "global"), { recursive: true });
    await mkdir(join(root, "snippets", "projects", "myproj"), {
      recursive: true,
    });
    await Bun.write(
      join(root, "snippets", "global", "qualitychecklist.md"),
      "GLOBAL\n"
    );
    await Bun.write(
      join(root, "snippets", "projects", "myproj", "qualitychecklist.md"),
      "PROJECT\n"
    );

    const repo = join(root, "repo", "myproj");
    await mkdir(join(repo, ".git"), { recursive: true });
    const filePath = join(repo, "CLAUDE.md");
    await Bun.write(
      filePath,
      [
        "<!-- fclty:global/qualitychecklist -->",
        "OLD",
        "<!-- /fclty:global/qualitychecklist -->",
      ].join("\n")
    );

    await syncFile({ filePath, rootDir: root });
    const next = await Bun.file(filePath).text();
    expect(next).toContain(
      "<!-- fclty:global/qualitychecklist -->\nGLOBAL\n<!-- /fclty:global/qualitychecklist -->"
    );
  });

  it("findSnippet resolves implicit marker with project fallback", async () => {
    const root = await makeTempRoot();
    await mkdir(join(root, "snippets", "global"), { recursive: true });
    await Bun.write(join(root, "snippets", "global", "tooling.md"), "G\n");

    const snip = await findSnippet({
      marker: "tooling",
      project: "myproj",
      rootDir: root,
    });
    expect(snip?.scope).toBe("global");
    expect(snip?.content).toBe("G\n");
  });

  it("listSnippets lists marker names with explicit scopes", async () => {
    const root = await makeTempRoot();
    await mkdir(join(root, "snippets", "global"), { recursive: true });
    await mkdir(join(root, "snippets", "projects", "myproj"), {
      recursive: true,
    });
    await Bun.write(join(root, "snippets", "global", "a.md"), "A\n");
    await Bun.write(
      join(root, "snippets", "projects", "myproj", "b.md"),
      "B\n"
    );

    const listed = await listSnippets({ rootDir: root });
    expect(listed.map((s) => s.marker)).toEqual(["global/a", "myproj/b"]);
  });

  it("renderSnippetText renders markers in-memory without writing a file", async () => {
    const root = await makeTempRoot();
    await mkdir(join(root, "snippets", "global"), { recursive: true });
    await Bun.write(
      join(root, "snippets", "global", "workflow.md"),
      "GLOBAL\n"
    );

    const rendered = await renderSnippetText({
      text: [
        "# Title",
        "<!-- fclty:workflow -->",
        "OLD",
        "<!-- /fclty:workflow -->",
      ].join("\n"),
      rootDir: root,
    });

    expect(rendered.errors).toEqual([]);
    expect(rendered.text).toContain(
      "<!-- fclty:workflow -->\nGLOBAL\n<!-- /fclty:workflow -->"
    );
    expect(
      rendered.changes.some(
        (change) => change.marker === "workflow" && change.status === "updated"
      )
    ).toBe(true);
  });
});
