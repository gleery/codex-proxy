/**
 * Per-account capacity lock tracking (`auth.capacity_cooldown`).
 *
 * Under heavy load the Codex backend can lock a single account: every request
 * on it fails with `server_is_overloaded` ("Selected model is at capacity") or
 * `turn_rate_limit_exceeded` ("Codex is at capacity") for tens of minutes,
 * while other accounts keep working. Treating each of those as an isolated
 * transient error kept the locked account in rotation, so every request it
 * was picked for failed once before being retried elsewhere (or, for
 * `turn_rate_limit_exceeded` frames after output started, failed outright).
 *
 * This module counts capacity errors per account. After `threshold`
 * consecutive errors (no success in between) the account enters a cooldown
 * whose length escalates with each repeat (`backoff_minutes`). When the
 * cooldown ends the account is probed: it takes at most one in-flight request
 * until a success clears the lock, and a failed probe re-enters a longer
 * cooldown at once.
 *
 * Avoidance is soft — the account lifecycle skips cooling/probing accounts
 * only while another account can take the request — so a backend-wide
 * capacity event never leaves the pool with nothing to route to.
 *
 * State is in-memory and resets on restart, like the Cloudflare cooldown.
 */

import { getConfig } from "../config.js";
import { appendErrorLog } from "../logs/error-log.js";

/** Upstream error codes that signal account/model capacity exhaustion. */
export const CAPACITY_ERROR_CODES: ReadonlySet<string> = new Set([
  "server_is_overloaded",
  "turn_rate_limit_exceeded",
]);

const DEFAULT_THRESHOLD = 3;
const DEFAULT_BACKOFF_MINUTES = [5, 15, 30, 60] as const;
/** A lock streak with no capacity error for this long starts over at level 0. */
const STALE_MS = 60 * 60 * 1000;
/** Error / request history kept for the dashboard counters. */
const HISTORY_MS = 60 * 60 * 1000;
const REQUEST_WINDOW_MS = 10 * 60 * 1000;
const MAX_HISTORY = 2000;

interface CapacityState {
  /** Capacity errors since the last successful response. */
  consecutive: number;
  /** Cooldowns entered in the current lock streak (drives the escalation). */
  lockLevel: number;
  /** 0 when not cooling. */
  cooldownUntilMs: number;
  lockedSinceMs: number | null;
  lastErrorAtMs: number;
  lastErrorCode: string | null;
  lastSuccessAtMs: number;
  errorTimes: number[];
}

const states = new Map<string, CapacityState>();
const requestTimes = new Map<string, number[]>();

function readCapacityConfig() {
  try {
    return getConfig()?.auth?.capacity_cooldown;
  } catch {
    // Config not loaded (isolated unit tests): fall back to the defaults.
    return undefined;
  }
}

function settings(): { enabled: boolean; threshold: number; backoffMinutes: readonly number[] } {
  const cfg = readCapacityConfig();
  const backoff = cfg?.backoff_minutes?.length ? cfg.backoff_minutes : DEFAULT_BACKOFF_MINUTES;
  return {
    enabled: cfg?.enabled ?? true,
    threshold: cfg?.threshold ?? DEFAULT_THRESHOLD,
    backoffMinutes: backoff,
  };
}

function prune(times: number[], nowMs: number, windowMs: number): void {
  const cutoff = nowMs - windowMs;
  let drop = 0;
  while (drop < times.length && times[drop] < cutoff) drop++;
  if (drop > 0) times.splice(0, drop);
  if (times.length > MAX_HISTORY) times.splice(0, times.length - MAX_HISTORY);
}

function getOrCreate(entryId: string): CapacityState {
  let state = states.get(entryId);
  if (!state) {
    state = {
      consecutive: 0,
      lockLevel: 0,
      cooldownUntilMs: 0,
      lockedSinceMs: null,
      lastErrorAtMs: 0,
      lastErrorCode: null,
      lastSuccessAtMs: 0,
      errorTimes: [],
    };
    states.set(entryId, state);
  }
  return state;
}

export interface CapacityErrorOutcome {
  /** True when this error moved the account into a (new) cooldown. */
  enteredCooldown: boolean;
  cooldownMinutes: number | null;
  consecutive: number;
  lockLevel: number;
}

/**
 * Record one capacity error on an account. Logs and writes an Errors-tab entry
 * when the account enters a cooldown. `label` identifies the request in logs.
 */
