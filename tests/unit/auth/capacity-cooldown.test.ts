/**
 * Tests for per-account capacity lock tracking (src/auth/capacity-cooldown.ts).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createMockConfig } from "@helpers/config.js";
import { setConfigForTesting, resetConfigForTesting } from "@src/config.js";
import {
  _resetCapacityStateForTesting,
  getCapacitySnapshot,
  isCapacityAvoided,
  recordAccountRequest,
  recordCapacityError,
  recordCapacitySuccess,
} from "@src/auth/capacity-cooldown.js";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

function fail(entryId: string, times: number, startMs: number, code = "server_is_overloaded") {
  let last = null as ReturnType<typeof recordCapacityError> | null;
  for (let i = 0; i < times; i++) last = recordCapacityError(entryId, code, undefined, startMs + i * 1000);
  return last!;
}

describe("capacity cooldown", () => {
  beforeEach(() => {
    _resetCapacityStateForTesting();
    setConfigForTesting(createMockConfig({
      auth: { capacity_cooldown: { enabled: true, threshold: 3, backoff_minutes: [5, 15, 30] } },
    }));
  });

  afterEach(() => {
    resetConfigForTesting();
  });

  it("does not lock an account below the threshold", () => {
    const outcome = fail("a", 2, T0);
    expect(outcome.enteredCooldown).toBe(false);
    expect(isCapacityAvoided("a", 0, T0 + 3000)).toBe(false);
    expect(getCapacitySnapshot("a", T0 + 3000).state).toBe("ok");
  });

  it("locks the account for the first backoff step at the threshold", () => {
    const outcome = fail("a", 3, T0);
    expect(outcome).toMatchObject({ enteredCooldown: true, cooldownMinutes: 5, consecutive: 3, lockLevel: 1 });
    expect(isCapacityAvoided("a", 0, T0 + 4 * MIN)).toBe(true);
    const snap = getCapacitySnapshot("a", T0 + 4 * MIN);
    expect(snap.state).toBe("cooling");
    expect(snap.cooldown_until).toBe(new Date(T0 + 2000 + 5 * MIN).toISOString());
    expect(snap.last_error_code).toBe("server_is_overloaded");
  });

  it("does not extend a running cooldown when in-flight requests keep failing", () => {
    fail("a", 3, T0);
    const during = recordCapacityError("a", "server_is_overloaded", undefined, T0 + MIN);
    expect(during.enteredCooldown).toBe(false);
    expect(getCapacitySnapshot("a", T0 + MIN).cooldown_until).toBe(new Date(T0 + 2000 + 5 * MIN).toISOString());
  });

  it("probes with one request at a time once the cooldown ends", () => {
    fail("a", 3, T0);
    const after = T0 + 6 * MIN;
    expect(getCapacitySnapshot("a", after).state).toBe("probing");
    expect(isCapacityAvoided("a", 0, after)).toBe(false);
    expect(isCapacityAvoided("a", 1, after)).toBe(true);
  });

  it("re-locks for a longer step when the probe fails, capped at the last step", () => {
    fail("a", 3, T0);
    const probe1 = recordCapacityError("a", "turn_rate_limit_exceeded", undefined, T0 + 6 * MIN);
    expect(probe1).toMatchObject({ enteredCooldown: true, cooldownMinutes: 15, lockLevel: 2 });
    const probe2 = recordCapacityError("a", "turn_rate_limit_exceeded", undefined, T0 + 22 * MIN);
    expect(probe2).toMatchObject({ enteredCooldown: true, cooldownMinutes: 30, lockLevel: 3 });
    const probe3 = recordCapacityError("a", "turn_rate_limit_exceeded", undefined, T0 + 53 * MIN);
    expect(probe3).toMatchObject({ enteredCooldown: true, cooldownMinutes: 30, lockLevel: 4 });
    expect(getCapacitySnapshot("a", T0 + 53 * MIN).locked_since).toBe(new Date(T0 + 2000).toISOString());
  });

  it("clears the lock and the streak on a successful response", () => {
    fail("a", 3, T0);
    recordCapacitySuccess("a", T0 + 6 * MIN);
    expect(isCapacityAvoided("a", 5, T0 + 6 * MIN)).toBe(false);
    const snap = getCapacitySnapshot("a", T0 + 6 * MIN);
    expect(snap).toMatchObject({ state: "ok", consecutive_errors: 0, lock_level: 0, locked_since: null });
    // History stays visible for the dashboard.
    expect(snap.errors_60m).toBe(3);
    // A fresh streak starts at the first step again.
    expect(fail("a", 3, T0 + 7 * MIN).cooldownMinutes).toBe(5);
  });

  it("starts a new streak at level 0 after an hour without capacity errors", () => {
    fail("a", 3, T0);
    const later = T0 + 2 * 60 * MIN;
    const outcome = recordCapacityError("a", "server_is_overloaded", undefined, later);
    expect(outcome).toMatchObject({ enteredCooldown: false, consecutive: 1, lockLevel: 0 });
  });

  it("counts errors per window and requests in the last 10 minutes", () => {
    recordCapacityError("a", "server_is_overloaded", undefined, T0);
    recordCapacityError("a", "server_is_overloaded", undefined, T0 + 30 * MIN);
    recordCapacitySuccess("a", T0 + 30 * MIN);
    recordAccountRequest("a", T0 + 25 * MIN);
    recordAccountRequest("a", T0 + 38 * MIN);
    recordAccountRequest("a", T0 + 39 * MIN);
    const snap = getCapacitySnapshot("a", T0 + 41 * MIN);
    expect(snap.errors_10m).toBe(0);
    expect(snap.errors_60m).toBe(2);
    expect(snap.requests_10m).toBe(2);
  });

  it("keeps accounts independent", () => {
    fail("a", 3, T0);
    expect(isCapacityAvoided("b", 0, T0 + MIN)).toBe(false);
    expect(getCapacitySnapshot("b", T0 + MIN)).toMatchObject({ state: "ok", errors_60m: 0 });
  });

  it("only counts errors when disabled", () => {
    setConfigForTesting(createMockConfig({
      auth: { capacity_cooldown: { enabled: false, threshold: 3, backoff_minutes: [5] } },
    }));
    const outcome = fail("a", 5, T0);
    expect(outcome.enteredCooldown).toBe(false);
    expect(isCapacityAvoided("a", 0, T0 + MIN)).toBe(false);
    expect(getCapacitySnapshot("a", T0 + MIN).errors_60m).toBe(5);
  });
});
