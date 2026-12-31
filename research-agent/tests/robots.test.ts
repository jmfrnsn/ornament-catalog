import { describe, expect, it } from "vitest";
import { isPathAllowed, parseRobots } from "../src/http/robots.js";

// Trimmed from the live www.loc.gov/robots.txt (December 2026).
const LOC = `
User-agent: 008
Disallow: /

User-agent: *
Disallow: /cgi-bin/
Disallow: /search
Disallow: /pictures/search
Crawl-Delay: 5
`;

describe("robots", () => {
  it("uses the * group and reads Crawl-delay case-insensitively", () => {
    const rules = parseRobots(LOC, "provenance-agent");
    expect(rules.crawlDelaySeconds).toBe(5);
    expect(isPathAllowed(rules, "/collections/chronicling-america/?q=film&fo=json")).toBe(true);
    expect(isPathAllowed(rules, "/search/?q=film")).toBe(false);
  });

  it("prefers a group naming our product token over *", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /\n\nUser-agent: provenance-agent\nAllow: /\n", "provenance-agent");
    expect(isPathAllowed(rules, "/anything")).toBe(true);
  });

  it("applies longest match, with Allow winning ties", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /a\nAllow: /a/b\nDisallow: /x\nAllow: /x\n", "bot");
    expect(isPathAllowed(rules, "/a/c")).toBe(false);
    expect(isPathAllowed(rules, "/a/b/c")).toBe(true);
    expect(isPathAllowed(rules, "/x")).toBe(true);
  });

  it("supports * and $ wildcards", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /*.pdf$\n", "bot");
    expect(isPathAllowed(rules, "/paper.pdf")).toBe(false);
    expect(isPathAllowed(rules, "/paper.pdf?x=1")).toBe(true);
  });

  it("allows everything when no group applies", () => {
    expect(isPathAllowed(parseRobots("User-agent: otherbot\nDisallow: /\n", "bot"), "/")).toBe(true);
  });
});
