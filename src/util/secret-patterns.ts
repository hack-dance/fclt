// Tokens can follow encoded separators like %20 and end in hyphens.
export const ANTHROPIC_TOKEN_RE = /sk-ant-[A-Za-z0-9]+-[A-Za-z0-9_-]+/;
export const ANTHROPIC_TOKENS_RE = new RegExp(ANTHROPIC_TOKEN_RE, "g");

const OTHER_INLINE_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g;

export function redactInlineSecretTokens(value: string): string {
  // A generic match can consume the start of an adjacent Anthropic token.
  return value
    .replace(ANTHROPIC_TOKENS_RE, "<redacted>")
    .replace(OTHER_INLINE_SECRET_RE, "<redacted>");
}

export function hasInlineSecretToken(value: string): boolean {
  return (
    ANTHROPIC_TOKEN_RE.test(value) ||
    value.search(OTHER_INLINE_SECRET_RE) !== -1
  );
}
