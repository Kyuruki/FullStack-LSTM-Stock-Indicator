import { useLocalStorage } from './useLocalStorage'

const DEFAULT = { pinned: [], recents: [] }

// Keeps the tickers that can still be read from a partly damaged watchlist
function clean(stored) {
  if (!Array.isArray(stored?.pinned) && !Array.isArray(stored?.recents)) throw new Error('Not a watchlist')
  const tickers = (list) =>
    Array.isArray(list) ? [...new Set(list.filter((t) => typeof t === 'string' && t.trim()))] : []
  const pinned = tickers(stored.pinned)
  return { pinned, recents: tickers(stored.recents).filter((t) => !pinned.includes(t)) }
}

export function useWatchlist() {
  const [state, setState] = useLocalStorage('watchlist', DEFAULT, clean)

  function addRecent(ticker) {
    setState((prev) => {
      if (prev.pinned.includes(ticker)) return prev
      const filtered = prev.recents.filter((t) => t !== ticker)
      const recents = [ticker, ...filtered].slice(0, 3)
      return { ...prev, recents }
    })
  }

  function pin(ticker) {
    setState((prev) => {
      if (prev.pinned.includes(ticker)) return prev
      return {
        pinned:  [ticker, ...prev.pinned],
        recents: prev.recents.filter((t) => t !== ticker),
      }
    })
  }

  function unpin(ticker) {
    setState((prev) => {
      if (!prev.pinned.includes(ticker)) return prev // another tab unpinned or removed it already
      const recents = [ticker, ...prev.recents].slice(0, 3)
      return {
        pinned:  prev.pinned.filter((t) => t !== ticker),
        recents,
      }
    })
  }

  function remove(ticker) {
    setState((prev) => ({
      pinned:  prev.pinned.filter((t) => t !== ticker),
      recents: prev.recents.filter((t) => t !== ticker),
    }))
  }

  const items = [
    ...state.pinned.map((ticker) => ({ ticker, pinned: true })),
    ...state.recents.map((ticker) => ({ ticker, pinned: false })),
  ]

  return { items, addRecent, pin, unpin, remove }
}
