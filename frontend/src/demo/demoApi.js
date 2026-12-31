// Seeded, offline API stand-in used only when built with VITE_DEMO=1.
// Returns Response objects matching backend/main.py and backend/pipeline.py.

export const DEMO_BANNER = 'Demo with made-up sample data. Not real prices, not investment advice.'
export const DEMO_TRAIN_DISABLED = 'Training is disabled in demo mode because there is no backend.'
export const DEMO_METRICS_NOTE = 'Made-up sample numbers — not real model results.'

export const DEMO_SAMPLES = [
  { ticker: 'DEMO1', description: 'Steady' },
  { ticker: 'DEMO2', description: 'Volatile' },
  { ticker: 'DEMO3', description: 'Falling' },
]

const MAX_TICKER_LENGTH = 32
const TICKER_RE = /^\^?[A-Za-z0-9][A-Za-z0-9&_=-]*(?:\.[A-Za-z0-9&_=-]+)*$/
const WINDOWS_DEVICES = [
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]

const DEFAULT_STATE = {
  status: 'idle',
  progress: 0,
  train_rmse: null,
  test_rmse: null,
  error_message: null,
}

const SAMPLE_CONFIG = {
  DEMO1: { seed: 101, start: 100, drift: 0.18, swing: 0.9, noise: 0.35, modelErr: 0.55 },
  DEMO2: { seed: 202, start: 150, drift: 0.04, swing: 4.8, noise: 1.9, modelErr: 2.8 },
  DEMO3: { seed: 303, start: 120, drift: -0.28, swing: 1.6, noise: 0.7, modelErr: 1.1 },
}

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function rmse(actual, predicted) {
  const sum = actual.reduce((acc, value, i) => acc + (value - predicted[i]) ** 2, 0)
  return Math.sqrt(sum / actual.length)
}

function weekdaysFrom(startIso, count) {
  const dates = []
  const cursor = new Date(`${startIso}T00:00:00Z`)
  while (dates.length < count) {
    const day = cursor.getUTCDay()
    if (day !== 0 && day !== 6) dates.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return dates
}

let cache

function buildSample(ticker) {
  if (!cache) cache = new Map()
  if (cache.has(ticker)) return cache.get(ticker)
  const cfg = SAMPLE_CONFIG[ticker]
  const rand = mulberry32(cfg.seed)
  const centered = () => (rand() - 0.5) * 2

  const trainCount = 60
  const testCount = 40
  const totalKnown = trainCount + testCount + 1 // extra row is last_known_date
  const allDates = weekdaysFrom('2025-07-01', totalKnown + 7)

  const prices = []
  let price = cfg.start
  for (let i = 0; i < totalKnown; i++) {
    const wave = Math.sin(i / 4) * cfg.swing * 0.25
    price = Math.max(5, price + cfg.drift + wave + centered() * cfg.noise)
    prices.push(round2(price))
  }

  const trainActual = prices.slice(0, trainCount)
  const trainPredicted = trainActual.map((p) => round2(Math.max(1, p + centered() * cfg.modelErr * 0.7)))
  const trainDates = allDates.slice(0, trainCount)

  const dates = allDates.slice(trainCount, trainCount + testCount)
  const actual = prices.slice(trainCount, trainCount + testCount)
  const predicted = actual.map((p) => round2(Math.max(1, p + centered() * cfg.modelErr)))
  const error = actual.map((a, i) => Math.abs(a - predicted[i]))
  const baselinePredicted = actual.map((_, i) => (i === 0 ? trainActual[trainActual.length - 1] : actual[i - 1]))

  const lastKnownDate = allDates[trainCount + testCount]
  const lastKnownClose = prices[trainCount + testCount]

  const forecastDates = allDates.slice(totalKnown, totalKnown + 7)
  const forecast = []
  let fPrice = lastKnownClose
  for (let i = 0; i < 7; i++) {
    fPrice = Math.max(5, fPrice + cfg.drift + centered() * cfg.noise * 0.5)
    forecast.push(round2(fPrice))
  }

  const payload = {
    ticker,
    status: 'complete',
    dates,
    actual,
    predicted,
    error,
    train_rmse: rmse(trainActual, trainPredicted),
    test_rmse: rmse(actual, predicted),
    baseline_predicted: baselinePredicted,
    baseline_rmse: rmse(actual, baselinePredicted),
    evaluation: {
      scaler_fit: 'training_only',
      train_end: trainDates[trainDates.length - 1],
    },
    last_known_date: lastKnownDate,
    last_known_close: lastKnownClose,
    last_day_may_be_open: false,
    forecast_dates: forecastDates,
    forecast,
  }
  cache.set(ticker, payload)
  return payload
}

function normalizeTicker(raw) {
  const ticker = String(raw ?? '').trim()
  if (ticker.length > MAX_TICKER_LENGTH || !TICKER_RE.test(ticker)) {
    return { error: 'Invalid ticker format' }
  }
  const upper = ticker.toUpperCase()
  const stem = upper.split('.', 1)[0]
  if (WINDOWS_DEVICES.includes(stem)) {
    return { error: 'Ticker is a reserved device name on this server' }
  }
  return { ticker: upper }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export async function demoFetch(url) {
  const parsed = new URL(url, 'http://demo.local')
  const rawTicker = parsed.searchParams.get('ticker') ?? ''

  if (parsed.pathname === '/train') {
    return jsonResponse({ detail: DEMO_TRAIN_DISABLED }, 400)
  }

  const { ticker, error } = normalizeTicker(rawTicker)

  if (parsed.pathname === '/status') {
    if (error) {
      return jsonResponse({ ...DEFAULT_STATE, status: 'error', error_message: error, detail: error }, 400)
    }
    if (!SAMPLE_CONFIG[ticker]) {
      return jsonResponse({ ...DEFAULT_STATE })
    }
    const sample = buildSample(ticker)
    return jsonResponse({
      status: 'complete',
      progress: 100,
      train_rmse: sample.train_rmse,
      test_rmse: sample.test_rmse,
      error_message: null,
    })
  }

  if (parsed.pathname === '/predict') {
    if (error) return jsonResponse({ detail: error }, 400)
    if (!SAMPLE_CONFIG[ticker]) {
      const sampleList = DEMO_SAMPLES.map((s) => s.ticker).join(', ')
      return jsonResponse({
        detail: `Demo mode only includes these sample tickers: ${sampleList}.`,
      }, 400)
    }
    return jsonResponse(buildSample(ticker))
  }

  return jsonResponse({ detail: 'Not found' }, 404)
}
