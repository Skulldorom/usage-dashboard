# Integrations

Usage Dashboard connects to other tools in both directions.

Into the dashboard:

- **[T3 Code](/integrations/t3-code)** - uses quota that your T3 Code server
  already collects as the source for Codex, OpenCode Go, and Claude Code providers.

Out of the dashboard:

- **[Homepage Dashboard](/integrations/homepage)** - a flat JSON endpoint for the
  popular Homepage dashboard's `customapi` widget, with dynamic per-provider rows.
- **[Browser Extension](/integrations/browser-extension)** - a Manifest V3
  companion for Chrome and Brave that surfaces usage in a toolbar popup, with
  one-click setup from the dashboard.

The last two are read-mostly and authenticate with scoped API tokens (or, for the
Homepage widget, an allowlisted host).
