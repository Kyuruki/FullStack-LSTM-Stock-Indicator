// frontend/src/hooks/useLSTMApi.js
import { useState, useRef, useCallback, useEffect } from 'react'
import { useNotification } from './useNotification'

const BASE_URL = 'http://localhost:8000'
const POLL_INTERVAL = 2000
const MAX_FAILED_POLLS = 3 // in a row, before giving up
// /predict downloads prices first. Each step of that may take 10 seconds, and a slow but
// working download adds up to about 70. The other two only look something up.
const PREDICT_LIMIT = 180000
const REPLY_LIMIT = 30000

/** The same as AbortSignal.timeout, which older browsers do not have. */
function timeLimit(ms) {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), ms)
  return controller.signal
}

const failureOf = (signal) => (signal.aborted
  ? 'The backend took too long to answer. Try again, or restart it.'
  : 'Cannot reach backend. Is it running on port 8000?')

async function fetchStatus(ticker, signal) {
  const res  = await fetch(`${BASE_URL}/status?ticker=${encodeURIComponent(ticker)}`, { signal })
  const json = await res.json()
  if (!['training', 'complete', 'error', 'idle'].includes(json.status)) throw new Error('Unexpected status reply')
  return json
}

/**
 * Hook for all LSTM backend communication.
 *
 * Exposes:
 *   data         — full /predict payload or null. With status "error", the results from
 *                  before a training that failed
 *   status       — "idle" | "loading" | "untrained" | "training" | "complete" | "error"
 *   progress     — int 0–100
 *   apiError     — string or null. With status "loading", "untrained" or "complete", what went
 *                  wrong with a training that was still running when this ticker was loaded again,
 *                  or that ended while another ticker was shown
 *   currentTicker — string or null (last ticker passed to loadTicker)
 *   loadTicker   — async (ticker) => bool (false = network or server error, or invalid ticker)
 *   trainTicker  — async (ticker) => true if the backend is known to have started the training
 */
