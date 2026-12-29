import { expect, test } from "bun:test";
import { relPathFromRoot } from "./doctor";

test("canonical Windows paths yield relative backup names", () => {
  expect(
    relPathFromRoot("C:\\sample\\.ai", "C:\\sample\\.ai\\instructions\\one.md")
  ).toBe("instructions/one.md");
});
