// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

function provider(id, providerId, status, message, { source, raw, error } = {}) {
  return {
    config: { id, provider: providerId, label: "", source, is_visible: true },
    health: { status, is_stale: status === "stale", latest_error: message },
    latest: { metrics: [], raw, error, summary: raw ? `${message} - Previous quota` : null },
  };
}

it("shows one health warning on each affected card and leaves healthy cards alone", async () => {
  vi.spyOn(api, "usage").mockResolvedValue([
    provider(1, "deepseek", "stale", "Provider request timed out"),
    provider(2, "codex", "stale", "T3 Code is not connected", {
      source: "t3_code", raw: { t3_code: { message: "T3 Code is not connected" } },
    }),
    provider(3, "claude_code", "error", "Collector credential revoked", {
      raw: { collector: { state: "disconnected", message: "Collector credential revoked" } },
    }),
    provider(4, "openrouter", "healthy"),
    provider(5, "openai", "never_connected"),
    provider(6, "anthropic", "error", null, { error: "Authentication failed" }),
  ]);
  await act(async () => root.render(createElement(DashboardPage)));

  const cards = [...container.querySelectorAll(".provider-card")];
  const messages = [
    "Provider request timed out",
    "T3 Code is not connected",
    "Collector credential revoked",
    null,
    "No successful connection yet",
    "Authentication failed",
  ];
  expect(cards).toHaveLength(messages.length);
  for (const [index, message] of messages.entries()) {
    const alerts = cards[index].querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(message ? 1 : 0);
    if (message) {
      expect(alerts[0].textContent).toContain(message);
      expect(cards[index].textContent.split(message)).toHaveLength(2);
    }
  }
  expect(cards[1].textContent).toContain("Previous quota");
  expect(container.querySelectorAll('[role="alert"]')).toHaveLength(5);
  expect(container.textContent).not.toContain("need attention");
});

it("keeps a dashboard-wide warning when usage cannot be loaded", async () => {
  vi.spyOn(api, "usage").mockRejectedValue(new Error("Backend unavailable"));
  await act(async () => root.render(createElement(DashboardPage)));

  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("Backend unavailable");
  expect(alert.closest(".provider-card")).toBeNull();
});

it("deduplicates formatted warning text and keeps quota and error details", async () => {
  const item = provider(1, "codex", "stale", "T3 Code could not connect", {
    source: "t3_code",
    raw: { t3_code: { message: "T3 Code could not connect." } },
  });
  item.latest.summary = "T3 CODE  could not connect! — Previous quota";
  item.historical_alerts = [{ metric: "session_remaining_percent", value: 10, unit: "%", alert_state: "critical" }];
  const other = provider(2, "codex", "stale", "T3 Code could not connect", {
    source: "t3_code",
    raw: { t3_code: { message: "T3 Code could not connect." } },
  });
  other.health.latest_error_details = { message: "T3 Code could not connect: timed out after 10 seconds." };
  vi.spyOn(api, "usage").mockResolvedValue([item, other]);
  await act(async () => root.render(createElement(DashboardPage)));

  const [first, second] = container.querySelectorAll(".provider-card");
  expect(first.textContent.match(/t3 code\s+could not connect/gi)).toHaveLength(1);
  expect(first.textContent).toContain("Previous quota");
  expect(first.textContent).toContain("Last known · Threshold critical");
  expect(first.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(first.classList.contains("provider-alert-critical")).toBe(false);
  expect(second.textContent).toContain("T3 Code could not connect: timed out after 10 seconds.");
  expect(second.textContent.match(/T3 Code could not connect/g)).toHaveLength(1);
});
