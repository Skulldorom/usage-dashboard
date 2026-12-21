// @vitest-environment jsdom
import { act, createElement } from 'react'
import { readFileSync } from 'node:fs'
import { createRoot } from 'react-dom/client'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ProviderHealthDot from './ProviderHealthDot.jsx'

const health = {
  level: 'degraded',
  title: 'Refresh failed',
  summary: 'The last known usage is shown.',
  problem: 'HTTP 401.',
  guidance: 'Replace the credential.',
  critical: null,
  facts: [{ label: 'Source', value: 'Direct connection' }, { label: 'Last successful update', value: 'yesterday' }],
  windows: [{ title: 'Weekly usage limit', note: 'Out of date' }],
}

let container
let root
let user
const dot = () => container.querySelector('button.health-indicator')
const details = () => document.querySelector('[role="tooltip"]')

async function render(props = {}) {
  await act(async () => root.render(createElement('div', null,
    createElement(ProviderHealthDot, { health, name: 'DeepSeek', ...props }),
    createElement('button', { id: 'elsewhere' }, 'elsewhere'))))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  user = userEvent.setup()
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })

it('has an accessible name that does not depend on color', async () => {
  await render()
  expect(dot().getAttribute('aria-label')).toBe('DeepSeek status: Refresh failed')
  expect(dot().type).toBe('button')
  expect(details()).toBeNull()
})

it('opens on hover with every detail and closes on leaving', async () => {
  await render()
  await act(async () => user.hover(dot()))
  await settle()
  for (const part of ['Refresh failed', 'last known usage', 'HTTP 401', 'Direct connection', 'yesterday', 'Weekly usage limit: Out of date', 'Replace the credential']) {
    expect(details().textContent).toContain(part)
  }
  expect(dot().getAttribute('aria-describedby')).toBe(details().id)
  await act(async () => user.unhover(dot()))
  await settle()
  expect(details()).toBeNull()
})

it('opens on keyboard focus and closes with Escape or when focus moves on', async () => {
  await render()
  dot().matches = (selector) => selector === ':focus-visible' ? document.activeElement === dot() : Element.prototype.matches.call(dot(), selector)
  await act(async () => user.tab())
  await settle()
  expect(document.activeElement).toBe(dot())
  expect(details()).not.toBeNull()
  await act(async () => user.keyboard('{Escape}'))
  await settle()
  expect(details()).toBeNull()

  await act(async () => user.keyboard('{Enter}'))
  await settle()
  expect(details()).not.toBeNull()
  await act(async () => user.tab())
  await settle()
  expect(details()).toBeNull()
})

it('opens with a tap, stays open, and closes with a second tap or a tap elsewhere', async () => {
  await render()
  const tap = (target) => act(async () => user.pointer({ keys: '[TouchA]', target }))
  await tap(dot())
  await settle()
  expect(details()).not.toBeNull()
  await tap(dot())
  await settle()
  expect(details()).toBeNull()
  await tap(dot())
  await settle()
  expect(details()).not.toBeNull()
  await tap(details().querySelector('p'))
  await settle()
  expect(details()).not.toBeNull()
  await tap(container.querySelector('#elsewhere'))
  await settle()
  expect(details()).toBeNull()
})

it('leaves out a message the card already shows', async () => {
  await render({ shownMessage: 'http 401' })
  await act(async () => user.click(dot()))
  await settle()
  expect(details().textContent).not.toContain('HTTP 401')
  expect(details().textContent).toContain('Replace the credential')
})

it('pulses only when live, and never with reduced motion', () => {
  const styles = readFileSync('src/styles.css', 'utf8')
  const animated = [...styles.matchAll(/([^{}]+)\{[^{}]*health-pulse[^{}]*\}/g)].map(([, selector]) => selector.trim())
  expect(animated).toEqual(['.health-dot-live'])
  expect(styles).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.health-dot-live \{\s*animation: none;/)
})

it('does not pulse for a reading that is fine but not moving', async () => {
  await render({ health: { ...health, level: 'live', steady: true, title: 'Idle' } })
  expect(dot().querySelector('.health-dot').className).toBe('health-dot health-dot-live health-dot-steady')
  expect(dot().getAttribute('aria-label')).toBe('DeepSeek status: Idle')
  const css = readFileSync('src/styles.css', 'utf8')
  expect(css).toMatch(/\.health-dot-steady \{\s*animation: none;/)
  expect(css.indexOf('.health-dot-steady')).toBeGreaterThan(css.indexOf('.health-dot-live'))
})
