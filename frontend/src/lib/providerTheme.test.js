import { describe, expect, it } from 'vitest'
import { FALLBACK_ACCENT, PROVIDER_THEMES, THEME_SURFACES, contrastRatio, providerAccent } from './providerTheme.js'

// Every provider in the catalog, as registered by the backend.
const CATALOG = ['firecrawl', 'codex', 'deepseek', 'openai', 'anthropic', 'openrouter', 'opencode-go', 'minimax', 'claude_code', 'custom_http']

describe('provider theme registry', () => {
  it('covers every branded provider and falls back for the rest', () => {
    for (const provider of CATALOG.filter((id) => id !== 'custom_http')) expect(PROVIDER_THEMES[provider], provider).toBeDefined()
    expect(providerAccent('custom_http', 'dark')).toBe(FALLBACK_ACCENT.dark)
    expect(providerAccent('unknown', 'light')).toBe(FALLBACK_ACCENT.light)
    expect(providerAccent('__proto__', 'dark')).toBe(FALLBACK_ACCENT.dark)
  })

  it('uses the requested brand families', () => {
    // Codex adapts: near-black on light, near-white on dark.
    expect(contrastRatio(PROVIDER_THEMES.codex.light, '#000000')).toBeLessThan(1.5)
    expect(contrastRatio(PROVIDER_THEMES.codex.dark, '#ffffff')).toBeLessThan(1.3)
    const hue = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
      return { r, g, b }
    }
    const claude = hue(PROVIDER_THEMES.claude_code.dark)
    expect(claude.r).toBeGreaterThan(claude.g)
    expect(claude.g).toBeGreaterThan(claude.b)
    const deepseek = hue(PROVIDER_THEMES.deepseek.light)
    expect(deepseek.b).toBeGreaterThan(deepseek.r)
  })

  it.each(['light', 'dark'])('keeps 3:1 contrast with the card and the empty track in %s mode', (mode) => {
    for (const [provider, accents] of Object.entries({ ...PROVIDER_THEMES, fallback: FALLBACK_ACCENT })) {
      expect(contrastRatio(accents[mode], THEME_SURFACES[mode].card), `${provider} on card`).toBeGreaterThanOrEqual(3)
      expect(contrastRatio(accents[mode], THEME_SURFACES[mode].track), `${provider} on track`).toBeGreaterThanOrEqual(3)
    }
  })

  it('can be switched off, and defaults to dark for an unknown mode', () => {
    expect(providerAccent('claude_code', 'dark', { enabled: false })).toBe(FALLBACK_ACCENT.dark)
    expect(providerAccent('claude_code', 'sepia')).toBe(PROVIDER_THEMES.claude_code.dark)
  })
})
