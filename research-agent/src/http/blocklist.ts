// Hosts this project will never contact, regardless of configuration.
// Matched against hostname labels so mirrors on other TLDs are caught too.
const BLOCKED_LABELS = ["sci-hub", "scihub", "annas-archive", "libgen", "z-library", "zlibrary", "z-lib", "1lib", "b-ok"];

export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return BLOCKED_LABELS.some((label) => host === label || host.startsWith(`${label}.`) || host.includes(`.${label}.`));
}
