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

/** `isTraining` tells which tickers must stay listed, as nothing else on the page leads back to them. */
export function useWatchlist(isTraining = () => false) {
  const [state, setState] = useLocalStorage('watchlist', DEFAULT, clean)

  // The three newest, and older ones that are still training
  const newest = (recents) => recents.filter((ticker, i) => i < 3 || isTraining(ticker))

  function addRecent(ticker) {
    setState((prev) => {
      if (prev.pinned.includes(ticker)) return prev
      const filtered = prev.recents.filter((t) => t !== ticker)
      const recents = newest([ticker, ...filtered])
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
      const recents = newest([ticker, ...prev.recents])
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
