// Minimal RFC 9309 robots.txt support: user-agent groups, Allow/Disallow with
// longest-match precedence, "*" and "$" wildcards, plus the non-standard
// Crawl-delay directive, which we honor as a minimum request spacing.

export interface RobotsRules {
  allow: string[];
  disallow: string[];
  crawlDelaySeconds?: number;
}

interface Group {
  agents: string[];
  rules: RobotsRules;
}

export const ALLOW_ALL: RobotsRules = { allow: [], disallow: [] };
export const DISALLOW_ALL: RobotsRules = { allow: [], disallow: ["/"] };

export function parseRobots(text: string, productToken: string): RobotsRules {
  const groups: Group[] = [];
  let current: Group | undefined;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const field = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();

    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: { allow: [], disallow: [] } };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === "allow" && value) current.rules.allow.push(value);
    else if (field === "disallow" && value) current.rules.disallow.push(value);
    else if (field === "crawl-delay") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.rules.crawlDelaySeconds = seconds;
    }
  }

  const token = productToken.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== "*" && token.startsWith(a)));
  const chosen = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes("*"));
  return mergeGroups(chosen.map((g) => g.rules));
}

function mergeGroups(all: RobotsRules[]): RobotsRules {
  const merged: RobotsRules = { allow: [], disallow: [] };
  for (const r of all) {
    merged.allow.push(...r.allow);
    merged.disallow.push(...r.disallow);
    if (r.crawlDelaySeconds !== undefined) {
      merged.crawlDelaySeconds = Math.max(merged.crawlDelaySeconds ?? 0, r.crawlDelaySeconds);
    }
  }
  return merged;
}

function patternToRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${anchored ? "$" : ""}`);
}

/** Longest matching rule wins; on a tie, Allow wins (RFC 9309 section 2.2.2). */
export function isPathAllowed(rules: RobotsRules, pathWithQuery: string): boolean {
  let best: { length: number; allow: boolean } | undefined;
  const consider = (patterns: string[], allow: boolean) => {
    for (const p of patterns) {
      if (!patternToRegex(p).test(pathWithQuery)) continue;
      if (!best || p.length > best.length || (p.length === best.length && allow)) {
        best = { length: p.length, allow };
      }
    }
  };
  consider(rules.disallow, false);
  consider(rules.allow, true);
  return best ? best.allow : true;
}
