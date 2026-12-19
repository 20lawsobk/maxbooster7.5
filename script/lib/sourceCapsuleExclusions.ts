/**
 * Root-only source capsule exclusions for repository-local rehearsal copies.
 *
 * These directories remain in the checkout for inspection and history, but
 * must not be hashed into or copied into a deployable source capsule.
 */
export const SOURCE_CAPSULE_ROOT_EXCLUDES = Object.freeze([
  "data",
  "uploads",
  "deploy-capsule",
  "maxbooster7.5",
  ".pythonlibs",
  "hardware",
  "reports",
  ".pdim-scratch-*",
  ".task123-publishing-candidate",
]);

/** Credential-shaped names never enter a source capsule, regardless of gitignore. */
export const SOURCE_CAPSULE_SECRET_DENYLIST = Object.freeze([
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.crt",
  "*.p12",
  "*.pfx",
  "*.keystore",
  "id_rsa*",
  "id_ed25519*",
  "*.gpg",
  "service-account*.json",
  "credentials*.json",
  "secrets*.json",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".ssh",
]);

function secretPatternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split(/([*?])/g)
    .map((part) => part === "*" ? "[^/]*" : part === "?" ? "[^/]" :
      part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
    .join("");
  return new RegExp(`(^|/)${escaped}(/|$)`);
}

const secretMatchers = SOURCE_CAPSULE_SECRET_DENYLIST.map(secretPatternToRegExp);

export function isSourceCapsuleSecretLikePath(relativePath: string): boolean {
  return secretMatchers.some((matcher) => matcher.test(relativePath.replace(/\\/g, "/")));
}
