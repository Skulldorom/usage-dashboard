// Accent colours per canonical provider, never per source: Claude Code looks the
// same whether its quota comes from the collector, a direct connection or T3
// Code. Accents colour quota bars and the provider badge only. Card
// backgrounds, alert borders, health dots and warning colours stay as they are.
//
// Every accent keeps at least 3:1 contrast (WCAG non-text) with the card and
// with the empty bar track in its mode; providerTheme.test.js checks this.

export const THEME_SURFACES = {
  dark: { card: '#100c1c', track: '#1d1929' },
  light: { card: '#ffffff', track: '#e6e7ec' },
}

// The dashboard's own accent, for providers without a brand colour.
export const FALLBACK_ACCENT = { light: '#0077b3', dark: '#06c8ff' }

export const PROVIDER_THEMES = {
  // Adaptive monochrome: near-black on light, near-white on dark.
  codex: { light: '#1f1f23', dark: '#ececf1' },
  // Terracotta, the Claude brand family.
  claude_code: { light: '#b4532a', dark: '#e3825a' },
  anthropic: { light: '#a14a2b', dark: '#d99a7e' },
  deepseek: { light: '#3355e0', dark: '#6f8cff' },
  openai: { light: '#0b7f62', dark: '#34c79e' },
  openrouter: { light: '#5450d6', dark: '#9d9bff' },
  firecrawl: { light: '#c2410c', dark: '#ff7d3f' },
  'opencode-go': { light: '#0f766e', dark: '#2dd4bf' },
  minimax: { light: '#c8205a', dark: '#ff6b95' },
}

/**
 * The accent for a provider in a colour mode. `enabled: false` (the user turned
 * provider colours off) and unknown providers give the dashboard's own accent.
 */
export function providerAccent(provider, mode = 'dark', { enabled = true } = {}) {
  const resolved = mode === 'light' ? 'light' : 'dark'
  const theme = enabled && Object.hasOwn(PROVIDER_THEMES, provider) ? PROVIDER_THEMES[provider] : null
  return (theme || FALLBACK_ACCENT)[resolved]
}

function luminance(hex) {
  const value = hex.replace('#', '')
  const channels = [0, 2, 4].map((start) => parseInt(value.slice(start, start + 2), 16) / 255)
  const [r, g, b] = channels.map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(first, second) {
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a)
  return (high + 0.05) / (low + 0.05)
}
