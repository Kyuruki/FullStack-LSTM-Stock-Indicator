// frontend/src/hooks/useLSTMApi.js
import { useState, useRef, useCallback, useEffect } from 'react'
import { useNotification } from './useNotification'
import { demoFetch } from '../demo/demoApi'

const BASE_URL = 'http://localhost:8000'
const IS_DEMO = typeof __DEMO__ !== 'undefined' && __DEMO__
const apiFetch = (path, options) => (IS_DEMO ? demoFetch(path, options) : fetch(`${BASE_URL}${path}`, options))
const POLL_INTERVAL = 2000
const MAX_FAILED_POLLS = 3 // in a row, before giving up
const MAX_WAITING_POLLS = 2 // per ticker, as browsers allow only about 6 requests at once
// /predict downloads prices first. Each step of that may take 10 seconds, and a slow but
// working download adds up to about 70. The other two only look something up.
const PREDICT_LIMIT = 180000
const REPLY_LIMIT = 30000

/** The same as AbortSignal.timeout, which older browsers do not have. Aborting `controller` ends it sooner. */
function timeLimit(ms, controller = new AbortController()) {
  setTimeout(() => controller.abort(), ms)
  return controller.signal
}

const failureOf = (signal) => (signal.aborted
  ? 'The backend took too long to answer. Try again, or restart it.'
  : 'Cannot reach backend. Is it running on port 8000?')

// FastAPI's own errors are lists, and anything but text would take the page down
const textOf = (reason) => (typeof reason === 'string' ? reason : '')

async function fetchStatus(ticker, signal) {
  const res  = await apiFetch(`/status?ticker=${encodeURIComponent(ticker)}`, { signal })
  const json = await res.json()
  if (!['training', 'complete', 'error', 'idle'].includes(json.status)) throw new Error('Unexpected status reply')
  return { ...json, error_message: textOf(json.error_message) }
}

/**
 * Asks for the status until there is an answer: { state } or, when giving up, { message }.
 * `onAsk` gets the controller that can end each request.
 */
async function askStatus(ticker, isWanted, onAsk = () => {}) {
  let message
  for (let asked = 0; asked < MAX_FAILED_POLLS; asked++) {
    if (asked > 0) await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL))
    if (!isWanted()) break
    const controller = new AbortController()
    onAsk(controller)
    const signal = timeLimit(REPLY_LIMIT, controller)
    try {
      return { state: await fetchStatus(ticker, signal) }
    } catch {
      message = failureOf(signal)
      if (signal.aborted) break // it has been silent for long enough
    }
  }
  return { message }
}

/**
 * Hook for all LSTM backend communication.
 *
 * Exposes:
 *   data         — full /predict payload or null. With status "error", the results from
 *                  before a training that failed
 *   status       — "idle" | "loading" | "untrained" | "training" | "complete" | "error"
 *   progress     — int 0–100, with status "training" or if retraining
 *   apiError     — string or null. With status "loading", "untrained" or "complete", what went
 *                  wrong with a training that was still running when this ticker was loaded again,
 *                  or that ended while another ticker was shown
 *   currentTicker — string or null (last ticker passed to loadTicker)
 *   unreadable   — with status "untrained", true if there is a saved model that cannot be read
 *   retraining   — with status "complete", true while a new training of this ticker runs
 *   loadTicker   — async (ticker) => bool (false = network or server error, or invalid ticker)
 *                  Also follows a training that another tab, or this page before a reload, started
 *   trainTicker  — async (ticker) => true if the backend is known to have started the training
 *   isTraining   — (ticker) => true while this page follows a training of it, whatever it shows,
 *                  or while checkTraining still waits to hear whether there is one
 *   checkTraining — (tickers) => checks /status once per ticker to restore running trainings after reload
 */
