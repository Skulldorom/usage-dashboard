import React from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ProviderIcon from './ProviderIcon.jsx'

const render = (icon) => renderToString(React.createElement(ProviderIcon, { icon }))

describe('ProviderIcon', () => {
  it('uses a brand colour only when the icon has one', () => {
    expect(render({ viewBox: '0 0 94 94', path: 'M1 1Z', color: '#D97757' })).toContain('fill="#D97757"')
    expect(render({ viewBox: '0 0 600 600', path: 'M1 1Z', color: null })).toContain('fill="currentColor"')
  })
})
