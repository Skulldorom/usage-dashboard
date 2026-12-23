// @vitest-environment jsdom
import { act, createElement } from 'react'
import userEvent from '@testing-library/user-event'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App.jsx'

let root, container, user, status, logout

const json = (body, code = 200) => new Response(code === 204 ? null : JSON.stringify(body), {
  status: code, headers: { 'Content-Type': 'application/json' },
})
const button = (name) => [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') || el.textContent) === name)
const text = () => document.body.textContent

beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  user = userEvent.setup()
  localStorage.clear()
  status = { is_configured: true, setup_required: false, authenticated: true, app_version: 'unknown' }
  logout = () => json(null, 204)
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = new URL(url, window.location.origin).pathname
    if (path.endsWith('/auth/status')) {
      if (!status) throw new TypeError('Failed to fetch')
      return json(status)
    }
    if (path.endsWith('/auth/logout')) return logout()
    if (path.endsWith('/auth/session/renew')) return json(null, 204)
    if (path.endsWith('/auth/login')) {
      status = { ...status, authenticated: true }
      return json({ token_type: 'cookie' })
    }
    return json([])
  }))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const render = () => act(async () => root.render(createElement(App)))
const click = (name) => act(async () => user.click(button(name)))

it('offers no login while the backend is unreachable, and opens once it answers', async () => {
  const answer = status
  status = null
  await render()
  expect(text()).toContain('The backend is not reachable')
  expect(button('Log in')).toBeUndefined()
  status = answer
  await click('Try again')
  expect(container.querySelector('.sidebar')).not.toBeNull()
})

it('says so when a logout was not confirmed, and logs out on the next try', async () => {
  await render()
  logout = () => { throw new TypeError('Failed to fetch') }
  await click('Log out')
  expect(container.querySelector('[role="alert"]').textContent).toContain('Could not log out')
  expect(container.querySelector('.sidebar')).not.toBeNull()
  logout = () => json(null, 204)
  await click('Log out')
  expect(container.querySelector('.sidebar')).toBeNull()
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('logs in from the landing page and forgets the typed password', async () => {
  status = { ...status, authenticated: false }
  await render()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await click('Log in')
  await act(async () => user.type(document.querySelector('input[type="password"]'), 'correct horse battery'))
  await act(async () => user.keyboard('{Enter}'))
  expect(container.querySelector('.sidebar')).not.toBeNull()
  expect(document.querySelector('input[type="password"]')?.value || '').toBe('')
})
