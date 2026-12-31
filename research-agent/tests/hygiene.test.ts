import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redact, configureLogging } from "../src/log.js";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const tracked = [...files("src"), ...files("supabase"), "README.md", ".env.example"];
const read = (p: string) => readFileSync(p, "utf8");

describe("repository hygiene", () => {
  it("contains no hard-coded secrets", () => {
    const patterns = [/sk-[A-Za-z0-9]{20,}/, /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/, /Bearer [A-Za-z0-9]{20,}/];
    for (const path of tracked) {
      for (const p of patterns) expect(read(path), path).not.toMatch(p);
    }
  });

  it("leaves every secret blank in .env.example", () => {
    const env = read(".env.example");
    for (const key of ["OPENALEX_API_KEY", "LLM_API_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
      expect(env).toMatch(new RegExp(`^${key}=$`, "m"));
    }
  });

  it("never links to piracy sources", () => {
    const link = /https?:\/\/[^\s"')]*(sci-?hub|annas-archive|libgen|z-?library|z-lib)/i;
    for (const path of tracked) expect(read(path), path).not.toMatch(link);
  });
});

describe("log redaction", () => {
  it("masks key parameters, bearer tokens, and registered secret values", () => {
    configureLogging({ secrets: ["super-secret-value"] });
    const line = redact("GET https://x.org/a?api_key=abc123&q=1 Authorization: Bearer tok.en super-secret-value");
    expect(line).not.toMatch(/abc123|tok\.en|super-secret-value/);
    expect(line).toContain("q=1");
  });
});
