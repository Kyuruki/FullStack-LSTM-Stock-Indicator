// Runs the real hook against a tiny stand-in for React's state functions, so
// responses can arrive in any order without a browser or extra packages.
import { after, before, beforeEach, afterEach, mock, test } from 'node:test'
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
  export const useEffect = () => {}
`

let vite, useLSTMApi, values, api, requests

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'react-stub',
      enforce: 'pre',
      // Vite loads bare 'react' from node_modules here, so rename the import
      transform: (code, id) =>
        id.endsWith('/src/hooks/useLSTMApi.js') ? code.replace("from 'react'", "from '/react-stub.js'") : null,
      resolveId: (id) => (id === '/react-stub.js' ? id : null),
      load: (id) => (id === '/react-stub.js' ? reactStub : null),
    }],
  })
  values = (await vite.ssrLoadModule('/react-stub.js')).values
  useLSTMApi = (await vite.ssrLoadModule('/src/hooks/useLSTMApi.js')).useLSTMApi
})
after(() => vite?.close())

beforeEach(() => {
  mock.timers.enable({ apis: ['setInterval'] })
  globalThis.window = {} // no Notification support
  requests = []
  mock.method(globalThis, 'fetch', (url) => new Promise((resolve, reject) => {
    requests.push({ path: url.replace('http://localhost:8000', ''), resolve, reject })
  }))
  values.length = 0
  api = useLSTMApi()
})
afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
  delete globalThis.window
})

const screen = () => {
  const [data, status, , apiError, currentTicker] = values
  return { shown: data?.ticker ?? null, status, apiError, currentTicker }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** Take the oldest unanswered request for this path. */
function pending(path) {
  const i = requests.findIndex((r) => r.path === path)
  assert.notEqual(i, -1, `no pending request for ${path}`)
  return requests.splice(i, 1)[0]
}
async function reply(path, body, status = 200) {
  pending(path).resolve({ status, json: async () => body })
  await settle()
}
async function fail(path) {
  pending(path).reject(new Error('network'))
  await settle()
}
async function poll(ticker, body) {
  mock.timers.tick(2000)
  await reply(`/status?ticker=${ticker}`, body)
}
const scores = (ticker, test_rmse = 3) => ({ ticker, status: 'complete', test_rmse, baseline_rmse: 2 })
const B_SHOWN = { shown: 'B', status: 'complete', apiError: null, currentTicker: 'B' }

test('a single load shows its own scores', async () => {
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  assert.deepEqual(screen(), B_SHOWN)
})

for (const [name, late] of [
  ['scores', () => reply('/predict?ticker=A', scores('A'))],
  ['untrained reply', () => reply('/predict?ticker=A', { status: 'untrained' })],
  ['invalid-ticker reply', () => reply('/predict?ticker=A', { detail: 'bad' }, 400)],
  ['network failure', () => fail('/predict?ticker=A')],
]) {
  test(`a late ${name} for A does not replace B`, async () => {
    api.loadTicker('A')
    api.loadTicker('B')
    await reply('/predict?ticker=B', scores('B'))
    await late()
    assert.deepEqual(screen(), B_SHOWN)
  })
}

test('an early reply for A is not shown while B is still loading', async () => {
  api.loadTicker('A')
  api.loadTicker('B')
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), { shown: null, status: 'loading', apiError: null, currentTicker: 'B' })
})

test('loading A, B, then A again shows only the newest A reply', async () => {
  api.loadTicker('A')
  api.loadTicker('B')
  api.loadTicker('A')
  const older = pending('/predict?ticker=A')
  await reply('/predict?ticker=A', scores('A', 7))
  older.resolve({ status: 200, json: async () => scores('A', 1) })
  await settle()
  assert.equal(values[0].test_rmse, 7)
})

test('a late reply for A does not end training of B', async () => {
  api.loadTicker('A')
  api.trainTicker('B')
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), { shown: null, status: 'training', apiError: null, currentTicker: 'B' })
})

test('training that finishes for the selected ticker loads its scores', async () => {
  api.trainTicker('A')
  await reply('/train?ticker=A', { status: 'started' })
  await poll('A', { status: 'training', progress: 50 })
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), { ...B_SHOWN, shown: 'A', currentTicker: 'A' })
})

for (const [name, finish] of [
  ['finishing', () => poll('A', { status: 'complete' })],
  ['failing', () => poll('A', { status: 'error', error_message: 'boom' })],
  ['losing its connection', async () => { mock.timers.tick(2000); await fail('/status?ticker=A') }],
]) {
  test(`background training of A ${name} leaves B selected`, async () => {
    api.trainTicker('A')
    await reply('/train?ticker=A', { status: 'started' })
    await poll('A', { status: 'training', progress: 50 })
    api.loadTicker('B')
    await reply('/predict?ticker=B', scores('B'))
    await finish()
    assert.deepEqual(screen(), B_SHOWN)
  })
}

/** Train A until one status poll has been left unanswered, and return it. */
async function trainWithSlowPoll() {
  api.trainTicker('A')
  await reply('/train?ticker=A', { status: 'started' })
  await poll('A', { status: 'training', progress: 50 })
  mock.timers.tick(2000)
  return pending('/status?ticker=A')
}

test('a slow poll failing after training finished keeps the prediction', async () => {
  const slow = await trainWithSlowPoll()
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  slow.reject(new Error('network'))
  await settle()
  assert.deepEqual(screen(), { ...B_SHOWN, shown: 'A', currentTicker: 'A' })
})

test('a slow poll failing after training failed keeps the training error', async () => {
  const slow = await trainWithSlowPoll()
  await poll('A', { status: 'error', error_message: 'boom' })
  slow.reject(new Error('network'))
  await settle()
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: 'boom', currentTicker: 'A' })
})

test('a slow poll failing first does not hide that training finished', async () => {
  const slow = await trainWithSlowPoll()
  mock.timers.tick(2000)
  slow.reject(new Error('network'))
  await settle()
  await reply('/status?ticker=A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), { ...B_SHOWN, shown: 'A', currentTicker: 'A' })
})

test('a failed train request for A leaves B selected', async () => {
  api.trainTicker('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await fail('/train?ticker=A')
  assert.deepEqual(screen(), B_SHOWN)
})

test('a late status reply for A does not stop polling for B', async () => {
  api.trainTicker('A')
  await reply('/train?ticker=A', { status: 'started' })
  mock.timers.tick(2000)
  api.trainTicker('B')
  await reply('/train?ticker=B', { status: 'started' })
  await reply('/status?ticker=A', { status: 'error', error_message: 'boom' })
  await poll('B', { status: 'training', progress: 10 })
  assert.deepEqual(screen(), { shown: null, status: 'training', apiError: null, currentTicker: 'B' })
})

test('a late train reply for A does not start polling over B', async () => {
  api.trainTicker('A')
  api.trainTicker('B')
  await reply('/train?ticker=B', { status: 'started' })
  await reply('/train?ticker=A', { status: 'started' })
  mock.timers.tick(2000)
  assert.deepEqual(requests.map((r) => r.path), ['/status?ticker=B'])
})