export function useLSTMApi() {
  const [data,         setData]         = useState(null)
  const [status,       setStatus]       = useState('idle')
  const [progress,     setProgress]     = useState(0)
  const [apiError,     setApiError]     = useState(null)
  const [currentTicker, setCurrentTicker] = useState(null)

  // Newest load or train request, and the newest training of each ticker until it ends.
  // Replies can arrive out of order, so only these may change what is shown for the
  // selected ticker.
  const latestRef      = useRef(null)
  const trainingsRef   = useRef(new Map())
  // Results of the last load, to show again if a retrain of that ticker fails
  const loadedRef      = useRef(null)
  // Tickers whose training finished but whose new results have not been loaded yet
  const finishedRef    = useRef(new Set())
  // What went wrong with a training while another ticker was shown, to say when its own is loaded
  const missedRef      = useRef(new Map())
  const { requestPermission, notify } = useNotification()

  /** Ends the polling for this ticker. Replies still in flight are ignored. */
  function stopFollowing(ticker) {
    clearInterval(trainingsRef.current.get(ticker)?.timer)
    trainingsRef.current.delete(ticker)
  }

  useEffect(() => () => [...trainingsRef.current.keys()].forEach(stopFollowing), [])

  const loadTicker = useCallback(async (ticker) => {
    const request = { ticker, loading: true }
    latestRef.current = request
    loadedRef.current = null
    setApiError(missedRef.current.get(ticker) ?? null)
    setData(null)
    setStatus('loading')
    setProgress(0)
    setCurrentTicker(ticker)
    const showFailure = (message) => {
      request.loading = false
      setApiError(finishedRef.current.has(ticker)
        ? `Training of ${ticker} finished, but its results did not load. Load ${ticker} to try again. ${message}`
        : message)
      setStatus('error')
    }

    const signal = timeLimit(PREDICT_LIMIT)
    try {
      const res = await fetch(
        `${BASE_URL}/predict?ticker=${encodeURIComponent(ticker)}`,
        { signal },
      )
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        if (latestRef.current !== request) return false
        showFailure(err?.detail || 'Could not load this ticker')
        return false
      }
      const json = await res.json()
      if (latestRef.current !== request) return true
      finishedRef.current.delete(ticker)
      missedRef.current.delete(ticker)
      request.loading = false
      const training = trainingsRef.current.get(ticker)
      if (json.status === 'untrained' && training) {
        // Its first training is still running, so go back to showing that
        latestRef.current = training
        setProgress(training.progress)
        setStatus('training')
      } else if (json.status === 'untrained') {
        setStatus('untrained')
      } else {
        loadedRef.current = { ticker, data: json }
        setData(json)
        setStatus('complete')
      }
      return true
    } catch {
      if (latestRef.current !== request) return false
      showFailure(failureOf(signal))
      return false
    }
  }, [])

  const trainTicker = useCallback(
    async (ticker) => {
      const request = { ticker, progress: 0 }
      stopFollowing(ticker) // an earlier request to train the same ticker
      latestRef.current = request
      trainingsRef.current.set(ticker, request)
      missedRef.current.delete(ticker)
      // Training continues in the background if another ticker is selected
      const isSelected = () => latestRef.current.ticker === ticker
      // False once it has ended, was asked for again, or the page was left
      const isFollowed = () => trainingsRef.current.get(ticker) === request
      // Beside a newer load, the reason alone could read as if the load had failed
      const showFailure = (message, besideLoad = message) => {
        if (!isSelected()) {
          missedRef.current.set(ticker, besideLoad)
          return
        }
        // The ticker was loaded again since: leave what that load shows, or is about to show
        if (latestRef.current !== request) {
          setApiError(besideLoad)
          // If that load fails, its own message takes the place of this one
          if (latestRef.current.loading) missedRef.current.set(ticker, besideLoad)
          return
        }
        setApiError(message)
        if (loadedRef.current?.ticker === ticker) setData(loadedRef.current.data)
        setStatus('error')
      }
      const notStarted = (message) => {
        if (!isFollowed()) return
        stopFollowing(ticker)
        showFailure(message, `The training request failed. ${message}`)
      }

      requestPermission()
      setApiError(null)
      setData(null)
      setStatus('training')
      setProgress(0)
      setCurrentTicker(ticker)

      const signal = timeLimit(REPLY_LIMIT)
      try {
        const res = await fetch(`${BASE_URL}/train?ticker=${encodeURIComponent(ticker)}`, {
          method: 'POST',
          signal,
        })
        if (!res.ok) {
          // Nothing was started, so /status would describe an older training
          const err = await res.json().catch(() => null)
          notStarted(err?.detail || 'Could not start training')
          return false
        }
      } catch {
        // Only the answer may be lost and the training running, so ask for its status
        let state = null
        let message = failureOf(signal)
        for (let asked = 0; !state && asked < MAX_FAILED_POLLS; asked++) {
          if (asked > 0) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL))
          if (!isFollowed()) return false
          const statusSignal = timeLimit(REPLY_LIMIT)
          try {
            state = await fetchStatus(ticker, statusSignal)
          } catch {
            message = failureOf(statusSignal)
            if (statusSignal.aborted) break // it has been silent for long enough
          }
        }
        if (!isFollowed()) return false
        if (!state) {
          notStarted(message)
          return false
        }
        if (state.status === 'idle') {
          notStarted('The training did not start. Try again.')
          return false
        }
        if (state.status !== 'training') {
          // This can be how an older training ended, so do not call it the new one
          stopFollowing(ticker)
          if (state.status === 'error') {
            showFailure(`The training request got no answer. The latest training of ${ticker} failed: ${state.error_message || 'no reason given'}`)
            return false
          }
          const doubt = 'The training request got no answer, so these may still be the earlier results.'
          if (latestRef.current === request) {
            missedRef.current.set(ticker, doubt)
            loadTicker(ticker) // shows that message too
          } else {
            showFailure(doubt)
          }
          return false
        }
        request.progress = state.progress ?? 0
        if (latestRef.current === request) setProgress(request.progress)
      }
      finishedRef.current.delete(ticker)
      if (!isFollowed()) return true

      // The backend marks the ticker as training before it answers /train, so
      // every status from here on belongs to this training.
      // Slow polls can settle after newer ones, so count failures by the order
      // the polls were sent: only those since the newest healthy poll matter.
      let lastPoll = 0
      let healthyPoll = 0
      let failedPolls = []
      let silentUntil = 0
      request.timer = setInterval(async () => {
        const poll = ++lastPoll
        const statusSignal = timeLimit(REPLY_LIMIT)
        try {
          const json = await fetchStatus(ticker, statusSignal)
          if (!isFollowed()) return

          if (json.status === 'training') {
            if (poll < healthyPoll) return
            healthyPoll = poll
            failedPolls = failedPolls.filter((failed) => failed > poll)
            request.progress = json.progress ?? 0
            if (latestRef.current === request) setProgress(request.progress)
          } else if (json.status === 'complete') {
            stopFollowing(ticker)
            finishedRef.current.add(ticker)
            if (isSelected()) loadTicker(ticker)
            notify(ticker) // last, because some browsers throw here
          } else {
            stopFollowing(ticker)
            if (json.status === 'idle') showFailure('Training was interrupted. The backend may have restarted.')
            else if (!json.error_message) showFailure('Training failed')
            else showFailure(json.error_message, `Training failed: ${json.error_message}`)
          }
        } catch {
          if (!isFollowed()) return
          if (poll < healthyPoll) return
          if (statusSignal.aborted) {
            // The polls sent during the same silence run out of time too. Count them once.
            if (poll <= silentUntil) return
            silentUntil = lastPoll
          }
          failedPolls.push(poll)
          if (failedPolls.length < MAX_FAILED_POLLS) return // the next poll retries
          stopFollowing(ticker)
          showFailure('Lost connection to backend during training')
        }
      }, POLL_INTERVAL)
      return true
    },
    [loadTicker, requestPermission, notify],
  )

  return {
    data,
    status,
    progress,
    apiError,
    currentTicker,
    loadTicker,
    trainTicker,
  }
}
