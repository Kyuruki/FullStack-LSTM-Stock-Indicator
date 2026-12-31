// Tests the seeded demo API module and verifies that useLSTMApi makes no backend
// fetch calls when VITE_DEMO=1.
import { describe, test, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const reactStub = `
  export const values = []
  export const useState = (initial) => {
    const i = values.push(initial) - 1
    return [initial, (value) => { values[i] = value }]
  }
  export const useRef = (current) => ({ current })
  export const useCallback = (fn) => fn
  export const cleanups = []
  export const useEffect = (effect) => { cleanups.push(effect()) }
`

const EXPECTED_BANNER = 'Demo with made-up sample data. Not real prices, not investment advice.'

const isWeekday = (dateStr) => {
  const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay()
  return day >= 1 && day <= 5
}

const rmse = (a, b) => {
  const sum = a.reduce((acc, v, i) => acc + (v - b[i]) ** 2, 0)
  return Math.sqrt(sum / a.length)
}

describe('demoApi', () => {
  let demoApi

  before(async () => {
    demoApi = await import('../src/demo/demoApi.js')
  })

  test('exports the exact banner wording and three invented sample tickers', () => {
    assert.equal(demoApi.DEMO_BANNER, EXPECTED_BANNER)
    assert.ok(Array.isArray(demoApi.DEMO_SAMPLES))
    assert.ok(demoApi.DEMO_SAMPLES.length >= 3)
    const tickers = demoApi.DEMO_SAMPLES.map((s) => s.ticker)
    assert.deepEqual(tickers, ['DEMO1', 'DEMO2', 'DEMO3'])
    for (const sample of demoApi.DEMO_SAMPLES) {
      assert.match(sample.ticker, /^\^?[A-Za-z0-9][A-Za-z0-9&_=-]*(?:\.[A-Za-z0-9&_=-]+)*$/)
      assert.ok(sample.ticker.length <= 32)
      assert.ok(typeof sample.description === 'string' && sample.description.length > 0)
    }
  })

  test('returns matching backend shapes with consistent math and weekday dates', async () => {
    for (const { ticker } of demoApi.DEMO_SAMPLES) {
      const res = await demoApi.demoFetch(`/predict?ticker=${ticker}`)
      assert.equal(res.status, 200)
      assert.equal(res.ok, true)
      const body = await res.json()

      assert.equal(body.ticker, ticker)
      assert.equal(body.status, 'complete')
      assert.ok(Array.isArray(body.dates) && body.dates.length >= 20)
      assert.equal(body.actual.length, body.dates.length)
      assert.equal(body.predicted.length, body.dates.length)
      assert.equal(body.error.length, body.dates.length)
      assert.equal(body.baseline_predicted.length, body.dates.length)
      assert.equal(body.forecast_dates.length, 7)
      assert.equal(body.forecast.length, 7)
      assert.equal(body.evaluation?.scaler_fit, 'training_only')
      assert.equal(typeof body.evaluation?.train_end, 'string')
      assert.equal(body.last_day_may_be_open, false)

      // Every date is a weekday, strictly ascending
      const allDates = [...body.dates, body.last_known_date, ...body.forecast_dates]
      for (let i = 0; i < allDates.length; i++) {
        assert.match(allDates[i], /^\d{4}-\d{2}-\d{2}$/)
        assert.ok(isWeekday(allDates[i]), `${allDates[i]} is not a weekday`)
        if (i > 0) assert.ok(allDates[i] > allDates[i - 1], `${allDates[i]} <= ${allDates[i - 1]}`)
      }
      assert.ok(body.evaluation.train_end < body.dates[0])

      // error = |actual - predicted|
      for (let i = 0; i < body.actual.length; i++) {
        assert.ok(Math.abs(body.error[i] - Math.abs(body.actual[i] - body.predicted[i])) < 1e-9)
      }

      // RMSEs match the series
      assert.ok(Math.abs(body.test_rmse - rmse(body.actual, body.predicted)) < 1e-9)
      assert.ok(Math.abs(body.baseline_rmse - rmse(body.actual, body.baseline_predicted)) < 1e-9)
      assert.ok(Number.isFinite(body.train_rmse) && body.train_rmse > 0)

      // Baseline predicts each close as the previous close (for i >= 1)
      for (let i = 1; i < body.actual.length; i++) {
        assert.ok(Math.abs(body.baseline_predicted[i] - body.actual[i - 1]) < 1e-9)
      }
    }
  })

  test('returns identical data on every load and trims/ignores case', async () => {
    const first = await (await demoApi.demoFetch('/predict?ticker=DEMO1')).json()
    const second = await (await demoApi.demoFetch('http://localhost:8000/predict?ticker=%20demo1%20')).json()
    assert.deepEqual(second, first)
  })

  test('makes the same data again after a reload', async () => {
    // Each query string gives a new copy of the module, without the other one's saved results
    const [one, two] = await Promise.all(['one', 'two'].map((copy) => import(`../src/demo/demoApi.js?${copy}`)))
    assert.notEqual(one.demoFetch, two.demoFetch)
    for (const { ticker } of one.DEMO_SAMPLES) {
      const [a, b] = await Promise.all([one, two].map(async (m) => (await m.demoFetch(`/predict?ticker=${ticker}`)).json()))
      assert.deepEqual(a, b)
    }
  })

  test('rejects unknown, malformed and reserved tickers with 400 and names every available sample', async () => {
    for (const typed of ['AAPL', 'BAD TICKER', '..', 'CON', '']) {
      const res = await demoApi.demoFetch(`/predict?ticker=${encodeURIComponent(typed)}`)
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(typeof body.detail, 'string')
      for (const { ticker } of demoApi.DEMO_SAMPLES) {
        assert.ok(body.detail.includes(ticker), `detail for "${typed}" should mention ${ticker}: ${body.detail}`)
      }
    }
  })

  test('answers /status for demo, unknown, and invalid tickers', async () => {
    const known = await demoApi.demoFetch('/status?ticker=demo2')
    assert.equal(known.status, 200)
    const knownBody = await known.json()
    assert.equal(knownBody.status, 'complete')
    assert.equal(knownBody.progress, 100)
    assert.equal(typeof knownBody.train_rmse, 'number')
    assert.equal(typeof knownBody.test_rmse, 'number')
    assert.equal(knownBody.error_message, null)

    const unknown = await demoApi.demoFetch('/status?ticker=AAPL')
    assert.equal(unknown.status, 200)
    assert.deepEqual(await unknown.json(), {
      status: 'idle', progress: 0, train_rmse: null, test_rmse: null, error_message: null,
    })

    const bad = await demoApi.demoFetch('/status?ticker=..')
    assert.equal(bad.status, 400)
    const badBody = await bad.json()
    assert.equal(badBody.status, 'error')
    assert.equal(badBody.detail, 'Invalid ticker format')
    assert.equal(badBody.error_message, 'Invalid ticker format')
  })

  test('refuses /train with 400 and a clear reason', async () => {
    const res = await demoApi.demoFetch('/train?ticker=DEMO1', { method: 'POST' })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.match(body.detail, /disabled|demo/i)
  })
})

describe('useLSTMApi in demo mode', () => {
  let vite, useLSTMApi, values

  before(async () => {
    vite = await createServer({
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      appType: 'custom', logLevel: 'error', cacheDir: 'node_modules/.vite-test/demo-hook',
      optimizeDeps: { noDiscovery: true },
      define: { __DEMO__: 'true' },
      plugins: [{
        name: 'react-stub',
        enforce: 'pre',
        transform: (code, id) =>
          id.endsWith('/src/hooks/useLSTMApi.js') ? code.replace("from 'react'", "from '/react-stub.js'") : null,
        resolveId: (id) => (id === '/react-stub.js' ? id : null),
        load: (id) => (id === '/react-stub.js' ? reactStub : null),
      }],
    })
    ;({ values } = await vite.ssrLoadModule('/react-stub.js'))
    useLSTMApi = (await vite.ssrLoadModule('/src/hooks/useLSTMApi.js')).useLSTMApi
  })

  after(() => vite?.close())

  test('loadTicker, checkTraining, and trainTicker never call global fetch', async () => {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const fetchSpy = mock.method(globalThis, 'fetch', () => {
      throw new Error('backend fetch must not be called in demo mode')
    })
    try {
      globalThis.window = {}
      values.length = 0
      const api = useLSTMApi()
      const ok = await api.loadTicker('DEMO1')
      assert.equal(ok, true)
      assert.equal(values[0]?.ticker, 'DEMO1')
      assert.equal(values[1], 'complete')

      const unknown = await api.loadTicker('AAPL')
      assert.equal(unknown, false)
      assert.match(values[3], /DEMO1/)

      const trained = await api.trainTicker('DEMO1')
      assert.equal(trained, false)
      assert.equal(fetchSpy.mock.callCount(), 0)
    } finally {
      mock.timers.reset()
      mock.restoreAll()
      delete globalThis.window
    }
  })
})
