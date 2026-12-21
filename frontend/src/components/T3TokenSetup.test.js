// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ConnectionForm } from './T3ConnectionsSection.jsx'
import { emptyConnectionForm } from '../lib/t3Code.js'

let root
let container

afterEach(async () => {
  if (root) await act(() => root.unmount())
  container?.remove()
  vi.unstubAllGlobals()
})

it.each([
  { width: 1280, rotating: false },
  { width: 375, rotating: true },
])('copies an environment-specific command at $width px (rotating: $rotating)', async ({ width, rotating }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('innerWidth', width)
  const user = userEvent.setup()
  const writeText = vi.spyOn(navigator.clipboard, 'writeText')
  const form = { ...emptyConnectionForm(), token: 'existing-secret-token' }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const onChange = vi.fn()
  await act(() => root.render(createElement(ConnectionForm, { form, saved: rotating ? {} : null, onChange })))

  const details = container.querySelector('details')
  expect(details.open).toBe(!rotating)
  if (rotating) await user.click(details.querySelector('summary'))
  expect(details.open).toBe(true)

  const field = details.querySelector('input')
  await act(() => user.type(field, "/data/T3's state"))
  const copy = Array.from(details.querySelectorAll('button')).find((button) => button.textContent === 'Copy token command')
  await act(() => user.click(copy))

  expect(writeText).toHaveBeenCalledWith(
    `t3 auth session issue --base-dir '/data/T3'"'"'s state' --scope orchestration:read --ttl 90d --label usage-dashboard --token-only`,
  )
  expect(details.textContent).toContain('Command copied.')
  expect(details.textContent).toContain('t3 auth session revoke --base-dir')
  expect(details.textContent).not.toContain(form.token)
  expect(onChange).not.toHaveBeenCalled()

  writeText.mockRejectedValueOnce(new Error('clipboard unavailable'))
  await act(() => user.click(copy))
  expect(details.textContent).toContain('Select the command text and copy it manually.')
  writeText.mockRestore()
})
