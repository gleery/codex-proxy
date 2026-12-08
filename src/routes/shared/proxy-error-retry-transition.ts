import type { AccountPool } from "../../auth/account-pool.js";
import type { CodexApi } from "../../proxy/codex-api.js";
import type { CookieJar } from "../../proxy/cookie-jar.js";
import type { ProxyPool } from "../../proxy/proxy-pool.js";
import { releaseAccount, releaseAccountSlot } from "./account-acquisition.js";
import { prepareProxyFallbackAccountRetry } from "./proxy-fallback-account-retry.js";
import type { ErrorAction } from "./proxy-error-handler.js";
import { annotateImageGenOutcome } from "./proxy-handler-utils.js";

export type ProxyErrorRetryTransitionResult =
  | {
      action: "respond";
      status: number;
      message: string;
      useFormat429?: true;
      modelRetried: boolean;
      /** Set when the retry decision found no usable account left (all
       *  exhausted) — the proxy handler may then route through the fallback
       *  upstream apikey as a last resort. */
      attemptFallback?: true;
    }
  | {
      action: "retry";
      entryId: string;
      api: CodexApi;
      prevSlotMs: number | null;
      serviceTier?: "default";
      modelRetried: boolean;
    };

export interface ApplyProxyErrorRetryTransitionOptions {
  accountPool: AccountPool;
  entryId: string;
  model: string;
  serviceTier?: string | null;
  triedEntryIds: string[];
  tag: string;
  decision: ErrorAction;
  released: Set<string>;
  /** Diagnostic label recorded on the fallback account's slot. */
  slotOwnerLabel?: string;
  restoreImplicitResumeRequest: () => void;
  modelRetried: boolean;
  expectsImageGen?: boolean;
  cookieJar?: CookieJar;
  proxyPool?: ProxyPool;
}

export function applyProxyErrorRetryTransition(
  options: ApplyProxyErrorRetryTransitionOptions,
): ProxyErrorRetryTransitionResult {
  const {
    accountPool,
    entryId,
    model,
    serviceTier,
    triedEntryIds,
    tag,
    decision,
    released,
    slotOwnerLabel,
    restoreImplicitResumeRequest,
    modelRetried,
    expectsImageGen,
    cookieJar,
    proxyPool,
  } = options;

  if (decision.action === "respond") {
    releaseAccount(accountPool, entryId, annotateImageGenOutcome(undefined, expectsImageGen), released);
    return {
      action: "respond",
      status: decision.status,
      message: decision.message,
      modelRetried,
    };
  }

  // Every retry moves to another account (the fallback acquire excludes the
  // tried ones), so this request's slot on the failed account is freed here.
  // Decisions without releaseBeforeRetry (429/402/403/401) have already
  // accounted for the attempt — a 429 counts itself, the others change the
  // account's status — so they free the slot without recording a request.
  // Their status change clears the account's slots only when the state
  // actually changes; without this, concurrent failures on one account held
  // their slots until the stale-slot TTL.
  if (decision.releaseBeforeRetry) {
    releaseAccount(accountPool, entryId, annotateImageGenOutcome(undefined, expectsImageGen), released);
  } else {
    releaseAccountSlot(accountPool, entryId, released);
  }
  restoreImplicitResumeRequest();
  const nextModelRetried = decision.markModelRetried ? true : modelRetried;

  const fallbackRetry = prepareProxyFallbackAccountRetry({
    accountPool,
    model,
    serviceTier,
    triedEntryIds,
    tag,
    decision,
    cookieJar,
    proxyPool,
    owner: { released, ...(slotOwnerLabel ? { label: slotOwnerLabel } : {}) },
  });

  if (fallbackRetry.action === "respond") {
    return {
      action: "respond",
      status: fallbackRetry.status,
      message: fallbackRetry.message,
      ...(fallbackRetry.useFormat429 ? { useFormat429: true } : {}),
      attemptFallback: true,
      modelRetried: nextModelRetried,
    };
  }

  return {
    action: "retry",
    entryId: fallbackRetry.entryId,
    api: fallbackRetry.api,
    prevSlotMs: fallbackRetry.prevSlotMs,
    ...(fallbackRetry.serviceTier ? { serviceTier: fallbackRetry.serviceTier } : {}),
    modelRetried: nextModelRetried,
  };
}
