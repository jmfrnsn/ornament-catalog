import { describe, expect, it } from "vitest";
import { configSnapshot, parseConfig, secretValues, userAgent } from "../src/config.js";

const base = { CONTACT_EMAIL: "researcher@example.org" };

describe("config", () => {
  it("applies defaults and leaves the OpenAlex mailto opt-in", () => {
    const cfg = parseConfig(base);
    expect(cfg.HTTP_MAX_RETRIES).toBe(4);
    expect(cfg.CACHE_TTL_HOURS).toBe(168);
    expect(cfg.LLM_PROVIDER).toBe("mock");
    expect(cfg.OPENALEX_MAILTO).toBeUndefined();
  });

  it("treats empty strings from .env as unset", () => {
    const cfg = parseConfig({ ...base, OPENALEX_API_KEY: "", SUPABASE_URL: "", HTTP_MAX_RETRIES: "" });
    expect(cfg.OPENALEX_API_KEY).toBeUndefined();
    expect(cfg.SUPABASE_URL).toBeUndefined();
    expect(cfg.HTTP_MAX_RETRIES).toBe(4);
  });

  it("requires a valid contact email", () => {
    expect(() => parseConfig({})).toThrow(/CONTACT_EMAIL/);
    expect(() => parseConfig({ CONTACT_EMAIL: "nope" })).toThrow(/CONTACT_EMAIL/);
  });

  it("enforces the hard retry ceiling", () => {
    expect(() => parseConfig({ ...base, HTTP_MAX_RETRIES: "50" })).toThrow(/HTTP_MAX_RETRIES/);
  });

  it("never puts secret values in the run snapshot", () => {
    const cfg = parseConfig({ ...base, OPENALEX_API_KEY: "oa-secret-123", LLM_API_KEY: "llm-secret-456" });
    const snap = JSON.stringify(configSnapshot(cfg));
    expect(snap).not.toContain("oa-secret-123");
    expect(snap).not.toContain("llm-secret-456");
    expect(configSnapshot(cfg).OPENALEX_API_KEY).toBe("[set]");
    expect(configSnapshot(cfg).SUPABASE_SERVICE_ROLE_KEY).toBe("[unset]");
    expect(secretValues(cfg)).toEqual(["oa-secret-123", "llm-secret-456"]);
  });

  it("builds a descriptive User-Agent with the contact email", () => {
    expect(userAgent(parseConfig(base))).toBe(
      "provenance-agent/0.1 (provenance-first research agent; mailto:researcher@example.org)",
    );
  });
});