export function recordCapacityError(
  entryId: string,
  code: string,
  label?: string,
  nowMs: number = Date.now(),
): CapacityErrorOutcome {
  const state = getOrCreate(entryId);
  if (state.lastErrorAtMs > 0 && nowMs - state.lastErrorAtMs > STALE_MS) {
    state.consecutive = 0;
    state.lockLevel = 0;
    state.lockedSinceMs = null;
  }
  state.consecutive++;
  state.lastErrorAtMs = nowMs;
  state.lastErrorCode = code;
  state.errorTimes.push(nowMs);
  prune(state.errorTimes, nowMs, HISTORY_MS);

  const { enabled, threshold, backoffMinutes } = settings();
  const alreadyCooling = nowMs < state.cooldownUntilMs;
  if (!enabled || alreadyCooling || state.consecutive < threshold) {
    return { enteredCooldown: false, cooldownMinutes: null, consecutive: state.consecutive, lockLevel: state.lockLevel };
  }

  const minutes = backoffMinutes[Math.min(state.lockLevel, backoffMinutes.length - 1)];
  state.cooldownUntilMs = nowMs + minutes * 60_000;
  state.lockLevel++;
  if (state.lockedSinceMs === null) state.lockedSinceMs = nowMs;

  const lockedForMin = Math.round((nowMs - state.lockedSinceMs) / 60_000);
  const message =
    `Account ${entryId} hit ${state.consecutive} consecutive capacity errors (${code}); ` +
    `avoiding it for ${minutes} min (lock #${state.lockLevel}` +
    (state.lockLevel > 1 ? `, locked for ${lockedForMin} min so far` : "") +
    ")";
  console.warn(`[CapacityLock] ${message}${label ? ` — last request ${label}` : ""}`);
  appendErrorLog({
    source: "server",
    error: { name: "CapacityLockCooldown", message },
    context: {
      entryId,
      code,
      consecutive: state.consecutive,
      lockLevel: state.lockLevel,
      cooldownMinutes: minutes,
      ...(label ? { label } : {}),
    },
  });
  return { enteredCooldown: true, cooldownMinutes: minutes, consecutive: state.consecutive, lockLevel: state.lockLevel };
}

/** Record a successful response; clears any lock and the consecutive count. */
export function recordCapacitySuccess(entryId: string, nowMs: number = Date.now()): void {
  const state = states.get(entryId);
  if (!state) return;
  if (state.lockLevel > 0 && state.lockedSinceMs !== null) {
    const lockedMin = Math.round((nowMs - state.lockedSinceMs) / 60_000);
    console.log(
      `[CapacityLock] Account ${entryId} recovered after ${lockedMin} min ` +
        `(${state.lockLevel} cooldown${state.lockLevel > 1 ? "s" : ""}); back in normal rotation`,
    );
  }
  state.consecutive = 0;
  state.lockLevel = 0;
  state.cooldownUntilMs = 0;
  state.lockedSinceMs = null;
  state.lastSuccessAtMs = nowMs;
}

/**
 * Whether the account should be skipped while another account is available:
 * it is cooling, or its cooldown ended and a probe request is already in
 * flight on it.
 */
export function isCapacityAvoided(entryId: string, activeSlots: number, nowMs: number = Date.now()): boolean {
  const state = states.get(entryId);
  if (!state || state.lockLevel === 0) return false;
  if (nowMs < state.cooldownUntilMs) return true;
  return activeSlots > 0;
}

/** Count a request routed to an account (for the requests_10m dashboard rate). */
export function recordAccountRequest(entryId: string, nowMs: number = Date.now()): void {
  let times = requestTimes.get(entryId);
  if (!times) {
    times = [];
    requestTimes.set(entryId, times);
  }
  times.push(nowMs);
  prune(times, nowMs, REQUEST_WINDOW_MS);
}

export interface CapacitySnapshot {
  /** "ok" | "cooling" (skipped) | "probing" (cooldown over, one request at a time). */
  state: "ok" | "cooling" | "probing";
  consecutive_errors: number;
  errors_10m: number;
  errors_60m: number;
  requests_10m: number;
  lock_level: number;
  cooldown_until: string | null;
  locked_since: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
}

export function getCapacitySnapshot(entryId: string, nowMs: number = Date.now()): CapacitySnapshot {
  const requests = requestTimes.get(entryId);
  if (requests) prune(requests, nowMs, REQUEST_WINDOW_MS);
  const requests10m = requests?.length ?? 0;

  const state = states.get(entryId);
  if (!state) {
    return {
      state: "ok",
      consecutive_errors: 0,
      errors_10m: 0,
      errors_60m: 0,
      requests_10m: requests10m,
      lock_level: 0,
      cooldown_until: null,
      locked_since: null,
      last_error_code: null,
      last_error_at: null,
    };
  }
  prune(state.errorTimes, nowMs, HISTORY_MS);
  const cutoff10m = nowMs - REQUEST_WINDOW_MS;
  const cooling = nowMs < state.cooldownUntilMs;
  return {
    state: cooling ? "cooling" : state.lockLevel > 0 ? "probing" : "ok",
    consecutive_errors: state.consecutive,
    errors_10m: state.errorTimes.filter((t) => t >= cutoff10m).length,
    errors_60m: state.errorTimes.length,
    requests_10m: requests10m,
    lock_level: state.lockLevel,
    cooldown_until: cooling ? new Date(state.cooldownUntilMs).toISOString() : null,
    locked_since: state.lockedSinceMs !== null ? new Date(state.lockedSinceMs).toISOString() : null,
    last_error_code: state.lastErrorCode,
    last_error_at: state.lastErrorAtMs > 0 ? new Date(state.lastErrorAtMs).toISOString() : null,
  };
}

/** Visible for tests. */
export function _resetCapacityStateForTesting(): void {
  states.clear();
  requestTimes.clear();
}
