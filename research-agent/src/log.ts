type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_PARAM = /([?&](?:api_key|apikey|key|token|access_token)=)[^&#\s]+/gi;
const BEARER = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/g;

let knownSecrets: string[] = [];
let threshold: Level = "info";

/** Register secret values so any accidental appearance in a log line is masked. */
export function configureLogging(opts: { level?: Level; secrets?: string[] }): void {
  if (opts.level) threshold = opts.level;
  if (opts.secrets) knownSecrets = opts.secrets.filter((s) => s.length >= 4);
}

export function redact(text: string): string {
  let out = text.replace(SECRET_PARAM, "$1[redacted]").replace(BEARER, "$1[redacted]");
  for (const secret of knownSecrets) out = out.split(secret).join("[redacted]");
  return out;
}

function emit(level: Level, message: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < ORDER[threshold]) return;
  const line = fields ? `${message} ${JSON.stringify(fields)}` : message;
  // Logs go to stderr so stdout stays clean for the Markdown report.
  console.error(`[${level}] ${redact(line)}`);
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => emit("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => emit("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => emit("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => emit("error", m, f),
};
