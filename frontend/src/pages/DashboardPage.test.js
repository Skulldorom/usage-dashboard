// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api.js";
import DashboardPage from "./DashboardPage.jsx";

let container;
let root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(api, "homepage").mockResolvedValue({});
  vi.spyOn(api, "pollStatus").mockResolvedValue({ auto_poll_enabled: false });
  vi.spyOn(api, "providers").mockResolvedValue([]);
  vi.spyOn(api, "hermesBreakdown").mockResolvedValue(null);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const HOUR = 3_600_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

function healthy() {
  return { status: "healthy", last_success_at: ago(60_000), last_attempt_at: ago(60_000), fresh_until: ago(-HOUR) };
}

function provider(id, providerId, { health = healthy(), metrics = [{ label: "balance", value: 5 }], source = "direct", raw = {}, error = null, summary = null, ...rest } = {}) {
  return {
    config: { id, provider: providerId, label: "", source, is_visible: true, is_enabled: true },
    health,
    latest: { status: "healthy", metrics, raw, error, summary, checked_at: ago(60_000) },
    ...rest,
  };
}

const failing = (status, message, details) => ({
  status, last_success_at: ago(HOUR), last_attempt_at: ago(1000), last_failure_at: ago(1000),
  latest_error: message, latest_error_details: details ? { message, ...details } : null,
});

const render = () => act(async () => root.render(createElement(DashboardPage)));
const cards = () => [...container.querySelectorAll(".provider-card")];
const level = (card) => card.querySelector(".health-dot").className.split("health-dot-")[1];

it("gives every card one dot and only shows warnings that need the user", async () => {
  vi.spyOn(api, "usage").mockResolvedValue([
    provider(1, "deepseek", { health: failing("stale", "Provider request timed out", { category: "timeout" }) }),
    provider(2, "claude_code", {
      metrics: [],
      health: { status: "error", latest_error: "Collector credential revoked" },
      raw: { collector: { state: "disconnected", message: "Collector credential revoked" } },
    }),
    provider(3, "openrouter"),
    provider(4, "openai", { health: { status: "never_connected" }, metrics: [] }),
    provider(5, "anthropic", { health: failing("error", "HTTP 401", { category: "authentication" }), metrics: [], error: "HTTP 401" }),
    provider(6, "firecrawl", { health: failing("error", "Could not resolve host", { category: "network" }), metrics: [] }),
  ]);
  await render();

  expect(cards().map(level)).toEqual(["degraded", "unavailable", "live", "unavailable", "unavailable", "unavailable"]);
  for (const card of cards()) {
    expect(card.querySelectorAll(".health-indicator")).toHaveLength(1);
    expect(card.querySelector(".provider-title .health-indicator")).not.toBeNull();
    expect(card.querySelector(".provider-status, .health-line")).toBeNull();
  }
  expect(cards().map((card) => card.querySelector('[role="alert"]')?.textContent ?? null)).toEqual([
    null, "Collector credential revoked", null, null, "Authentication rejected - reconnect provider.", null,
  ]);
  expect(cards()[0].textContent).not.toContain("timed out");
  expect(cards()[1].textContent.split("Collector credential revoked")).toHaveLength(2);
  expect(cards()[3].textContent).toContain("Poll the provider");
  expect(cards()[5].textContent.split("Could not resolve host")).toHaveLength(2);
});

it("does not print a breakdown as a value", async () => {
  vi.spyOn(api, "usage").mockResolvedValue([provider(1, "opencode-go", { metrics: [{ label: "models_used", value: [{ model: "a" }] }, { label: "exhausted", value: false }] })]);
  await render();
  expect(level(cards()[0])).toBe("live");
  expect(cards()[0].textContent).toContain("exhausted");
  expect(cards()[0].textContent).not.toMatch(/models used|object/);
});

it("keeps a dashboard-wide warning when usage cannot be loaded", async () => {
  vi.spyOn(api, "usage").mockRejectedValue(new Error("Backend unavailable"));
  await act(async () => root.render(createElement(DashboardPage)));

  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("Backend unavailable");
  expect(alert.closest(".provider-card")).toBeNull();
});

