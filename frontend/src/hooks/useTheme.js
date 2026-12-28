import { useState, useEffect } from 'react'

/**
 * Read-only hook that returns the current theme and re-renders when it changes.
 * Uses MutationObserver on <html data-theme> — no prop drilling required.
 */
export function useThemeValue() {
  const [theme, setTheme] = useState(
    () => document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
  )
  useEffect(() => {
    const obs = new MutationObserver(() => {
      setTheme(document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')
    })
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => obs.disconnect()
  }, [])
  return theme
}

// The stored theme, or `fallback` if storage is blocked
function readTheme(fallback) {
  try {
    return localStorage.getItem('theme') === 'light' ? 'light' : 'dark'
  } catch {
    return fallback
  }
}

/**
 * Manages light/dark theme.
 * - Reads initial value from localStorage (default: 'dark')
 * - Writes data-theme attribute on <html> on every change
 * - Persists selection to localStorage, and follows other tabs of the site
 */
export function useTheme() {
  const [theme, setTheme] = useState(() => readTheme('dark'))

  useEffect(() => {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : ''
  }, [theme])

  // Browsers send this event only for changes made by other tabs. No key means all was cleared.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === 'theme' || e.key === null) setTheme(readTheme)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // Only a press saves the theme. Saving what another tab chose could set the tabs answering each other.
  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark'
    try {
      localStorage.setItem('theme', next)
    } catch {
      // Storage is full or blocked. The theme still changes, for this visit only.
    }
    setTheme(next)
  }

  return { theme, toggleTheme }
}
