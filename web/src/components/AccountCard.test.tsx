/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, ProxyEntry } from "../../../shared/types";

vi.mock("../../../shared/i18n/context", () => ({
  useT: () => (key: string) => key,
  useI18n: () => ({ lang: "en" }),
}));

import { AccountCard, formatCapacityStatus } from "./AccountCard";

function account(mode: "off" | "session" = "off"): Account {
  return {
    id: "account-1",
    email: "user@example.com",
    status: "active",
    codexFingerprintMode: mode,
  };
}

describe("AccountCard Free plan subtitle", () => {
  afterEach(() => cleanup());

  it("shows a Free badge rather than repeating the account email", () => {
    render(
      <AccountCard
        account={{ ...account(), label: "user@example.com", planType: "free" }}
        index={0}
        onDelete={vi.fn(async () => null)}
      />,
    );

    expect(screen.getByText("freePlan")).toBeTruthy();
    expect(screen.getAllByText("user@example.com")).toHaveLength(1);
  });
});

describe("AccountCard Codex fingerprint control", () => {
  afterEach(() => cleanup());

  it("renders convergence off by default", () => {
    render(<AccountCard account={account()} index={0} onDelete={vi.fn(async () => null)} />);

    expect((screen.getByRole("checkbox", { name: "codexSessionConvergence" }) as HTMLInputElement).checked).toBe(false);
  });

  it("requires risk confirmation before enabling session convergence", async () => {
    const update = vi.fn(async () => null);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(
      <AccountCard
        account={account()}
        index={0}
        onDelete={vi.fn(async () => null)}
        onUpdateCodexFingerprintMode={update}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "codexSessionConvergence" }));

    await waitFor(() => expect(update).toHaveBeenCalledWith("account-1", "session"));
    expect(confirmSpy).toHaveBeenCalledWith("codexSessionConvergenceWarning");
  });

  it("keeps convergence visibly off when the risk confirmation is cancelled", () => {
    const update = vi.fn(async () => null);
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(
      <AccountCard
        account={account()}
        index={0}
        onDelete={vi.fn(async () => null)}
        onUpdateCodexFingerprintMode={update}
      />,
    );
    const control = screen.getByRole("checkbox", { name: "codexSessionConvergence" }) as HTMLInputElement;
    fireEvent.click(control);

    expect(control.checked).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("AccountCard proxy selector", () => {
  afterEach(() => cleanup());

  it("does not show disabled proxies", () => {
    const proxies: ProxyEntry[] = [
      { id: "active-proxy", name: "Active proxy", url: "http://active", status: "active", health: null, addedAt: "" },
      { id: "unreachable-proxy", name: "Unreachable proxy", url: "http://unreachable", status: "unreachable", health: null, addedAt: "" },
      { id: "disabled-proxy", name: "Disabled proxy", url: "http://disabled", status: "disabled", health: null, addedAt: "" },
    ];

    const { container } = render(
      <AccountCard
        account={account()}
        index={0}
        onDelete={vi.fn(async () => null)}
        proxies={proxies}
        onProxyChange={vi.fn()}
      />,
    );

    const optionLabels = Array.from(container.querySelectorAll("select option"), (option) => option.textContent);
    expect(optionLabels).toContain("Active proxy");
    expect(optionLabels).toContain("Unreachable proxy");
    expect(optionLabels).not.toContain("Disabled proxy");
  });
});

describe("AccountCard remaining quota", () => {
  afterEach(() => cleanup());

  it("shows 100% remaining for an active account with no usage data", () => {
    const { container } = render(
      <AccountCard account={account()} index={0} onDelete={vi.fn(async () => null)} />,
    );

    expect(screen.getByText("100% remaining")).toBeTruthy();
    expect(screen.getByTestId("quota-progress-primary").getAttribute("style")).toContain("width: 100%");
  });

  it("counts down from 100% remaining to 0% as quota is consumed", () => {
    const { container, rerender } = render(
      <AccountCard
        account={{ ...account(), quota: { rate_limit: { used_percent: 50, limit_reached: false } } }}
        index={0}
        onDelete={vi.fn(async () => null)}
      />,
    );

    expect(screen.getByText("50% remaining")).toBeTruthy();
    expect(screen.getByTestId("quota-progress-primary").getAttribute("style")).toContain("width: 50%");

    rerender(
      <AccountCard
        account={{ ...account(), quota: { rate_limit: { used_percent: 100, limit_reached: true } } }}
        index={0}
        onDelete={vi.fn(async () => null)}
      />,
    );
    expect(screen.getByTestId("quota-progress-primary").getAttribute("style")).toContain("width: 0%");
  });
});

describe("AccountCard Rate Limit Reset Credits", () => {
  afterEach(() => cleanup());

  it("renders reset credits widget when available count > 0", () => {
    const acct: Account = {
      ...account(),
      quota: {
        rate_limit: { used_percent: 100, limit_reached: true },
        reset_credits_available: 2,
      },
    };

    render(<AccountCard account={acct} index={0} onDelete={vi.fn(async () => null)} />);

    const widget = screen.getByTestId("reset-credits");
    expect(widget).toBeTruthy();
    expect(widget.textContent).toContain("2");
    expect(screen.getByRole("button", { name: "useResetCredit" })).toBeTruthy();
  });

  it("does not render reset credits widget when count is 0 or undefined", () => {
    const acct: Account = {
      ...account(),
      quota: {
        rate_limit: { used_percent: 50, limit_reached: false },
        reset_credits_available: 0,
      },
    };

    render(<AccountCard account={acct} index={0} onDelete={vi.fn(async () => null)} />);

    expect(screen.queryByTestId("reset-credits")).toBeNull();
  });

  it("triggers onConsumeResetCredit when clicking use button and confirmed", async () => {
    const onConsume = vi.fn(async () => null);
    vi.spyOn(window, "confirm").mockReturnValue(true);

    const acct: Account = {
      ...account(),
      quota: {
        rate_limit: { used_percent: 100, limit_reached: true },
        reset_credits_available: 1,
      },
    };

    render(
      <AccountCard
        account={acct}
        index={0}
        onDelete={vi.fn(async () => null)}
        onConsumeResetCredit={onConsume}
      />,
    );

    const btn = screen.getByRole("button", { name: "useResetCredit" });
    fireEvent.click(btn);

    await waitFor(() => expect(onConsume).toHaveBeenCalledWith("account-1"));
  });
});


describe("AccountCard credit fallback control", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function withCredits(overrides: Partial<Account> = {}): Account {
    return {
      ...account(),
      quota: {
        rate_limit: { used_percent: 100, limit_reached: true, reset_at: null, limit_window_seconds: 18000 },
        secondary_rate_limit: { used_percent: 100, limit_reached: true, reset_at: null, limit_window_seconds: 604800 },
        credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: 120 },
      },
      ...overrides,
    } as Account;
  }

  const toggle = () => screen.queryByRole("checkbox", { name: "creditFallback" }) as HTMLInputElement | null;

  it("is hidden for accounts without credits", () => {
    render(<AccountCard account={account()} index={0} onDelete={vi.fn(async () => null)} onUpdateCreditFallback={vi.fn(async () => null)} />);
    expect(toggle()).toBeNull();
  });

  it("stays visible once enabled so it can be switched off", () => {
    render(
      <AccountCard
        account={{ ...account(), creditFallback: true }}
        index={0}
        onDelete={vi.fn(async () => null)}
        onUpdateCreditFallback={vi.fn(async () => null)}
      />,
    );
    expect(toggle()?.checked).toBe(true);
  });

  it("asks for confirmation before enabling", async () => {
    const update = vi.fn(async () => null);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<AccountCard account={withCredits()} index={0} onDelete={vi.fn(async () => null)} onUpdateCreditFallback={update} />);

    fireEvent.click(toggle()!);

    await waitFor(() => expect(update).toHaveBeenCalledWith("account-1", true));
    expect(confirmSpy).toHaveBeenCalledWith("creditFallbackConfirm");
  });

  it("does nothing when the confirmation is cancelled", () => {
    const update = vi.fn(async () => null);
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<AccountCard account={withCredits()} index={0} onDelete={vi.fn(async () => null)} onUpdateCreditFallback={update} />);

    fireEvent.click(toggle()!);

    expect(toggle()!.checked).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("switches off without asking", async () => {
    const update = vi.fn(async () => null);
    const confirmSpy = vi.spyOn(window, "confirm");
    render(
      <AccountCard
        account={withCredits({ creditFallback: true })}
        index={0}
        onDelete={vi.fn(async () => null)}
        onUpdateCreditFallback={update}
      />,
    );

    fireEvent.click(toggle()!);

    await waitFor(() => expect(update).toHaveBeenCalledWith("account-1", false));
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("shows a 'using credits' badge instead of rate limited while billing credits", () => {
    render(
      <AccountCard
        account={withCredits({ creditFallback: true, creditFallbackActive: true })}
        index={0}
        onDelete={vi.fn(async () => null)}
      />,
    );
    expect(screen.getByText("usingCredits")).toBeTruthy();
    expect(screen.queryByText("rateLimited")).toBeNull();
  });

  it("explains when fallback is paused after an upstream rejection", () => {
    render(
      <AccountCard
        account={withCredits({ creditFallback: true, creditFallbackSuspendedUntil: Math.floor(Date.now() / 1000) + 600 })}
        index={0}
        onDelete={vi.fn(async () => null)}
        onUpdateCreditFallback={vi.fn(async () => null)}
      />,
    );
    expect(screen.getByTestId("credit-fallback-hint").textContent).toBe("creditFallbackSuspended");
    expect(screen.getByText("rateLimited")).toBeTruthy();
  });
});

describe("AccountCard capacity lock status", () => {
  afterEach(() => cleanup());

  const t = (key: string, vars?: Record<string, string | number>) =>
    vars ? `${key}:${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(",")}` : key;
  const base = {
    state: "ok" as const,
    consecutive_errors: 0,
    errors_10m: 0,
    errors_60m: 0,
    requests_10m: 12,
    lock_level: 0,
    cooldown_until: null,
    locked_since: null,
    last_error_code: null,
    last_error_at: null,
  };

  it("formats cooling, probing and recent-error states", () => {
    const now = Date.parse("2026-12-14T08:00:00Z");
    expect(formatCapacityStatus(undefined, t, now)).toBeNull();
    expect(formatCapacityStatus(base, t, now)).toBeNull();
    expect(formatCapacityStatus({ ...base, errors_60m: 2 }, t, now)).toBe("accountCapacityErrors:n=2");
    expect(formatCapacityStatus({ ...base, state: "probing", lock_level: 1 }, t, now)).toBe("accountCapacityProbing");
    expect(formatCapacityStatus({
      ...base,
      state: "cooling",
      consecutive_errors: 3,
      lock_level: 1,
      cooldown_until: "2026-12-14T08:04:10Z",
    }, t, now)).toBe("accountCapacityCooling:min=5,n=3");
  });

  it("shows the capacity line on the card only when there is something to report", () => {
    const { rerender } = render(
      <AccountCard account={account()} index={0} onDelete={vi.fn(async () => null)} liveActive={{ active: 1, max: 6, capacity: base }} />,
    );
    expect(screen.queryByText("accountCapacityCooling")).toBeNull();

    rerender(
      <AccountCard
        account={account()}
        index={0}
        onDelete={vi.fn(async () => null)}
        liveActive={{ active: 1, max: 6, capacity: { ...base, state: "probing", lock_level: 1 } }}
      />,
    );
    expect(screen.getByText("accountCapacityProbing")).toBeTruthy();
  });
});

describe("AccountCard capacity auto-disable notice", () => {
  afterEach(() => cleanup());

  it("explains an automatic capacity disable", () => {
    render(
      <AccountCard
        account={{ ...account(), status: "disabled", disabledReason: "capacity", disabledAt: "2026-12-16T01:36:30Z" }}
        index={0}
        onDelete={vi.fn(async () => null)}
      />,
    );
    expect(screen.getByText("accountCapacityAutoDisabled")).toBeTruthy();
  });

  it("stays quiet for a manual disable and for active accounts", () => {
    const { rerender } = render(
      <AccountCard account={{ ...account(), status: "disabled" }} index={0} onDelete={vi.fn(async () => null)} />,
    );
    expect(screen.queryByText("accountCapacityAutoDisabled")).toBeNull();

    rerender(
      <AccountCard
        account={{ ...account(), status: "active", disabledReason: "capacity", disabledAt: "2026-12-16T01:36:30Z" }}
        index={0}
        onDelete={vi.fn(async () => null)}
      />,
    );
    expect(screen.queryByText("accountCapacityAutoDisabled")).toBeNull();
  });
});