it("keeps usage alerts independent of the dot and repeats no status message", async () => {
  const exhausted = provider(1, "openrouter");
  exhausted.alerts = [{ metric: "usage", value: 100, unit: "%", alert_state: "exhausted" }];
  exhausted.alert_state = "exhausted";
  const offline = provider(2, "codex", {
    source: "t3_code",
    health: { status: "stale", latest_error: "T3 Code could not connect" },
    metrics: [{ label: "session_remaining_percent", value: 10, unit: "%" }],
    raw: { t3_code: { state: "offline", message: "T3 Code could not connect.", windows: { session: { status: "stale", resets_at: ago(-HOUR) } } } },
    summary: "T3 CODE  could not connect! — Previous quota",
    historical_alerts: [{ metric: "session_remaining_percent", value: 10, unit: "%", alert_state: "critical" }],
  });
  vi.spyOn(api, "usage").mockResolvedValue([exhausted, offline]);
  await render();

  const [first, second] = cards();
  expect(level(first)).toBe("live");
  expect(first.querySelector('[role="alert"]').textContent).toContain("Threshold exhausted");
  expect(level(second)).toBe("degraded");
  expect(second.querySelector('[role="alert"]')).toBeNull();
  expect(second.textContent).not.toMatch(/could not connect/i);
  expect(second.textContent).toContain("Previous quota");
  expect(second.textContent).toContain("Via T3 Code");
  expect(second.textContent).toContain("Last known · Threshold critical");
  expect(second.classList.contains("provider-alert-critical")).toBe(false);
});

it("keeps only the last known value of a direct window that reset, dimmed", async () => {
  vi.spyOn(api, "usage").mockResolvedValue([provider(1, "codex", {
    summary: "Plus - 40% session left",
    metrics: [
      { label: "session_remaining_percent", value: 40, unit: "%" },
      { label: "session_reset_at", value: ago(1000) },
      { label: "weekly_remaining_percent", value: 70, unit: "%" },
      { label: "weekly_reset_at", value: ago(-HOUR) },
    ],
  })]);
  await render();
  expect(level(cards()[0])).toBe("degraded");
  expect(cards()[0].textContent).toContain("70% left");
  const [lastKnown, ...others] = cards()[0].querySelectorAll(".metric-row-last-known");
  expect(others).toHaveLength(0);
  expect(lastKnown.textContent).toContain("5-Hour Usage Limit40% left");
  expect(lastKnown.textContent).toContain("Last known · Awaiting refresh");
  // No pace, reset time or stored summary describes the window that followed.
  expect(lastKnown.textContent).not.toMatch(/Resets|pace/i);
  expect(container.textContent).not.toContain("40% session left");
});

describe("while the page stays open", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it("ages without the server, then recovers without polling a provider", async () => {
    const usage = vi.spyOn(api, "usage").mockResolvedValueOnce([
      provider(1, "openrouter", { health: { ...healthy(), fresh_until: ago(-90_000) } }),
    ]).mockRejectedValue(new Error("offline"));
    const poll = vi.spyOn(api, "pollAll");
    await render();
    expect(level(cards()[0])).toBe("live");
    await advance(120_000);
    expect(level(cards()[0])).toBe("degraded");
    expect(container.textContent).not.toContain("offline");

    usage.mockResolvedValue([provider(1, "openrouter")]);
    await advance(60_000);
    expect(level(cards()[0])).toBe("live");
    expect(poll).not.toHaveBeenCalled();
    expect(usage).toHaveBeenCalledTimes(4);
  });

  it("ends an alert and its highlight the moment the window resets, until a new reading", async () => {
    const codex = (used, resetsIn, state) => provider(1, "codex", {
      metrics: [{ label: "session_remaining_percent", value: 100 - used, unit: "%" }, { label: "session_reset_at", value: ago(-resetsIn) }],
      alerts: [{ metric: "session_remaining_percent", value: 100 - used, unit: "%", alert_state: state }],
      alert_state: state,
    });
    const usage = vi.spyOn(api, "usage").mockResolvedValue([codex(97, 20_000, "critical")]);
    await render();
    const highlighted = () => cards()[0].classList.contains("provider-alert-critical");
    expect(highlighted()).toBe(true);
    await advance(19_000);
    expect(highlighted()).toBe(true);
    await advance(1_100);
    expect(usage).toHaveBeenCalledTimes(1);
    expect(highlighted()).toBe(false);
    expect(cards()[0].querySelector('[role="alert"]')).toBeNull();
    expect(cards()[0].textContent).toContain("Last known · Threshold critical");
    // The last known 3% left stays visible, but neither alerts nor turns the card red.
    expect(cards()[0].textContent).toContain("3% leftLast known · Awaiting refresh");
    expect(level(cards()[0])).toBe("degraded");

    usage.mockResolvedValue([codex(95, HOUR, "critical")]);
    await advance(60_000);
    expect(highlighted()).toBe(true);
    expect(cards()[0].textContent).not.toContain("Last known");
  });

  it("never overlaps reads and lets a manual load win", async () => {
    const usage = vi.spyOn(api, "usage").mockResolvedValueOnce([provider(1, "openrouter")]);
    await render();
    let finish;
    usage.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await advance(180_000);
    expect(usage).toHaveBeenCalledTimes(2);

    vi.spyOn(api, "pollAll").mockResolvedValue([]);
    usage.mockResolvedValue([provider(1, "openrouter")]);
    await act(async () => container.querySelector(".page-heading button").click());
    await act(async () => finish([provider(1, "openrouter", { metrics: [] })]));
    expect(level(cards()[0])).toBe("live");
  });

  it("pauses while hidden, catches up when shown, and stops when closed", async () => {
    const usage = vi.spyOn(api, "usage").mockResolvedValue([provider(1, "openrouter")]);
    await render();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await advance(300_000);
    expect(usage).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(usage).toHaveBeenCalledTimes(2);
    await act(async () => root.render(null));
    await advance(300_000);
    expect(usage).toHaveBeenCalledTimes(2);
  });

  it("clears a failed load only once everything loads, but keeps a failed poll", async () => {
    const usage = vi.spyOn(api, "usage").mockRejectedValueOnce(new Error("Backend unavailable")).mockResolvedValue([provider(1, "openrouter")]);
    await render();
    expect(container.textContent).toContain("Backend unavailable");
    api.homepage.mockRejectedValueOnce(new Error("Homepage unavailable"));
    await advance(60_000);
    expect(level(cards()[0])).toBe("live");
    expect(container.textContent).toContain("Homepage unavailable");
    await advance(60_000);
    expect(container.textContent).not.toContain("unavailable");
    expect(usage).toHaveBeenCalledTimes(5);

    vi.spyOn(api, "pollAll").mockRejectedValue(new Error("Poll refused"));
    await act(async () => container.querySelector(".page-heading button").click());
    await advance(60_000);
    expect(container.textContent).toContain("Poll refused");
  });
});