export function useLSTMApi() {
  const [data,         setData]         = useState(null)
  const [status,       setStatus]       = useState('idle')
  const [progress,     setProgress]     = useState(0)
  const [apiError,     setApiError]     = useState(null)
  const [currentTicker, setCurrentTicker] = useState(null)
  const [unreadable,   setUnreadable]   = useState(false)
  const [retraining,   setRetraining]   = useState(false)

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
  // Ends the question about a training started elsewhere, once nobody waits for its answer
  const questionRef    = useRef(null)
  // One-shot status checks for recent tickers after a reload, until they are answered
  const checksRef      = useRef(new Map())
  const { requestPermission, notify } = useNotification()

  /** Ends the polling for this ticker. Replies still in flight are ignored. */
  function stopFollowing(ticker) {
    clearInterval(trainingsRef.current.get(ticker)?.timer)
    trainingsRef.current.delete(ticker)
  }

  /** Ends the check of this ticker after a reload, once something newer is known about it. */
  function dropCheck(ticker) {
    const check = checksRef.current.get(ticker)
    clearTimeout(check?.timer)
    check?.controller.abort()
    checksRef.current.delete(ticker)
  }

  useEffect(() => () => {
    latestRef.current = null
    questionRef.current?.abort()
    ;[...checksRef.current.keys()].forEach(dropCheck)
    ;[...trainingsRef.current.keys()].forEach(stopFollowing)
  }, [])

  // Beside a newer load, the reason alone could read as if the load had failed
  function showTrainingFailure(request, message, besideLoad = message) {
    const { ticker } = request
    // Training continues in the background if another ticker is selected or none is open yet
    if (latestRef.current?.ticker !== ticker) {
      missedRef.current.set(ticker, besideLoad)
      return
    }
    // The ticker was loaded again since: leave what that load shows, or is about to show
    if (latestRef.current !== request) {
      setRetraining(false)
      setApiError(besideLoad)
      // If that load fails, its own message takes the place of this one
      if (latestRef.current.loading) missedRef.current.set(ticker, besideLoad)
      return
    }
    setApiError(message)
    if (loadedRef.current?.ticker === ticker) setData(loadedRef.current.data)
    setStatus('error')
  }

  /** Polls a running training to its end. */
  function followTraining(request) {
    const { ticker } = request
    const isFollowed = () => trainingsRef.current.get(ticker) === request

    // Slow polls can settle after newer ones, so count failures by the order
    // the polls were sent: only those since the newest healthy poll matter.
    let lastPoll = 0
    let healthyPoll = 0
    let failedPolls = []
    let silentUntil = 0
    let waitingPolls = 0
    request.timer = setInterval(async () => {
      if (waitingPolls >= MAX_WAITING_POLLS) return
      waitingPolls++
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
          if (latestRef.current === request || latestRef.current?.retraining === request) setProgress(request.progress)
        } else if (json.status === 'complete') {
          stopFollowing(ticker)
          finishedRef.current.add(ticker)
          if (latestRef.current?.ticker === ticker) loadTicker(ticker)
          notify(ticker) // last, because some browsers throw here
        } else {
          stopFollowing(ticker)
          if (json.status === 'idle') showTrainingFailure(request, 'Training was interrupted. The backend may have restarted.')
          else if (!json.error_message) showTrainingFailure(request, 'Training failed')
          else showTrainingFailure(request, json.error_message, `Training failed: ${json.error_message}`)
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
        showTrainingFailure(request, 'Lost connection to backend during training')
      } finally {
        waitingPolls--
      }
    }, POLL_INTERVAL)
  }

  /** Follows the first training of a ticker without a model, if one was started elsewhere. */
  async function findTraining(load) {
    const { ticker } = load
    const isShown = () => latestRef.current === load
    const { state } = await askStatus(ticker, isShown, (controller) => { questionRef.current = controller })
    if (!isShown()) return
    if (state?.status === 'complete') {
      loadTicker(ticker, true) // it ended just now, or its model cannot be read
    } else if (state?.status === 'training') {
      const following = trainingsRef.current.get(ticker)
      const training = following ?? { ticker, progress: state.progress ?? 0 }
      latestRef.current = training
      trainingsRef.current.set(ticker, training)
      setApiError(null)
      setProgress(training.progress)
      setStatus('training')
      if (!following) followTraining(training)
    }
  }

  const loadTicker = useCallback(async (ticker, isRepeat = false) => {
    const stillUnreadable = isRepeat && latestRef.current?.unreadable
    const request = { ticker, loading: true }
    latestRef.current = request
    questionRef.current?.abort()
    loadedRef.current = null
    setApiError(missedRef.current.get(ticker) ?? null)
    setData(null)
    // Asking again about a model that cannot be read leaves that message, or it would be read out twice
    if (!stillUnreadable) setStatus('loading')
    setProgress(0)
    setRetraining(false)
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
      const res = await apiFetch(
        `/predict?ticker=${encodeURIComponent(ticker)}`,
        { signal },
      )
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        if (latestRef.current !== request) return false
        showFailure(textOf(err?.detail) || 'Could not load this ticker')
        return false
      }
      const json = await res.json()
      if (latestRef.current !== request) return true
      if (!['untrained', 'complete'].includes(json?.status)) {
        showFailure('Could not load this ticker')
        return false
      }
      finishedRef.current.delete(ticker)
      missedRef.current.delete(ticker)
      request.loading = false
      dropCheck(ticker) // this reply is newer, and also tells whether a training runs
      let training = trainingsRef.current.get(ticker)
      if (!training && typeof json.training_progress === 'number') {
        // Started by another tab, or by this page before a reload
        training = { ticker, progress: json.training_progress }
        trainingsRef.current.set(ticker, training)
        setApiError(null)
        followTraining(training)
      }
      if (json.status === 'untrained' && training) {
        // Its first training is still running, so go back to showing that
        latestRef.current = training
        setProgress(training.progress)
        setStatus('training')
      } else if (json.status === 'untrained') {
        request.unreadable = json.unreadable === true
        setUnreadable(request.unreadable)
        setStatus('untrained')
        if (!isRepeat) findTraining(request)
      } else {
        loadedRef.current = { ticker, data: json }
        setData(json)
        setStatus('complete')
        if (training) {
          request.retraining = training
          setProgress(training.progress)
          setRetraining(true)
        }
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
      dropCheck(ticker)
      stopFollowing(ticker) // an earlier request to train the same ticker
      latestRef.current = request
      questionRef.current?.abort()
      trainingsRef.current.set(ticker, request)
      missedRef.current.delete(ticker)
      // False once it has ended, was asked for again, or the page was left
      const isFollowed = () => trainingsRef.current.get(ticker) === request
      const notStarted = (message) => {
        if (!isFollowed()) return
        stopFollowing(ticker)
        showTrainingFailure(request, message, `The training request failed. ${message}`)
      }

      requestPermission()
      setApiError(null)
      setData(null)
      setStatus('training')
      setProgress(0)
      setRetraining(false)
      setCurrentTicker(ticker)

      const signal = timeLimit(REPLY_LIMIT)
      try {
        const res = await apiFetch(`/train?ticker=${encodeURIComponent(ticker)}`, {
          method: 'POST',
          signal,
        })
        if (!res.ok) {
          // Nothing was started, so /status would describe an older training
          const err = await res.json().catch(() => null)
          notStarted(textOf(err?.detail) || 'Could not start training')
          return false
        }
      } catch {
        // Only the answer may be lost and the training running, so ask for its status
        const { state, message = failureOf(signal) } = await askStatus(ticker, isFollowed)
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
            showTrainingFailure(request, `The training request got no answer. The latest training of ${ticker} failed: ${state.error_message || 'no reason given'}`)
            return false
          }
          const doubt = 'The training request got no answer, so these may still be the earlier results.'
          if (latestRef.current === request) {
            missedRef.current.set(ticker, doubt)
            loadTicker(ticker) // shows that message too
          } else {
            showTrainingFailure(request, doubt)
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
      followTraining(request)
      return true
    },
    [loadTicker, requestPermission],
  )

  /**
   * Checks /status once per ticker to resume following trainings after a reload.
   * The tickers count as training right away, but the requests wait for a timer, so that Strict
   * Mode, which mounts twice in a row during development, ends the first round before it is sent.
   */
  const checkTraining = useCallback((tickers) => {
    for (const ticker of new Set(tickers)) {
      if (trainingsRef.current.has(ticker) || checksRef.current.has(ticker)) continue
      const controller = new AbortController()
      const check = { controller }
      checksRef.current.set(ticker, check)
      check.timer = setTimeout(async () => {
        try {
          const state = await fetchStatus(ticker, timeLimit(REPLY_LIMIT, controller))
          if (checksRef.current.get(ticker) !== check) return
          checksRef.current.delete(ticker)
          if (state.status !== 'training' || trainingsRef.current.has(ticker)) return
          const training = { ticker, progress: state.progress ?? 0 }
          trainingsRef.current.set(ticker, training)
          followTraining(training)
        } catch {
          if (checksRef.current.get(ticker) === check) checksRef.current.delete(ticker)
        }
      }, 0)
    }
  }, [])

  return {
    data,
    status,
    progress,
    apiError,
    currentTicker,
    unreadable,
    retraining,
    loadTicker,
    trainTicker,
    isTraining: (ticker) => trainingsRef.current.has(ticker) || checksRef.current.has(ticker),
    checkTraining,
  }
}
