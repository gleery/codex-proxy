/**
 * Account acquisition / release helpers for the proxy handler.
 *
 * Wraps AccountPool.acquire/release with logging and idempotent-release guard.
 */

import type { AccountPool } from "../../auth/account-pool.js";
import type { AcquiredAccount } from "../../auth/types.js";
import type { UsageInfo } from "../../translation/codex-event-extractor.js";

/**
 * The request a slot belongs to: its release guard (the same Set passed to
 * {@link releaseAccount}) plus a short label for stale-slot diagnostics.
 */
export interface AccountSlotOwner {
  released: Set<string>;
  label?: string;
}

/** Diagnostic label for a request's account slots — never includes credentials. */
export function formatSlotOwnerLabel(tag: string, requestId?: string): string {
  return requestId ? `rid=${requestId.slice(0, 8)} ${tag}` : tag;
}

/**
 * Acquire an account from the pool for the given model.
 * Returns null when no account is available.
 *
 * With an `owner`, the slot is recorded against the request's release guard so
 * {@link releaseAccount} frees exactly this slot, and the guard forgets any
 * earlier release of the same account: a request that releases an account and
 * later lands on it again (empty-response retry, drift-defense re-verify) holds
 * a new slot that still has to be released.
 */
export function acquireAccount(
  pool: AccountPool,
  model: string,
  excludeIds?: string[],
  tag?: string,
  preferredEntryId?: string,
  serviceTier?: string | null,
  owner?: AccountSlotOwner,
): AcquiredAccount | null {
  const acquired = pool.acquire({
    model,
    excludeIds,
    preferredEntryId,
    ...(serviceTier != null ? { serviceTier } : {}),
    ...(owner ? { owner: owner.released, ...(owner.label ? { ownerLabel: owner.label } : {}) } : {}),
  });
  if (!acquired && tag) {
    console.warn(`[${tag}] No available account for model "${model}"`);
  }
  if (acquired && owner) owner.released.delete(acquired.entryId);
  return acquired;
}

/**
 * Release an account back to the pool.
 *
 * When a `guard` Set is provided, the release is idempotent:
 * if the entryId has already been released (tracked in the set),
 * the call is silently skipped. This prevents the 7-release-point
 * problem in the old proxy handler.
 */
export function releaseAccount(
  pool: AccountPool,
  entryId: string,
  usage?: UsageInfo,
  guard?: Set<string>,
): void {
  if (guard) {
    if (guard.has(entryId)) return;
    guard.add(entryId);
    pool.release(entryId, usage, guard);
    return;
  }
  pool.release(entryId, usage);
}

/**
 * Free the request's slot on `entryId` without recording a request — for a
 * retry that switches accounts after the failed attempt was already accounted
 * for (a 429 counts itself) or the account's status changed. Shares the guard
 * with {@link releaseAccount}, so a later release of the same account is a no-op.
 */
export function releaseAccountSlot(
  pool: AccountPool,
  entryId: string,
  guard: Set<string>,
): void {
  if (guard.has(entryId)) return;
  guard.add(entryId);
  pool.releaseWithoutCounting(entryId, guard);
}