it("shows the Claude spark for both Claude Code sources and keeps the source badge", async () => {
  const icon = { viewBox: "0 0 94 94", path: "M18.7657 62.4437Z", color: "#D97757" };
  api.providers.mockResolvedValue([{ id: "claude_code", name: "Claude Code", icon }]);
  vi.spyOn(api, "usage").mockResolvedValue([
    provider(1, "claude_code"),
    provider(2, "claude_code", { source: "t3_code" }),
  ]);
  await render();

  expect(cards()).toHaveLength(2);
  for (const card of cards()) {
    const svg = card.querySelector(".provider-logo svg");
    expect(svg.getAttribute("viewBox")).toBe(icon.viewBox);
    expect(svg.getAttribute("fill")).toBe(icon.color);
    expect(svg.querySelector("path").getAttribute("d")).toBe(icon.path);
    expect(card.querySelectorAll(".health-dot")).toHaveLength(1);
  }
  expect(cards().map((card) => card.textContent.includes("Via T3 Code"))).toEqual([false, true]);
});

it("renders every card when one quota window carries a malformed conflict or an unrepresentable time", async () => {
  const window = (used, extra = {}) => ({
    status: "recently_changed", resets_at: ago(-3 * HOUR), last_used_percent: used, last_changed_at: ago(5 * 60_000),
    fresh_until: ago(-25 * 60_000), conflict: null, ...extra,
  });
  const collector = {
    state: "connected", connection: "connected", uncertain: true, last_heartbeat_at: ago(60_000), last_payload_at: ago(5 * 60_000),
    windows: { five_hour: window(40, { conflict: {} }), weekly: window(20, { resets_at: ago(-2 * 24 * HOUR) }) },
  };
  const t3Window = (used, resetsAt) => ({
    status: "current", last_used_percent: used, resets_at: resetsAt, observed_at: ago(60_000), last_changed_at: ago(60_000),
    fresh_until: ago(-14 * 60_000), window_seconds: null,
  });
  vi.spyOn(api, "usage").mockResolvedValue([
    provider(1, "claude_code", {
      metrics: [
        { label: "five_hour_used_percent", value: 40, unit: "%" }, { label: "five_hour_reset_at", value: collector.windows.five_hour.resets_at },
        { label: "weekly_used_percent", value: 20, unit: "%" }, { label: "weekly_reset_at", value: collector.windows.weekly.resets_at },
      ],
      raw: { collector },
    }),
    provider(2, "codex", {
      source: "t3_code",
      metrics: [
        { label: "session_remaining_percent", value: 70, unit: "%" }, { label: "session_reset_at", value: "+275760-09-14T00:00:00Z" },
        { label: "weekly_remaining_percent", value: 55, unit: "%" }, { label: "weekly_reset_at", value: ago(-2 * 24 * HOUR) },
      ],
      raw: { t3_code: { state: "current", windows: { session: t3Window(30, 1e16), weekly: t3Window(45, ago(-2 * 24 * HOUR)) }, observed_at: ago(60_000) } },
    }),
    provider(3, "deepseek"),
  ]);
  await render();

  expect(cards()).toHaveLength(3);
  const [claude, codex] = cards();
  expect(claude.textContent).toContain("Uncertain: reports for this window disagree");
  expect(claude.textContent).toContain("80% left");
  expect(codex.textContent).toContain("70% left");
  expect(codex.textContent).toContain("55% left");
  expect(container.textContent).not.toMatch(/NaN|Invalid Date|undefined/);
});

