import { embeddedVersion } from "@/core/version.ts";

/**
 * Decision 022: every request mini-edith itself sends names mini-edith and its version. Only mini-edith's own
 * transport merges these headers in; the persistent browser contexts and the pages they open are never
 * tagged.
 */
export const fingerprintHeaderName = "X-Mini-Edith-Client";

let enabled = true;
let token: string | undefined;

/** Set once per process from the `fingerprint` setting; on unless the setting says false. */
export function setFingerprintEnabled(value: boolean): void {
  enabled = value;
}

/** `mini-edith/<version>`: mini-edith and its version only, never the user or the host. */
export function fingerprintToken(): string {
  token ??= `mini-edith/${embeddedVersion()}`;
  return token;
}

/** Headers for a browserless transport: its `User-Agent` is replaced by the fingerprint. */
export function fingerprintHeaders(): Record<string, string> {
  if (!enabled) return {};
  return { "User-Agent": fingerprintToken(), [fingerprintHeaderName]: fingerprintToken() };
}
