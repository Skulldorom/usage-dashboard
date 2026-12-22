# Usage Dashboard branding

The root `logo.svg` is the approved purple gauge artwork. The SVG embeds the
original raster image. The public SVGs embed a smaller rendition of the same
artwork. Both keep the segmented arc, needle and original icon background.
Public builds ship 16px and 32px favicons, a 180px Apple touch icon and a
standard SVG mark. GitHub Pages also ships a 1200×630 PNG for social sharing.

| Role | Dark | Light |
| --- | --- | --- |
| Primary accent, links and focus | `#c79aff` | `#6927a9` |
| Hover | `#dfbaff` | `#501980` |
| Text on primary | `#190b29` | `#ffffff` |

The frontend combines CSS custom properties with the theme palette in
`frontend/src/App.jsx`. VitePress maps the same colours to its theme variables.
The static landing and extension pages share `site/brand.css`. The primary
pairs provide at least **7.8:1** contrast on the standard light and dark
surfaces and **8.4:1** for primary button text. Charts, provider and fallback
quota accents, thresholds, pacing and health states retain their data colours.

Run the generator from the repository root when the canonical artwork changes.
Review and commit the regenerated SVGs, icons and social card with the source artwork.

```sh
uv run --no-project --with pillow==12.3.0 python scripts/branding.py
```

The dashboard and auth screens, public landing and extension pages, VitePress
navigation and README use the new brand. The README and getting-started guide
show the production frontend with sample provider data. Historical screenshots
in the sidebar and provider-health review folders document earlier designs.
The app has no branded email templates. Extension icons and in-extension
styling are tracked separately in [extension issue #76](https://github.com/Skulldorom/usage-dashboard-extension/issues/76).

## Visual comparisons

Production Chromium captures compare main with the rebrand at desktop and
mobile widths using the same sample API responses. Browser extension store
imagery is covered by the follow-up issue.

- [Dashboard in light and dark modes and on mobile](https://github.com/Skulldorom/usage-dashboard/blob/bf9e56451f6ec06215180aeafd36da4c2f67cecc/docs/images/rebrand/dashboard.webp)
- [Admin login on desktop and mobile](https://github.com/Skulldorom/usage-dashboard/blob/bf9e56451f6ec06215180aeafd36da4c2f67cecc/docs/images/rebrand/authentication.webp)
- [Landing, extension and documentation pages](https://github.com/Skulldorom/usage-dashboard/blob/bf9e56451f6ec06215180aeafd36da4c2f67cecc/docs/images/rebrand/websites.webp)
- [Small gauge marks on light and dark surfaces](https://github.com/Skulldorom/usage-dashboard/blob/bf9e56451f6ec06215180aeafd36da4c2f67cecc/docs/images/rebrand/icons.png)