it("shows a single reset credit pill in each applicable provider header", async () => {
  const credits = (available, extra = {}) => ({
    available, status: "current", observed_at: ago(60_000), fresh_until: ago(-14 * 60_000), expires_at: null, ...extra,
  });
  const window = { status: "current", last_used_percent: 30, resets_at: ago(-2 * HOUR), observed_at: ago(60_000), last_changed_at: ago(60_000), fresh_until: ago(-14 * 60_000), window_seconds: null };
  const imported = (id, providerId, value, extra) => provider(id, providerId, {
    source: "t3_code",
    metrics: [
      { label: providerId === "codex" ? "session_remaining_percent" : "five_hour_remaining_percent", value: 70, unit: "%" },
      ...(providerId === "codex" ? [] : [{ label: "five_hour_used_percent", value: 30, unit: "%" }]),
      { label: "reset_credits_available", value, unit: "credits" },
    ],
    raw: { t3_code: { state: "current", observed_at: ago(60_000), windows: { [providerId === "codex" ? "session" : "five_hour"]: window }, reset_credits: credits(value, extra) } },
  });
  vi.spyOn(api, "usage").mockResolvedValue([
    provider(1, "codex", { metrics: [{ label: "session_remaining_percent", value: 60, unit: "%" }, { label: "reset_credits_available", value: 2 }] }),
    provider(2, "codex", { metrics: [{ label: "session_remaining_percent", value: 60, unit: "%" }, { label: "reset_credits_available", value: 0 }] }),
    imported(3, "claude_code", 3),
    imported(4, "codex", 1, { status: "stale" }),
    provider(5, "codex", { metrics: [{ label: "session_remaining_percent", value: 60, unit: "%" }] }),
    provider(6, "custom_http", { metrics: [{ label: "reset_credits_available", value: 7 }] }),
  ]);
  await render();

  const indicator = (card) => card.querySelector(".reset-credits");
  const [positive, zero, claude, stale, missing, custom] = cards();
  expect([positive, zero, claude, stale].map((card) => indicator(card).textContent)).toEqual([
    "2 resets", "0 resets", "3 resets", "1 reset",
  ]);
  expect(indicator(positive).getAttribute("aria-label")).toBe("Reset credits available: 2");
  expect(indicator(positive).className).toContain("reset-credits-available");
  expect(indicator(zero).getAttribute("aria-label")).toBe("Reset credits available: 0");
  expect(indicator(zero).className).toContain("reset-credits-none");
  expect(indicator(claude).getAttribute("aria-label")).toBe("Reset credits available: 3");
  expect(indicator(stale).getAttribute("aria-label")).toBe("Reset credits available: 1 (last known)");
  expect(indicator(stale).className).toContain("reset-credits-stale");
  expect(indicator(missing)).toBeNull();
  // Information, not an action, but reachable by keyboard for its tooltip; not repeated as a metric row.
  for (const card of [positive, zero, claude, stale]) {
    expect(card.querySelectorAll(".provider-header .reset-credits")).toHaveLength(1);
    expect(indicator(card).querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(indicator(card).closest("button, a")).toBeNull();
    expect(indicator(card).getAttribute("role")).toBe("img");
    expect(indicator(card).getAttribute("tabindex")).toBe("0");
    expect([...card.querySelectorAll(".metric-label")].map((label) => label.textContent)).not.toContain("reset credits available");
  }
  // A custom endpoint's own metric of that name is still its reading.
  expect(indicator(custom)).toBeNull();
  expect(custom.textContent).toContain("reset credits available");
});

it.each(["current", "last known"])("renders the full range of %s reset count labels", async (state) => {
  const counts = [0, 1, 2, 10, 100, 1000];
  const current = state === "current";
  const health = { ...healthy(), fresh_until: ago(current ? -HOUR : HOUR) };
  vi.spyOn(api, "usage").mockResolvedValue(counts.map((count, id) => provider(id + 1, "codex", {
    health,
    metrics: [{ label: "reset_credits_available", value: count }],
  })));
  await render();

  expect(cards().map((card) => {
    const pill = card.querySelector(".provider-header .reset-credits");
    return [pill.textContent, pill.getAttribute("aria-label"), pill.classList.contains("reset-credits-stale")];
  })).toEqual(counts.map((count) => [
    `${count} ${count === 1 ? "reset" : "resets"}`,
    `Reset credits available: ${count}${current ? "" : " (last known)"}`,
    !current,
  ]));
});
