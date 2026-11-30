import { expect, test } from "bun:test";
import {
  claudeOAuthPrefixOnly,
  fakeClaudeOAuthTokens,
} from "../../test/anthropic-token-fixtures";
import {
  sanitizeCodexTomlForAudit,
  sanitizeCodexTomlMcpText,
} from "./codex-toml";

test("Codex TOML sanitizers mask whole Anthropic literals", () => {
  const tokens = [
    ...fakeClaudeOAuthTokens,
    "sk-ant-".concat("api03-", "FAKE_APIAA"),
    "sk-ant-".concat("admin01-", "FAKE_ADMINAA"),
  ];
  const input = `args = ["${tokens.join('", "')}", "${claudeOAuthPrefixOnly}"]`;
  const expected = `args = ["<redacted>", "<redacted>", "<redacted>", "<redacted>", "${claudeOAuthPrefixOnly}"]`;

  expect(sanitizeCodexTomlMcpText(input)).toBe(expected);
  expect(sanitizeCodexTomlForAudit(input)).toBe(expected);
});
