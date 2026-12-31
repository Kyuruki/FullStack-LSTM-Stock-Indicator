// Renders the real page with a stand-in for the backend hook and an empty watchlist,
// which is what is left after pressing × on the only ticker.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let vite, DashboardPage

before(async () => {
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  globalThis.document = { documentElement: { dataset: {} } }
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom', logLevel: 'error', cacheDir: 'node_modules/.vite-test/DashboardPage', optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'api-stub',
      enforce: 'pre',
      load: (id) => (id.endsWith('/src/hooks/useLSTMApi.js')
        ? 'export const useLSTMApi = () => globalThis.api' : null),
    }],
  })
  DashboardPage = (await vite.ssrLoadModule('/src/pages/DashboardPage.jsx')).default
})
after(async () => {
  await vite?.close()
  delete globalThis.localStorage
  delete globalThis.document
  delete globalThis.api
})

function render(state) {
  globalThis.api = { data: null, progress: 0, apiError: null, currentTicker: 'TEST', ...state }
  return renderToStaticMarkup(createElement(DashboardPage))
}

const data = {
  dates: ['2024-01-02'], actual: [10], predicted: [11], error: [1], train_rmse: 1, test_rmse: 1,
  forecast_dates: ['2024-01-03'], forecast: [12],
}

for (const [status, state] of [['training', { progress: 40 }], ['complete', { data }]]) {
  test(`the page names the ticker while ${status}, even when it is not in the watchlist`, () => {
    assert.match(render({ status, ...state }), />[^<]*TEST[^<]*</)
  })
}

test('a saved model that cannot be read is not called missing, and training is offered', () => {
  const page = render({ status: 'untrained', unreadable: true })
  assert.match(page, /The saved model for TEST could not be read/)
  assert.match(page, /<strong>Train Model<\/strong> to replace it/)
  assert.doesNotMatch(page, /No model found/)
  assert.match(render({ status: 'untrained', unreadable: false }), /No model found/)
})

test('the time a training takes is not promised to be short', () => {
  // On a processor without a graphics card, 1000 epochs take about 8 minutes
  const page = render({ status: 'untrained' })
  assert.match(page, /Training can take ten minutes or more, depending on the computer\./)
  assert.doesNotMatch(page, /1–3 minutes/)
})

test('the start page names no ticker', () => {
  assert.doesNotMatch(render({ status: 'idle' }), /TEST/)
})
