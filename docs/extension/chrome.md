# Chrome & Brave

The extension is published to the Chrome Web Store, and Brave (a Chromium-based
browser) installs from the same listing.

## Install

1. Open the [Chrome Web Store listing](https://chromewebstore.google.com/detail/lajooelgpfeholbdkmammfladpefohgk).
2. Click **Add to Chrome** (or **Add to Brave**).
3. Pin the extension to the toolbar.

## Configure

Sign in to your dashboard and open **Settings → Integrations → Browser
extension**, then use either path:

- **Secure pairing**: in the extension, open **Options → Pair from dashboard**,
  enter the dashboard URL shown in Settings and choose **Enable pairing**. Return
  to the dashboard within two minutes, choose **Connect extension**, then confirm
  in the extension's pairing tab. Extension 1.4.2 and earlier have no pairing
  option. With them, save the dashboard URL in the extension **Options** and
  allow access first; **Connect extension** then uses legacy pairing.
- **Manual setup**: choose **Manual setup** to create a token, then paste it with
  the dashboard URL in the extension **Options** page.

Both paths create an [API token](/configuration/api-tokens) with the scopes
`usage:read` and `poll:write`. Tokens created earlier with `configs:read` keep
working. See [Browser Extension](/integrations/browser-extension#connecting-the-extension)
for what happens when pairing fails or cannot be confirmed.

## Unpacked / dev builds

For local development, load an unpacked build and point the frontend at it with
`EXTENSION_TARGET_CHROME_ID`. See
[Browser Extension](/integrations/browser-extension).
