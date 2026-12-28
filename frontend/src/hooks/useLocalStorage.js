import { useEffect, useRef, useState } from 'react'

/**
 * State kept in localStorage and shared with other tabs of the site.
 * `clean` gets the parsed stored value. It returns the value to use, or throws if it is damaged.
 */
export function useLocalStorage(key, defaultValue, clean = (stored) => stored) {
  // What is stored now, or `fallback` if that is damaged
  function read(missing, fallback) {
    try {
      const raw = localStorage.getItem(key)
      return raw === null ? missing : clean(JSON.parse(raw))
    } catch {
      return fallback
    }
  }

  const [value, setValue] = useState(() => read(defaultValue, defaultValue))
  const shown = useRef(value) // the newest value, also before React has drawn it
  const unsaved = useRef(false) // storage was full or blocked, so only this tab has the newest value

  function show(next) {
    shown.current = next
    setValue(next)
  }

  // Starts from what is stored, because another tab may have saved since this one last read it
  function set(updater) {
    const prev = unsaved.current ? shown.current : read(shown.current, shown.current)
    const next = typeof updater === 'function' ? updater(prev) : updater
    try {
      localStorage.setItem(key, JSON.stringify(next))
      unsaved.current = false
    } catch {
      unsaved.current = true
    }
    show(next)
  }

  // Browsers send this event only for changes made by other tabs. No key means all was cleared.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === key || e.key === null) show(read(defaultValue, shown.current))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [key])

  return [value, set]
}
