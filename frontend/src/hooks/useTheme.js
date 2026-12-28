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

/**
 * Manages light/dark theme.
 * - Reads initial value from localStorage (default: 'dark')
 * - Writes data-theme attribute on <html> on every change
 * - Persists selection to localStorage
 */
export function useTheme() {
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('theme') || 'dark'
    } catch {
      return 'dark' // storage is blocked
    }
  })

  useEffect(() => {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : ''
    try {
      localStorage.setItem('theme', theme)
    } catch {
      // Storage is full or blocked. The theme still changes, for this visit only.
    }
  }, [theme])

  function toggleTheme() {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'))
  }

  return { theme, toggleTheme }
}
