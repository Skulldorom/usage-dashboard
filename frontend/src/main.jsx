import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import { readPreferences, resolveMode } from './lib/displayPreferences.js'

// Before the first paint, so a light page never flashes dark.
const mode = resolveMode(readPreferences().appearance, window.matchMedia?.('(prefers-color-scheme: light)').matches)
document.documentElement.dataset.theme = mode
document.documentElement.style.colorScheme = mode

createRoot(document.getElementById('root')).render(<React.StrictMode><App /></React.StrictMode>)
