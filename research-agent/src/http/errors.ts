import { redact } from "../log.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    detail = "",
  ) {
    super(`HTTP ${status} for ${redact(url)}${detail ? `: ${detail}` : ""}`);
    this.name = "HttpError";
  }
}

export class RetriesExhaustedError extends Error {
  constructor(
    readonly url: string,
    readonly attempts: number,
    readonly lastProblem: string,
  ) {
    super(`Gave up on ${redact(url)} after ${attempts} attempts (last: ${lastProblem})`);
    this.name = "RetriesExhaustedError";
  }
}

export class RobotsDisallowedError extends Error {
  constructor(readonly url: string) {
    super(`robots.txt disallows ${redact(url)}`);
    this.name = "RobotsDisallowedError";
  }
}

export class BlockedHostError extends Error {
  constructor(readonly host: string) {
    super(`Refusing to contact blocked host ${host}`);
    this.name = "BlockedHostError";
  }
}
