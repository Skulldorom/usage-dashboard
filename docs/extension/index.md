# Browser Extension - Getting Started

The Usage Dashboard extension is a companion client for a self-hosted Usage
Dashboard instance that **you** operate. It shows provider usage and polling
status in a toolbar popup without opening the dashboard.

## What it does

- Reads current usage and polling status from your instance.
- Triggers scheduled and manual polls.
- Pairs with a signed-in dashboard page after you confirm it in the extension.

## Availability

| Browser        | Status                                   |
| -------------- | ---------------------------------------- |
| Chrome         | Live - Chrome Web Store                  |
| Brave          | Live - same Web Store listing (Chromium) |
| Firefox        | Roadmap - WebExtension port              |
| Microsoft Edge | Roadmap - Chromium                       |
| Opera          | Roadmap - Chromium                       |
| Safari         | Roadmap - Web Extension conversion       |

## Connect

1. [Install the extension](/extension/chrome) for your browser.
2. In the extension, open **Options → Pair from dashboard**, enter your dashboard
   URL (shown in **Settings → Integrations → Browser extension**) and choose
   **Enable pairing**.
3. Return to the dashboard, choose **Connect extension**, and confirm in the
   extension's pairing tab. You can also use **Manual setup** to create and paste
   a token yourself.

The extension makes requests only to the single server origin you configure. See
the [privacy policy](/extension-privacy) for exactly what data it stores and
sends.
