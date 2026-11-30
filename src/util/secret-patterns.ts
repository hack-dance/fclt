// The payload permits hyphens, including at the end where \b would cut it short.
export const ANTHROPIC_TOKEN_RE = /\bsk-ant-[A-Za-z0-9]+-[A-Za-z0-9_-]+/;
export const ANTHROPIC_TOKENS_RE = new RegExp(ANTHROPIC_TOKEN_RE, "g");

const OTHER_INLINE_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/;
export const INLINE_SECRET_RE = new RegExp(
  `${ANTHROPIC_TOKEN_RE.source}|${OTHER_INLINE_SECRET_RE.source}`,
  "g"
);
