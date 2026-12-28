// frontend/src/hooks/useLSTMApi.js
import { useState, useRef, useCallback, useEffect } from 'react'
import { useNotification } from './useNotification'

const BASE_URL = 'http://localhost:8000'
const POLL_INTERVAL = 2000
const MAX_FAILED_POLLS = 3 // in a row, before giving up

/**
 * Hook for all LSTM backend communication.
 *
 * Exposes:
 *   data         — full /predict payload or null. With status "error", the results from
 *                  before a training that failed
 *   status       — "idle" | "loading" | "untrained" | "training" | "complete" | "error"
 *   progress     — int 0–100
 *   apiError     — string or null
 *   currentTicker — string or null (last ticker passed to loadTicker)
 *   loadTicker   — async (ticker) => bool (false = network or server error, or invalid ticker)
 *   trainTicker  — async (ticker) => void
 */
export function useLSTMApi() {
  const [data,         setData]         = useState(null)
  const [status,       setStatus]       = useState('idle')
  const [progress,     setProgress]     = useState(0)
  const [apiError,     setApiError]     = useState(null)
  const [currentTicker, setCurrentTicker] = useState(null)

  const pollRef        = useRef(null)
  // Newest load or train request, and newest training. Replies can arrive out
  // of order, so only these may change what is shown for the selected ticker.
  const latestRef      = useRef(null)
  const trainingRef    = useRef(null)
  // Results of the last load, to show again if a retrain of that ticker fails
  const loadedRef      = useRef(null)
  const { requestPermission, notify } = useNotification()

  function stopPolling() {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  useEffect(() => () => stopPolling(), [])

  const loadTicker = useCallback(async (ticker) => {
    const request = { ticker }
    latestRef.current = request
    loadedRef.current = null
    setApiError(null)
    setData(null)
    setStatus('loading')
    setProgress(0)
    setCurrentTicker(ticker)

    try {
      const res = await fetch(
        `${BASE_URL}/predict?ticker=${encodeURIComponent(ticker)}`,
      )
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        if (latestRef.current !== request) return false
        setApiError(err.detail || 'Could not load this ticker')
        setStatus('error')
        return false
      }
      const json = await res.json()
      if (latestRef.current !== request) return true
      if (json.status === 'untrained') {
        setStatus('untrained')
      } else {
        loadedRef.current = { ticker, data: json }
        setData(json)
        setStatus('complete')
      }
      return true
    } catch {
      if (latestRef.current !== request) return false
      setApiError('Cannot reach backend. Is it running on port 8000?')
      setStatus('error')
      return false
    }
  }, [])

  const trainTicker = useCallback(
    async (ticker) => {
      const request = { ticker }
      latestRef.current = request
      trainingRef.current = request
      // Training continues in the background if another ticker is selected
      const isSelected = () => latestRef.current.ticker === ticker
      const showFailure = (message) => {
        if (loadedRef.current?.ticker === ticker) setData(loadedRef.current.data)
        setApiError(message)
        setStatus('error')
      }

      requestPermission()
      setApiError(null)
      setData(null)
      setStatus('training')
      setProgress(0)
      setCurrentTicker(ticker)
      stopPolling()

      let res
      try {
        res = await fetch(`${BASE_URL}/train?ticker=${encodeURIComponent(ticker)}`, {
          method: 'POST',
        })
      } catch {
        if (latestRef.current !== request) return
        showFailure('Cannot reach backend. Is it running on port 8000?')
        return
      }
      if (!res.ok) {
        // Nothing was started, so /status would describe an older training
        const err = await res.json().catch(() => ({}))
        if (latestRef.current !== request) return
        showFailure(err.detail || 'Could not start training')
        return
      }
      if (trainingRef.current !== request) return

      // The backend marks the ticker as training before it answers /train, so
      // every status from here on belongs to this training.
      // Slow polls can settle after newer ones, so count failures by the order
      // the polls were sent: only those since the newest healthy poll matter.
      let lastPoll = 0
      let healthyPoll = 0
      let failedPolls = []
      pollRef.current = setInterval(async () => {
        const poll = ++lastPoll
        try {
          const res  = await fetch(
            `${BASE_URL}/status?ticker=${encodeURIComponent(ticker)}`,
          )
          const json = await res.json()
          if (trainingRef.current !== request) return

          if (json.status === 'training') {
            if (poll < healthyPoll) return
            healthyPoll = poll
            failedPolls = failedPolls.filter((failed) => failed > poll)
            setProgress(json.progress ?? 0)
          } else if (json.status === 'complete') {
            stopPolling()
            trainingRef.current = null // ignore polls still in flight
            if (isSelected()) loadTicker(ticker)
            notify(ticker) // last, because some browsers throw here
          } else if (json.status === 'error' || json.status === 'idle') {
            stopPolling()
            trainingRef.current = null
            if (!isSelected()) return
            showFailure(json.status === 'idle'
              ? 'Training was interrupted. The backend may have restarted.'
              : json.error_message || 'Training failed')
          } else {
            throw new Error('Unexpected status reply')
          }
        } catch {
          if (trainingRef.current !== request) return
          if (poll < healthyPoll) return
          failedPolls.push(poll)
          if (failedPolls.length < MAX_FAILED_POLLS) return // the next poll retries
          stopPolling()
          trainingRef.current = null
          if (!isSelected()) return
          showFailure('Lost connection to backend during training')
        }
      }, POLL_INTERVAL)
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
