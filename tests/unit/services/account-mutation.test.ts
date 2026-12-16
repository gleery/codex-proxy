/**
 * AccountMutationService tests — zero vi.mock().
 * All deps injected via constructor.
 */

import { describe, it, expect, afterEach } from "vitest";
import { createMemoryPersistence } from "@helpers/account-pool-factory.js";
import { createValidJwt } from "@helpers/jwt.js";
import { AccountPool } from "@src/auth/account-pool.js";
import {
  AccountMutationService,
  type MutationDeps,
} from "@src/services/account-mutation.js";
import {
  _resetCapacityStateForTesting,
  configureCapacityAutoDisable,
  recordCapacityError,
  recordCapacitySuccess,
} from "@src/auth/capacity-cooldown.js";

function makePool(): AccountPool {
  return new AccountPool({
    persistence: createMemoryPersistence(),
    rotationStrategy: "least_used",
    initialToken: null,
    rateLimitBackoffSeconds: 300,
  });
}

function makeDeps(): MutationDeps & {
  scheduleCalls: string[];
  cookieCalls: string[];
  warningCalls: string[];
} {
  const scheduleCalls: string[] = [];
  const cookieCalls: string[] = [];
  const warningCalls: string[] = [];
  return {
    scheduleCalls,
    cookieCalls,
    warningCalls,
    clearSchedule(id) { scheduleCalls.push(id); },
    clearCookies(id) { cookieCalls.push(id); },
    clearWarnings(id) { warningCalls.push(id); },
  };
}

describe("AccountMutationService", () => {
  describe("deleteBatch", () => {
    it("removes existing accounts", () => {
      const pool = makePool();
      const id1 = pool.addAccount(createValidJwt({ accountId: "a1" }));
      const id2 = pool.addAccount(createValidJwt({ accountId: "a2" }));

      const deps = makeDeps();
      const svc = new AccountMutationService(pool, deps);
      const result = svc.deleteBatch([id1, id2]);

      expect(result.deleted).toBe(2);
      expect(result.notFound).toHaveLength(0);
      expect(pool.getAccounts()).toHaveLength(0);
    });

    it("tracks not-found ids", () => {
      const pool = makePool();
      const id = pool.addAccount(createValidJwt({ accountId: "a1" }));

      const svc = new AccountMutationService(pool, makeDeps());
      const result = svc.deleteBatch([id, "nonexistent"]);

      expect(result.deleted).toBe(1);
      expect(result.notFound).toEqual(["nonexistent"]);
    });

    it("calls clearSchedule + clearCookies + clearWarnings for deleted accounts", () => {
      const pool = makePool();
      const id = pool.addAccount(createValidJwt({ accountId: "a1" }));

      const deps = makeDeps();
      const svc = new AccountMutationService(pool, deps);
      svc.deleteBatch([id]);

      expect(deps.scheduleCalls).toEqual([id]);
      expect(deps.cookieCalls).toEqual([id]);
      expect(deps.warningCalls).toEqual([id]);
    });

    it("calls clearSchedule even for not-found ids (schedule cleanup)", () => {
      const pool = makePool();
      const deps = makeDeps();
      const svc = new AccountMutationService(pool, deps);
      svc.deleteBatch(["ghost"]);

      // clearSchedule is called unconditionally (same as original route behavior)
      expect(deps.scheduleCalls).toEqual(["ghost"]);
      // cookies + warnings only for actually deleted accounts
      expect(deps.cookieCalls).toHaveLength(0);
      expect(deps.warningCalls).toHaveLength(0);
    });
  });

  describe("setStatusBatch", () => {
    it("updates status for existing accounts", () => {
      const pool = makePool();
      const id1 = pool.addAccount(createValidJwt({ accountId: "a1" }));
      const id2 = pool.addAccount(createValidJwt({ accountId: "a2" }));

      const svc = new AccountMutationService(pool, makeDeps());
      const result = svc.setStatusBatch([id1, id2], "disabled");

      expect(result.updated).toBe(2);
      expect(result.notFound).toHaveLength(0);
      expect(pool.getAccounts()[0].status).toBe("disabled");
      expect(pool.getAccounts()[1].status).toBe("disabled");
    });

    it("tracks not-found ids", () => {
      const pool = makePool();
      const id = pool.addAccount(createValidJwt({ accountId: "a1" }));

      const svc = new AccountMutationService(pool, makeDeps());
      const result = svc.setStatusBatch([id, "nonexistent"], "active");

      expect(result.updated).toBe(1);
      expect(result.notFound).toEqual(["nonexistent"]);
    });

    it("can re-enable disabled accounts", () => {
      const pool = makePool();
      const id = pool.addAccount(createValidJwt({ accountId: "a1" }));
      pool.markStatus(id, "disabled");

      const svc = new AccountMutationService(pool, makeDeps());
      svc.setStatusBatch([id], "active");

      expect(pool.getAccounts()[0].status).toBe("active");
    });
  });
});

describe("capacity auto-disable through the account pool", () => {
  afterEach(() => _resetCapacityStateForTesting());

  function setup() {
    _resetCapacityStateForTesting();
    const pool = makePool();
    const restricted = pool.addAccount(createValidJwt({ accountId: "r1", email: "r@test.com" }));
    const healthy = pool.addAccount(createValidJwt({ accountId: "h1", email: "h@test.com" }));
    // Same wiring as src/index.ts.
    configureCapacityAutoDisable({
      listActiveAccountIds: () => pool.getActiveEntryIds(),
      disableAccount: (id, nowMs) => pool.disableForCapacity(id, nowMs),
    });
    return { pool, restricted, healthy };
  }

  function restrict(id: string, healthy: string, startMs: number) {
    for (let i = 0; i < 5; i++) {
      recordCapacitySuccess(healthy, startMs + i * 1000);
      recordCapacityError(id, "server_is_overloaded", undefined, startMs + i * 1000);
    }
  }

  const info = (pool: AccountPool, id: string) => pool.getAccounts().find((a) => a.id === id)!;

  it("disables the restricted account and records why, leaving the others active", () => {
    const { pool, restricted, healthy } = setup();
    const start = Date.UTC(2026, 11, 16, 1, 30, 0);
    restrict(restricted, healthy, start);

    expect(info(pool, restricted)).toMatchObject({
      status: "disabled",
      disabledReason: "capacity",
      disabledAt: new Date(start + 4000).toISOString(),
    });
    expect(info(pool, healthy).status).toBe("active");
    expect(info(pool, healthy).disabledReason).toBeUndefined();
    expect(pool.getActiveEntryIds()).toEqual([healthy]);
  });

  it("re-enabling clears the reason and the old errors", () => {
    const { pool, restricted, healthy } = setup();
    const start = Date.now();
    restrict(restricted, healthy, start);

    new AccountMutationService(pool, makeDeps()).setStatusBatch([restricted], "active");
    expect(info(pool, restricted).status).toBe("active");
    expect(info(pool, restricted).disabledReason).toBeUndefined();

    // A single new error must not disable it again.
    recordCapacitySuccess(healthy, start + 10_000);
    recordCapacityError(restricted, "server_is_overloaded", undefined, start + 10_000);
    expect(info(pool, restricted).status).toBe("active");
  });

  it("does not touch an account the operator already disabled", () => {
    const { pool, restricted, healthy } = setup();
    pool.markStatus(restricted, "disabled");
    expect(pool.disableForCapacity(restricted)).toBe(false);
    expect(info(pool, restricted).disabledReason).toBeUndefined();
    expect(info(pool, healthy).status).toBe("active");
  });
});
