/**
 * Checks that run before a request leaves your machine, so a typo is a clear local error instead of a round trip.
 * Every limit is the live API's own (`GET /v1/openapi.json` and the Catalyst constants). If the server ever allows more,
 * the server is still the judge: these checks only stop requests it would refuse.
 */
import { InvalidRequestError } from "./errors.js";

export const WAVE_MODEL = "wave-apex-v1";
export const WAVE_MODELS = [WAVE_MODEL] as const;
/** Spellings people reasonably type; they are sent as the real name. */
export const WAVE_MODEL_ALIASES: Record<string, string> = { "wave-apex": WAVE_MODEL, "wave-apex-1": WAVE_MODEL, "wave-apex-v1": WAVE_MODEL, wave_apex_v1: WAVE_MODEL };

export const COMPOSER_MODEL = "composer-omni-2.5";
export const COMPOSER_MODELS = ["composer-omni-2.5", "composer-omni-2.0", "wave-composer-omni-v1", "wave-composer-pulse-v1"] as const;
export const COMPOSER_MODEL_ALIASES: Record<string, string> = { "composer-omni-25": COMPOSER_MODEL, "composer-omni": COMPOSER_MODEL, "composer-omni-2": "composer-omni-2.0" };

export const EFFORTS = ["low", "medium"] as const;
const EFFORT_ALIASES: Record<string, string> = { mid: "medium" };

export const DOWNLOAD_FORMATS = ["mp3", "wav", "flac", "ogg", "mid", "midi", "mp4"] as const;
export const DISPOSITIONS = ["attachment", "inline"] as const;

export const LIMITS = { steps: [10, 50], guidanceScale: [1, 10], maxDuration: 300, maxPrompt: 8000, maxPrompts: 50, maxExpiresIn: 365 * 24 * 3600 } as const;
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export function bad(field: string, message: string): InvalidRequestError {
  return new InvalidRequestError(`${field}: ${message}`, { status: 422, code: "INVALID_REQUEST", details: [{ field, message, client_side: true }] });
}

export function model(value: string, valid: readonly string[], aliases: Record<string, string>): string {
  const key0 = String(value).trim().toLowerCase();
  const key = aliases[key0] ?? key0;
  if (!valid.includes(key)) throw bad("model", `unknown model ${JSON.stringify(value)}. Use one of: ${valid.join(", ")}.`);
  return key;
}

export function effort(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const key0 = String(value).trim().toLowerCase();
  const key = EFFORT_ALIASES[key0] ?? key0;
  if (!(EFFORTS as readonly string[]).includes(key)) throw bad("effort", `unknown effort ${JSON.stringify(value)}. Use 'low' or 'medium' ('mid' also works).`);
  return key;
}

export function number(field: string, value: unknown, low: number | undefined, high: number | undefined, o: { integer?: boolean; exclusiveLow?: boolean } = {}): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || (o.integer && !Number.isInteger(value))) throw bad(field, `must be ${o.integer ? "an integer" : "a number"}, got ${JSON.stringify(value)}.`);
  if ((low !== undefined && (o.exclusiveLow ? value <= low : value < low)) || (high !== undefined && value > high)) {
    throw bad(field, `must be ${o.exclusiveLow ? `more than ${low}` : `at least ${low}`}${high !== undefined ? ` and at most ${high}` : ""}, got ${value}.`);
  }
}

export function prompt(value: string | undefined, o: { required?: boolean; field?: string } = {}): void {
  const field = o.field ?? "prompt";
  if (value === undefined) { if (o.required) throw bad(field, "is required."); return; }
  if (typeof value !== "string" || !value.trim()) throw bad(field, "must be a non-empty string.");
  if (value.length > LIMITS.maxPrompt) throw bad(field, `is ${value.length} characters; the limit is ${LIMITS.maxPrompt}.`);
}

export function prompts(value: string[] | undefined): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.maxPrompts) throw bad("prompts", `needs 1 to ${LIMITS.maxPrompts} prompts, got ${Array.isArray(value) ? value.length : 0}.`);
  value.forEach((p, i) => prompt(p, { field: `prompts[${i}]` }));
}

export function identifier(field: string, value: string | undefined): void {
  if (value !== undefined && !(typeof value === "string" && ID_PATTERN.test(value))) throw bad(field, "must start with a letter or digit and use only letters, digits, '.', '_', ':' and '-' (max 160 characters).");
}

export function format(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const key = String(value).trim().toLowerCase().replace(/^\./, "");
  if (!(DOWNLOAD_FORMATS as readonly string[]).includes(key)) throw bad("format", `unsupported format ${JSON.stringify(value)}. Use one of: ${DOWNLOAD_FORMATS.join(", ")}.`);
  return key;
}

export function disposition(value: string | undefined): void {
  if (value !== undefined && !(DISPOSITIONS as readonly string[]).includes(value)) throw bad("disposition", "must be 'attachment' or 'inline'.");
}

export function linkOptions(o: { expires_in?: number | undefined; disposition?: string | undefined }): void {
  number("expires_in", o.expires_in, 0, LIMITS.maxExpiresIn, { integer: true, exclusiveLow: true });
  disposition(o.disposition);
}

export function checkWave(p: { prompt?: string | undefined; prompts?: string[] | undefined; model?: string | undefined; steps?: number | undefined; guidance_scale?: number | undefined; duration?: number | undefined; session_id?: string | undefined }): string {
  if (p.prompt === undefined && (!p.prompts || p.prompts.length === 0)) throw bad("prompt", "give a prompt or a list of prompts.");
  if (p.prompt !== undefined && p.prompts) throw bad("prompt", "give prompt or prompts, not both.");
  prompt(p.prompt);
  prompts(p.prompts);
  number("steps", p.steps, LIMITS.steps[0], LIMITS.steps[1], { integer: true });
  number("guidance_scale", p.guidance_scale, LIMITS.guidanceScale[0], LIMITS.guidanceScale[1]);
  number("duration", p.duration, 0, LIMITS.maxDuration, { exclusiveLow: true });
  identifier("session_id", p.session_id);
  return model(p.model ?? WAVE_MODEL, WAVE_MODELS, WAVE_MODEL_ALIASES);
}

export function checkCompose(p: { prompt: string; model?: string | undefined; effort?: string | undefined; duration?: number | undefined; session_id?: string | undefined }): { model: string; effort: string | undefined } {
  prompt(p.prompt, { required: true });
  number("duration", p.duration, 0, LIMITS.maxDuration, { exclusiveLow: true });
  identifier("session_id", p.session_id);
  return { model: model(p.model ?? COMPOSER_MODEL, COMPOSER_MODELS, COMPOSER_MODEL_ALIASES), effort: effort(p.effort) };
}
