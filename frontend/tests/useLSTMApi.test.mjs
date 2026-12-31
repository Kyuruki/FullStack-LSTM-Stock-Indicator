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
  export const cleanups = []
  export const useEffect = (effect) => { cleanups.push(effect()) }
`

let vite, useLSTMApi, values, cleanups, api, requests

before(async () => {
  vite = await createServer({
    // No file watcher: it would use, and disturb, the made-up clock
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom', logLevel: 'error', cacheDir: 'node_modules/.vite-test/useLSTMApi', optimizeDeps: { noDiscovery: true },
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
  ;({ values, cleanups } = await vite.ssrLoadModule('/react-stub.js'))
  useLSTMApi = (await vite.ssrLoadModule('/src/hooks/useLSTMApi.js')).useLSTMApi
})
after(() => vite?.close())

beforeEach(() => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  mock.method(AbortSignal, 'timeout', () => { throw new TypeError('not a function, as in older browsers') })
  globalThis.window = {} // no Notification support
  requests = []
  mock.method(globalThis, 'fetch', (url, { signal } = {}) => new Promise((resolve, reject) => {
    const request = { path: url.replace('http://localhost:8000', ''), resolve, reject }
    requests.push(request)
    signal?.addEventListener('abort', () => {
      requests = requests.filter((r) => r !== request)
      reject(signal.reason)
    })
  }))
  values.length = cleanups.length = 0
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
async function pass(seconds) {
  mock.timers.tick(seconds * 1000)
  await settle()
}

/** Take the oldest unanswered request for this path. */
function pending(path) {
  const i = requests.findIndex((r) => r.path === path)
  assert.notEqual(i, -1, `no pending request for ${path}`)
  return requests.splice(i, 1)[0]
}
async function reply(path, body, status = 200) {
  pending(path).resolve({ ok: status >= 200 && status < 300, status, json: async () => body })
  await settle()
}
async function fail(path) {
  pending(path).reject(new Error('network'))
  await settle()
}
/** The backend cannot be reached: not for the /train request, and not to ask what became of it. */
async function failTrain(ticker) {
  await fail(`/train?ticker=${ticker}`)
  await fail(`/status?ticker=${ticker}`)
  for (let i = 0; i < 2; i++) {
    await pass(2)
    await fail(`/status?ticker=${ticker}`)
  }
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

test('a server error while loading is an error, not empty results', async () => {
  const load = api.loadTicker('B')
  await reply('/predict?ticker=B', { detail: 'Internal Server Error' }, 500)
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: 'Internal Server Error', currentTicker: 'B' })
  assert.equal(values[0], null)
  assert.equal(await load, false)
})

test('a server error without a readable reply does not blame the connection', async () => {
  api.loadTicker('B')
  pending('/predict?ticker=B').resolve({ ok: false, status: 500, json: async () => { throw new SyntaxError('not JSON') } })
  await settle()
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: 'Could not load this ticker', currentTicker: 'B' })
})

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
  await failTrain('A')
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

test('a late train reply for A follows A without disturbing B', async () => {
  api.trainTicker('A')
  api.trainTicker('B')
  await reply('/train?ticker=B', { status: 'started' })
  await reply('/train?ticker=A', { status: 'started' })
  mock.timers.tick(2000)
  assert.deepEqual(requests.map((r) => r.path).sort(), ['/status?ticker=A', '/status?ticker=B'])
  await reply('/status?ticker=B', { status: 'training', progress: 10 })
  await reply('/status?ticker=A', { status: 'training', progress: 70 })
  assert.deepEqual(screen(), { ...A_TRAINING, currentTicker: 'B' })
  assert.equal(values[2], 10)
})

const A_SHOWN = { shown: 'A', status: 'complete', apiError: null, currentTicker: 'A' }
const A_TRAINING = { shown: null, status: 'training', apiError: null, currentTicker: 'A' }

async function startTraining(ticker) {
  api.trainTicker(ticker)
  await reply(`/train?ticker=${ticker}`, { status: 'started' })
}
async function failPoll(ticker) {
  mock.timers.tick(2000)
  await fail(`/status?ticker=${ticker}`)
}
/** No more requests are sent, however long the page stays open. */
function assertQuiet() {
  assert.deepEqual(requests.map((r) => r.path), [])
  const sent = fetch.mock.callCount()
  mock.timers.tick(60000)
  assert.equal(fetch.mock.callCount(), sent)
}

test('training already complete at the first poll loads its scores once', async () => {
  await startTraining('A')
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

test('background training complete at the first poll leaves B selected and stops', async () => {
  await startTraining('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await poll('A', { status: 'complete' })
  assert.deepEqual(screen(), B_SHOWN)
  assertQuiet()
})

test('a rejected retrain does not present the previous model as newly trained', async () => {
  api.trainTicker('A')
  await reply('/train?ticker=A', { detail: 'Training unavailable' }, 503)
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: 'Training unavailable', currentTicker: 'A' })
  assertQuiet()
})

test('a train request that cannot reach the backend is an error, not the start page', async () => {
  api.trainTicker('A')
  await failTrain('A')
  assert.deepEqual(screen(), {
    shown: null, status: 'error', apiError: 'Cannot reach backend. Is it running on port 8000?', currentTicker: 'A',
  })
  assertQuiet()
})

test('a late rejected train request for A leaves B selected', async () => {
  api.trainTicker('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await reply('/train?ticker=A', { detail: 'Training unavailable' }, 503)
  assert.deepEqual(screen(), B_SHOWN)
  assertQuiet()
})

for (const [name, blip] of [
  ['network failure', () => failPoll('A')],
  ['server error', async () => {
    mock.timers.tick(2000)
    await reply('/status?ticker=A', { detail: 'Internal Server Error' }, 500)
  }],
]) {
  test(`training continues after a single ${name} while polling`, async () => {
    await startTraining('A')
    await blip()
    assert.deepEqual(screen(), A_TRAINING)
    // Only failures in a row count, so spread-out ones never add up
    for (let i = 0; i < 4; i++) {
      await poll('A', { status: 'training', progress: 50 })
      await blip()
      assert.deepEqual(screen(), A_TRAINING)
    }
    await poll('A', { status: 'complete' })
    await reply('/predict?ticker=A', scores('A'))
    assert.deepEqual(screen(), A_SHOWN)
    assertQuiet() // in particular, no second /train
  })

  test(`repeated ${name}s stop polling with an error`, async () => {
    await startTraining('A')
    for (let i = 0; i < 3; i++) await blip()
    assert.deepEqual(screen(), {
      shown: null, status: 'error', apiError: 'Lost connection to backend during training', currentTicker: 'A',
    })
    assertQuiet()
  })
}

test('background training of A losing its connection for good leaves B selected', async () => {
  await startTraining('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  for (let i = 0; i < 3; i++) await failPoll('A')
  assert.deepEqual(screen(), B_SHOWN)
  assertQuiet()
})

test('a slow poll failing after the connection was given up keeps a reloaded prediction', async () => {
  const slow = await trainWithSlowPoll()
  for (let i = 0; i < 3; i++) await failPoll('A')
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A'))
  slow.reject(new Error('network'))
  await settle()
  assert.deepEqual(screen(), A_SHOWN)
})

test('failed polls for A do not count against training of B', async () => {
  await startTraining('A')
  await failPoll('A')
  await failPoll('A')
  await startTraining('B')
  await failPoll('B')
  assert.deepEqual(screen(), { ...A_TRAINING, currentTicker: 'B' })
})

test('a backend that restarted and forgot the training ends it with an error', async () => {
  await startTraining('A')
  await poll('A', { status: 'training', progress: 50 })
  await poll('A', { status: 'idle', progress: 0 })
  assert.deepEqual(screen(), {
    shown: null, status: 'error', apiError: 'Training was interrupted. The backend may have restarted.', currentTicker: 'A',
  })
  assertQuiet()
})

test('scores load even when the browser refuses the finished notification', async (t) => {
  // Chrome on Android throws from the Notification constructor
  class Notification { static permission = 'granted'; constructor() { throw new TypeError('Illegal constructor') } }
  Object.assign(globalThis, { Notification, document: { hidden: true } })
  window.Notification = Notification
  t.after(() => { delete globalThis.Notification; delete globalThis.document })
  await startTraining('A')
  await poll('A', { status: 'training', progress: 50 })
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
})

const answer = async (request, body) => {
  request.resolve({ ok: true, status: 200, json: async () => body })
  await settle()
}
const LOST = {
  shown: null, status: 'error', apiError: 'Lost connection to backend during training', currentTicker: 'A',
}

test('a slow poll failing after a newer healthy one is not counted as a lost connection', async () => {
  const slow = await trainWithSlowPoll()
  await poll('A', { status: 'training', progress: 60 })
  slow.reject(new Error('network'))
  await settle()
  await failPoll('A')
  await failPoll('A')
  assert.deepEqual(screen(), A_TRAINING)
  await failPoll('A')
  assert.deepEqual(screen(), LOST)
  assertQuiet()
})

test('a slow healthy poll does not clear newer failures', async () => {
  const slow = await trainWithSlowPoll()
  await failPoll('A')
  await failPoll('A')
  await answer(slow, { status: 'training', progress: 60 })
  assert.deepEqual(screen(), A_TRAINING)
  await failPoll('A')
  assert.deepEqual(screen(), LOST)
  assertQuiet()
})

test('a slow healthy poll clears the failures before it', async () => {
  await startTraining('A')
  await failPoll('A')
  await failPoll('A')
  mock.timers.tick(2000)
  const slow = pending('/status?ticker=A')
  mock.timers.tick(2000)
  await answer(slow, { status: 'training', progress: 60 })
  await fail('/status?ticker=A')
  await failPoll('A')
  assert.deepEqual(screen(), A_TRAINING)
})

test('a slow poll does not move progress backwards', async () => {
  const slow = await trainWithSlowPoll()
  await poll('A', { status: 'training', progress: 80 })
  await answer(slow, { status: 'training', progress: 60 })
  assert.equal(values[2], 80)
})

test('failures arriving newest first still end polling', async () => {
  await startTraining('A')
  mock.timers.tick(4000)
  const polls = [1, 2].map(() => pending('/status?ticker=A'))
  for (const slow of polls.reverse()) slow.reject(new Error('network'))
  await settle()
  assert.deepEqual(screen(), A_TRAINING)
  await failPoll('A')
  assert.deepEqual(screen(), LOST)
  assertQuiet()
})

test('a slow poll can still report that training finished', async () => {
  const slow = await trainWithSlowPoll()
  await failPoll('A')
  await answer(slow, { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

const RETRAIN_FAILURES = {
  'cannot reach the backend': [() => failTrain('A'), 'Cannot reach backend. Is it running on port 8000?'],
  'is rejected': [() => reply('/train?ticker=A', { detail: 'Training unavailable' }, 503), 'Training unavailable'],
  'fails while training': [async () => {
    await reply('/train?ticker=A', { status: 'started' })
    await poll('A', { status: 'error', error_message: 'boom' })
  }, 'boom'],
  'is interrupted': [async () => {
    await reply('/train?ticker=A', { status: 'started' })
    await poll('A', { status: 'idle' })
  }, 'Training was interrupted. The backend may have restarted.'],
  'loses its connection': [async () => {
    await reply('/train?ticker=A', { status: 'started' })
    for (let i = 0; i < 3; i++) await failPoll('A')
  }, 'Lost connection to backend during training'],
}
for (const [name, [failure, apiError]] of Object.entries(RETRAIN_FAILURES)) {
  test(`a retrain that ${name} brings back the earlier results with the error, also when retried`, async () => {
    api.loadTicker('A')
    await reply('/predict?ticker=A', scores('A', 7))
    for (let i = 0; i < 2; i++) {
      api.trainTicker('A')
      assert.deepEqual(screen(), A_TRAINING)
      await failure()
      assert.deepEqual(screen(), { shown: 'A', status: 'error', apiError, currentTicker: 'A' })
      assert.equal(values[0].test_rmse, 7)
      assertQuiet()
    }
  })
}

test('a failed training of B does not show the results of A', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A'))
  api.trainTicker('B')
  await failTrain('B')
  assert.equal(screen().shown, null)
  assert.equal(screen().currentTicker, 'B')
})

test('a failed retrain in the background does not replace the results of B', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A'))
  await startTraining('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await poll('A', { status: 'error', error_message: 'boom' })
  assert.deepEqual(screen(), B_SHOWN)
})

test('results from before a finished retrain do not come back later', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 7))
  await startTraining('A')
  await poll('A', { status: 'complete' })
  await fail('/predict?ticker=A') // trained, but the new results did not arrive
  assert.equal(screen().shown, null)
  api.trainTicker('A')
  await failTrain('A')
  assert.equal(screen().shown, null)
})

/** Load A, retrain it, and load A again before the backend has answered the /train request. */
async function reloadBeforeTrainReply() {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 7))
  api.trainTicker('A')
  api.loadTicker('A')
}

for (const [name, finish, apiError] of [
  ['fails', () => poll('A', { status: 'error', error_message: 'boom' }), 'Training failed: boom'],
  ['fails without a reason', () => poll('A', { status: 'error' }), 'Training failed'],
  // The training may have finished unseen, so these results may well be its new ones
  ['loses its connection', async () => { for (let i = 0; i < 3; i++) await failPoll('A') }, 'Lost connection to backend during training'],
]) {
  test(`a training that ${name} after its ticker was loaded again keeps those results, not marked as earlier ones`, async () => {
    await reloadBeforeTrainReply()
    await reply('/predict?ticker=A', scores('A', 8))
    await reply('/train?ticker=A', { status: 'started' })
    await finish()
    assert.deepEqual(screen(), { ...A_SHOWN, apiError })
    assert.equal(values[0].test_rmse, 8)
    assertQuiet()
  })
}

test('a training that fails while its ticker is loading again does not end the loading', async () => {
  await reloadBeforeTrainReply()
  await reply('/train?ticker=A', { status: 'started' })
  await poll('A', { status: 'error', error_message: 'boom' })
  assert.deepEqual(screen(), { shown: null, status: 'loading', apiError: 'Training failed: boom', currentTicker: 'A' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), { ...A_SHOWN, apiError: 'Training failed: boom' })
})

test('a training that finishes after its ticker was loaded again shows its new results', async () => {
  await reloadBeforeTrainReply()
  await reply('/predict?ticker=A', scores('A', 7))
  await reply('/train?ticker=A', { status: 'started' })
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A', 8))
  assert.deepEqual(screen(), A_SHOWN)
  assert.equal(values[0].test_rmse, 8)
})

const NOT_LOADED = 'Training of A finished, but its results did not load. Load A to try again. '
const OFFLINE = 'Cannot reach backend. Is it running on port 8000?'

test('when the results of a finished training do not load, the page says so until they do', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 7))
  await startTraining('A')
  await poll('A', { status: 'complete' })
  await fail('/predict?ticker=A')
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: NOT_LOADED + OFFLINE, currentTicker: 'A' })
  api.loadTicker('A')
  await reply('/predict?ticker=A', { detail: 'No data found for ticker A' }, 400)
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: `${NOT_LOADED}No data found for ticker A`, currentTicker: 'A' })
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 8))
  assert.deepEqual(screen(), A_SHOWN)
  api.loadTicker('A') // these results have been seen, so this is an ordinary failure
  await fail('/predict?ticker=A')
  assert.equal(screen().apiError, OFFLINE)
})

test('a failed load of B does not claim that the finished training was of B', async () => {
  await startTraining('A')
  await poll('A', { status: 'complete' })
  await fail('/predict?ticker=A')
  api.loadTicker('B')
  await fail('/predict?ticker=B')
  assert.equal(screen().apiError, OFFLINE)
})

/** Train A for the first time, look at B, and open A again. */
async function returnToTraining() {
  await startTraining('A')
  await poll('A', { status: 'training', progress: 50 })
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
}

test('going back to a ticker in its first training shows the training, not that it has no model', async () => {
  await returnToTraining()
  assert.deepEqual(screen(), A_TRAINING)
  assert.equal(values[2], 50)
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
})

test('a first training that fails after going back to it ends with its error', async () => {
  await returnToTraining()
  await poll('A', { status: 'error', error_message: 'boom' })
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: 'boom', currentTicker: 'A' })
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.equal(screen().status, 'untrained')
})

for (const [name, refuse] of [
  ['rejected', () => reply('/train?ticker=A', { detail: 'Training unavailable' }, 503)],
  ['lost', () => failTrain('A')],
]) {
  test(`a train request ${name} while B is shown does not leave A looking like it is training`, async () => {
    api.trainTicker('A')
    api.loadTicker('B')
    await refuse()
    api.loadTicker('A')
    await reply('/predict?ticker=A', { status: 'untrained' })
    assert.equal(screen().status, 'untrained')
  })
}

/** Finish a training of this ticker whose results then do not load. */
async function finishUnloaded(ticker) {
  await startTraining(ticker)
  await poll(ticker, { status: 'complete' })
  await fail(`/predict?ticker=${ticker}`)
}

test('a finished training is remembered when another one finishes, or a new one is refused', async () => {
  await finishUnloaded('A')
  await finishUnloaded('B')
  api.loadTicker('A')
  await fail('/predict?ticker=A')
  assert.equal(screen().apiError, NOT_LOADED + OFFLINE)
  api.trainTicker('A')
  await reply('/train?ticker=A', { detail: 'Training unavailable' }, 503)
  assert.equal(screen().apiError, 'Training unavailable')
  api.loadTicker('A')
  await fail('/predict?ticker=A')
  assert.equal(screen().apiError, NOT_LOADED + OFFLINE)
  await startTraining('A') // from here on the older training no longer matters
  await poll('A', { status: 'error', error_message: 'boom' })
  api.loadTicker('A')
  await fail('/predict?ticker=A')
  assert.equal(screen().apiError, OFFLINE)
})

for (const [name, refuse, reason] of [
  ['refused', () => reply('/train?ticker=A', { detail: 'Training unavailable' }, 503), 'Training unavailable'],
  ['lost', () => failTrain('A'), OFFLINE],
]) {
  test(`a train request ${name} after its ticker was loaded again is reported beside those results`, async () => {
    await reloadBeforeTrainReply()
    await reply('/predict?ticker=A', scores('A', 8))
    await refuse()
    assert.deepEqual(screen(), { ...A_SHOWN, apiError: `The training request failed. ${reason}` })
    assert.equal(values[0].test_rmse, 8)
  })
}

// ── More than one training ───────────────────────────────────────────────────

/** Start A's first training, then B's, so that B is on the page and both are running. */
async function trainBoth() {
  await startTraining('A')
  await startTraining('B')
}
/** One round of polls, answered for each ticker given. */
async function pollAll(replies) {
  mock.timers.tick(2000)
  assert.deepEqual(requests.map((r) => r.path).sort(), Object.keys(replies).map((t) => `/status?ticker=${t}`))
  for (const [ticker, body] of Object.entries(replies)) await reply(`/status?ticker=${ticker}`, body)
}
const running = (progress) => ({ status: 'training', progress })

test('a second training keeps its own progress, and going back to the first shows that one', async () => {
  await trainBoth()
  await pollAll({ A: running(60), B: running(10) })
  assert.deepEqual(screen(), { ...A_TRAINING, currentTicker: 'B' })
  assert.equal(values[2], 10)
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.deepEqual(screen(), A_TRAINING)
  assert.equal(values[2], 60)
  await pollAll({ A: running(70), B: running(20) })
  assert.equal(values[2], 70)
  await pollAll({ A: { status: 'complete' }, B: running(30) })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  await pollAll({ B: { status: 'complete' } })
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

test('a first training that finishes during the second leaves the second on the page', async () => {
  await trainBoth()
  await pollAll({ A: { status: 'complete' }, B: running(10) })
  assert.deepEqual(screen(), { ...A_TRAINING, currentTicker: 'B' })
  await pollAll({ B: { status: 'complete' } })
  await reply('/predict?ticker=B', scores('B'))
  assert.deepEqual(screen(), B_SHOWN)
  assertQuiet()
})

for (const [name, finish, apiError] of [
  ['fails', () => pollAll({ A: { status: 'error', error_message: 'boom' }, B: running(10) }), 'Training failed: boom'],
  ['is interrupted', () => pollAll({ A: { status: 'idle' }, B: running(10) }), 'Training was interrupted. The backend may have restarted.'],
  ['loses its connection', async () => {
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(2000)
      await fail('/status?ticker=A')
      await reply('/status?ticker=B', running(10))
    }
  }, 'Lost connection to backend during training'],
]) {
  test(`a first training that ${name} during the second says so when its ticker is opened again`, async () => {
    await trainBoth()
    await finish()
    assert.deepEqual(screen(), { ...A_TRAINING, currentTicker: 'B' })
    api.loadTicker('A')
    await fail('/predict?ticker=A') // not seen yet, so it is kept for the next try
    api.loadTicker('A')
    await reply('/predict?ticker=A', { status: 'untrained' })
    assert.deepEqual(screen(), { shown: null, status: 'untrained', apiError, currentTicker: 'A' })
    api.loadTicker('A') // said once
    await reply('/predict?ticker=A', { status: 'untrained' })
    assert.equal(screen().apiError, null)
    await reply('/status?ticker=A', { status: 'idle' })
    await pollAll({ B: { status: 'error' } })
    assertQuiet()
  })
}

test('a new training of a ticker replaces its earlier failure and its earlier polling', async () => {
  await startTraining('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await poll('A', { status: 'error', error_message: 'boom' })
  await startTraining('A')
  await startTraining('A') // already running: still one poll at a time
  await pollAll({ A: { status: 'complete' } })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

// ── Lost answers to /train ───────────────────────────────────────────────────

test('a training whose /train answer is lost is followed to its result', async () => {
  const started = api.trainTicker('A')
  await fail('/train?ticker=A')
  assert.deepEqual(screen(), A_TRAINING)
  await reply('/status?ticker=A', running(20))
  assert.equal(await started, true)
  assert.equal(values[2], 20)
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

test('a training whose /train answer is lost is found even if the next answers are lost too', async () => {
  api.trainTicker('A')
  await fail('/train?ticker=A')
  await fail('/status?ticker=A')
  await pass(2)
  await reply('/status?ticker=A', { detail: 'Internal Server Error' }, 500)
  await pass(2)
  await reply('/status?ticker=A', running(20))
  assert.deepEqual(screen(), A_TRAINING)
  await pollAll({ A: running(30) })
  assert.equal(values[2], 30)
})

test('a /train request that never arrived is an error, with the earlier results', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 7))
  const started = api.trainTicker('A')
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', { status: 'idle' })
  assert.equal(await started, false)
  assert.deepEqual(screen(), { shown: 'A', status: 'error', apiError: 'The training did not start. Try again.', currentTicker: 'A' })
  assertQuiet()
})

test('after a lost /train answer, a finished training is not presented as the new one', async () => {
  api.trainTicker('A')
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', { status: 'complete' }) // this may be the training before
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), { ...A_SHOWN, apiError: 'The training request got no answer, so these may still be the earlier results.' })
  assertQuiet()
})

test('after a lost /train answer, a failed training is given as the latest known one', async () => {
  api.trainTicker('A')
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', { status: 'error', error_message: 'boom' })
  assert.deepEqual(screen(), {
    shown: null, status: 'error', apiError: 'The training request got no answer. The latest training of A failed: boom', currentTicker: 'A',
  })
  assertQuiet()
})

test('a lost /train answer for A is sorted out while B is shown', async () => {
  api.trainTicker('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', running(20))
  assert.deepEqual(screen(), B_SHOWN)
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.deepEqual(screen(), A_TRAINING)
  assert.equal(values[2], 20)
})

test('a finished training found after a lost /train answer does not replace B', async () => {
  api.trainTicker('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', { status: 'complete' })
  assert.deepEqual(screen(), B_SHOWN)
  assertQuiet()
})

test('after a lost /train answer, results loaded meanwhile are not loaded a second time', async () => {
  api.trainTicker('A')
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 8))
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', { status: 'complete' })
  assert.equal(values[0]?.test_rmse, 8)
  assert.match(screen().apiError, /got no answer/)
  assertQuiet()
})

test('a refused training with an empty error body is not taken for a lost answer', async () => {
  api.trainTicker('A')
  await reply('/train?ticker=A', null, 500)
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: 'Could not start training', currentTicker: 'A' })
  assertQuiet()
})

test('a training failure is still told after the load it arrived in fails too', async () => {
  await startTraining('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  api.loadTicker('A')
  await poll('A', { status: 'error', error_message: 'boom' })
  await fail('/predict?ticker=A')
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.deepEqual(screen(), { shown: null, status: 'untrained', apiError: 'Training failed: boom', currentTicker: 'A' })
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.equal(screen().apiError, null) // told once
})

test('trying again while a lost /train answer is being sorted out leaves one poll', async () => {
  api.trainTicker('A')
  await fail('/train?ticker=A')
  const older = pending('/status?ticker=A')
  await startTraining('A')
  await answer(older, { status: 'idle' })
  assert.deepEqual(screen(), A_TRAINING)
  await pollAll({ A: running(5) })
})

// ── A training started by another tab, or before the page was reloaded ───────

const UNTRAINED = { shown: null, status: 'untrained', apiError: null, currentTicker: 'A' }

/** Open A, which this page never trained and which has no model yet. */
async function openUntrained() {
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
}
/** Open A while its first training runs, started elsewhere. */
async function joinTraining(progress = 30) {
  await openUntrained()
  await reply('/status?ticker=A', running(progress))
}

test('a first training that this page did not start is shown and followed to its results', async () => {
  await joinTraining()
  assert.deepEqual(screen(), A_TRAINING)
  assert.equal(values[2], 30)
  await pollAll({ A: running(40) })
  assert.equal(values[2], 40)
  await pollAll({ A: { status: 'complete' } })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

for (const [name, finish, apiError] of [
  ['fails', () => poll('A', { status: 'error', error_message: 'boom' }), 'boom'],
  ['is interrupted', () => poll('A', { status: 'idle' }), 'Training was interrupted. The backend may have restarted.'],
  ['loses its connection', async () => { for (let i = 0; i < 3; i++) await failPoll('A') }, LOST.apiError],
]) {
  test(`a first training that this page did not start and that ${name} ends with that error`, async () => {
    await joinTraining()
    await finish()
    assert.deepEqual(screen(), { shown: null, status: 'error', apiError, currentTicker: 'A' })
    assertQuiet()
  })
}

for (const unreadable of [false, true]) {
  test(`a first training is shown at once when the reply without a model tells of it${unreadable ? ', beside a model that cannot be read' : ''}`, async () => {
    api.loadTicker('A')
    await reply('/predict?ticker=A', { status: 'untrained', unreadable, training_progress: 30 })
    assert.deepEqual(screen(), A_TRAINING)
    assert.equal(values[2], 30)
    assert.deepEqual(requests, []) // no other answer is needed for that
    await pollAll({ A: { status: 'complete' } })
    await reply('/predict?ticker=A', scores('A'))
    assert.deepEqual(screen(), A_SHOWN)
    assertQuiet()
  })
}

test('a model that cannot be read is told apart, for its own ticker only', async () => {
  const unreadable = () => values[5]
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained', unreadable: true })
  assert.deepEqual(screen(), UNTRAINED)
  assert.equal(unreadable(), true)
  await reply('/status?ticker=A', { status: 'idle', progress: 0 })
  api.loadTicker('B')
  await reply('/predict?ticker=B', { status: 'untrained' })
  assert.equal(unreadable(), false)
})

test('training again after a model could not be read ends with its results', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained', unreadable: true })
  await startTraining('A')
  assert.deepEqual(screen(), A_TRAINING)
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
})

test('a ticker without a model says so before its training status is known, and asks once', async () => {
  await openUntrained()
  assert.deepEqual(screen(), UNTRAINED)
  await reply('/status?ticker=A', { status: 'idle', progress: 0 })
  assert.deepEqual(screen(), UNTRAINED)
  assertQuiet()
})

for (const [name, answerStatus] of [
  ['an earlier failure', () => reply('/status?ticker=A', { status: 'error', error_message: 'boom' })],
  ['an unexpected reply', async () => {
    for (let i = 0; i < 3; i++) { await reply('/status?ticker=A', null); await pass(2) }
  }],
  ['no connection', async () => {
    for (let i = 0; i < 3; i++) { await fail('/status?ticker=A'); await pass(2) }
  }],
  ['silence', () => pass(30)],
]) {
  test(`a ticker without a model still says so when its training status is ${name}`, async () => {
    await openUntrained()
    await answerStatus()
    assert.deepEqual(screen(), UNTRAINED)
    assertQuiet()
  })
}

test('a first training is found although the first question about it gets lost', async () => {
  await openUntrained()
  await fail('/status?ticker=A')
  await pass(2)
  await reply('/status?ticker=A', running(30))
  assert.deepEqual(screen(), A_TRAINING)
})

test('a first training that ends just after the page asked for its results shows them', async () => {
  await openUntrained()
  await reply('/status?ticker=A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.deepEqual(screen(), A_SHOWN)
  assertQuiet()
})

test('a finished training whose model cannot be read is asked for once more, not for ever', async () => {
  await openUntrained()
  await reply('/status?ticker=A', { status: 'complete' })
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.deepEqual(screen(), UNTRAINED)
  assertQuiet()
})

test('a late training status for A does not replace B', async () => {
  await openUntrained()
  const late = pending('/status?ticker=A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await answer(late, running(30))
  assert.deepEqual(screen(), B_SHOWN)
  assertQuiet()
})

test('a late training status does not disturb a training started here meanwhile', async () => {
  await openUntrained()
  const late = pending('/status?ticker=A')
  await startTraining('A')
  await answer(late, running(90))
  assert.equal(values[2], 0)
  await pollAll({ A: running(5) }) // one poll at a time
  assert.equal(values[2], 5)
})

test('a training started elsewhere after one here failed is followed without the old message', async () => {
  await trainBoth()
  await pollAll({ A: { status: 'error', error_message: 'boom' }, B: running(10) })
  await joinTraining()
  assert.deepEqual(screen(), A_TRAINING)
})

test('a training started elsewhere is not followed after leaving the page', async () => {
  await openUntrained()
  const late = pending('/status?ticker=A')
  leave()
  await answer(late, running(30))
  assertQuiet()
})

test('a slow answer about a training started elsewhere still counts after one here failed', async () => {
  await startTraining('A')
  await poll('A', { status: 'error', error_message: 'boom' })
  await openUntrained()
  await pass(20)
  await reply('/status?ticker=A', running(30))
  assert.deepEqual(screen(), A_TRAINING)
})

for (const [what, act, left] of [
  ['another load', () => api.loadTicker('A'), ['/predict?ticker=A']],
  ['another ticker', () => api.loadTicker('B'), ['/predict?ticker=B']],
  ['Train Model', () => api.trainTicker('A'), ['/train?ticker=A']],
  ['leaving the page', () => leave(), []],
]) {
  test(`an unanswered question about a training elsewhere is dropped by ${what}`, async () => {
    await openUntrained()
    act()
    await settle()
    assert.deepEqual(requests.map((r) => r.path), left)
  })
}

// ── A new training of a ticker that has a model ──────────────────────────────

const retraining = () => values[6]
/** Open A, which has a model, while another tab or this page before a reload trains it again. */
async function joinRetraining(progress = 30) {
  api.loadTicker('A')
  await reply('/predict?ticker=A', { ...scores('A', 7), training_progress: progress })
}

test('a retrain that this page did not start is shown beside the earlier results and followed to the new ones', async () => {
  await joinRetraining()
  assert.deepEqual(screen(), A_SHOWN)
  assert.equal(values[0].test_rmse, 7)
  assert.equal(retraining(), true)
  assert.equal(values[2], 30)
  await pollAll({ A: running(40) })
  assert.equal(values[2], 40)
  await pollAll({ A: { status: 'complete' } })
  assert.equal(retraining(), false)
  await reply('/predict?ticker=A', scores('A', 8))
  assert.deepEqual(screen(), A_SHOWN)
  assert.equal(values[0].test_rmse, 8)
  assert.equal(retraining(), false)
  assert.equal(fetch.mock.calls.some(({ arguments: [url] }) => url.includes('/train')), false)
  assertQuiet()
})

for (const [name, finish, apiError] of [
  ['fails', () => poll('A', { status: 'error', error_message: 'boom' }), 'Training failed: boom'],
  ['is interrupted', () => poll('A', { status: 'idle' }), 'Training was interrupted. The backend may have restarted.'],
  ['loses its connection', async () => { for (let i = 0; i < 3; i++) await failPoll('A') }, LOST.apiError],
]) {
  test(`a retrain that this page did not start and that ${name} says so beside the earlier results`, async () => {
    await joinRetraining()
    await finish()
    assert.deepEqual(screen(), { ...A_SHOWN, apiError })
    assert.equal(values[0].test_rmse, 7)
    assert.equal(retraining(), false)
    assertQuiet()
  })
}

test('going back to a ticker during its retrain shows its progress, and only there', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A', 7))
  await startTraining('A')
  await poll('A', running(50))
  assert.equal(retraining(), false) // the page shows nothing but the training
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  assert.equal(retraining(), false)
  await poll('A', running(60))
  assert.equal(values[2], 0)
  await joinRetraining(55)
  assert.deepEqual(screen(), A_SHOWN)
  assert.equal(retraining(), true)
  assert.equal(values[2], 60) // what this page heard last
  await pollAll({ A: running(70) }) // one poll at a time
  assert.equal(values[2], 70)
  api.loadTicker('B')
  assert.equal(retraining(), false)
})

test('a retrain found running again after its connection was lost is followed without the old message', async () => {
  await startTraining('A')
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  for (let i = 0; i < 3; i++) await failPoll('A')
  await joinRetraining()
  assert.deepEqual(screen(), A_SHOWN)
  assert.equal(retraining(), true)
})

test('training a ticker whose retrain is shown beside its results shows only the training', async () => {
  await joinRetraining()
  await startTraining('A')
  assert.deepEqual(screen(), A_TRAINING)
  assert.equal(retraining(), false)
  await pollAll({ A: running(40) })
  assert.equal(values[2], 40)
})

// ── A backend that never answers ─────────────────────────────────────────────

const TOO_SLOW = 'The backend took too long to answer. Try again, or restart it.'

test('a load that is never answered ends with an error after three minutes', async () => {
  const load = api.loadTicker('A')
  await pass(179)
  assert.equal(screen().status, 'loading')
  await pass(1)
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: TOO_SLOW, currentTicker: 'A' })
  assert.equal(await load, false)
  api.loadTicker('A')
  await reply('/predict?ticker=A', scores('A'))
  await pass(600)
  assert.deepEqual(screen(), A_SHOWN)
})

test('a load answered only with headers ends with an error too', async () => {
  api.loadTicker('A')
  const { signal } = globalThis.fetch.mock.calls.at(-1).arguments[1]
  pending('/predict?ticker=A').resolve({ ok: true, status: 200, json: () => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('body aborted', 'AbortError')))
  }) })
  await settle()
  await pass(180)
  assert.equal(screen().apiError, TOO_SLOW)
})

test('a load of A that runs out of time does not replace B', async () => {
  api.loadTicker('A')
  await pass(10)
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B'))
  await pass(180)
  assert.deepEqual(screen(), B_SHOWN)
})

test('a /train request that is never answered is asked about, then ends with an error', async () => {
  api.trainTicker('A')
  await pass(29)
  assert.deepEqual(requests.map((r) => r.path), ['/train?ticker=A'])
  await pass(1)
  assert.deepEqual(requests.map((r) => r.path), ['/status?ticker=A'])
  assert.deepEqual(screen(), A_TRAINING)
  await pass(30)
  assert.deepEqual(screen(), { shown: null, status: 'error', apiError: TOO_SLOW, currentTicker: 'A' })
  assertQuiet()
})

test('a training whose backend stops answering ends with an error', async () => {
  await startTraining('A')
  for (let i = 0; i < 45; i++) await pass(2)
  assert.deepEqual(screen(), A_TRAINING)
  for (let i = 0; i < 5; i++) await pass(2)
  assert.deepEqual(screen(), LOST)
  for (let i = 0; i < 20; i++) await pass(2)
  assert.deepEqual(requests, [])
})

test('one long silence, longer than a status request may take, does not end a training', async () => {
  await startTraining('A')
  for (let i = 0; i < 25; i++) await pass(2) // 50 seconds
  while (waiting('A')) await reply('/status?ticker=A', running(70))
  assert.deepEqual(screen(), A_TRAINING)
  await poll('A', { status: 'complete' })
  await reply('/predict?ticker=A', scores('A'))
  assert.equal(screen().shown, 'A')
})

const waiting = (ticker) => requests.filter((r) => r.path === `/status?ticker=${ticker}`).length

for (const tickers of [['A'], ['A', 'B']]) {
  test(`a silent backend has at most two status requests waiting for each of ${tickers.length} trainings`, async () => {
    for (const ticker of tickers) await startTraining(ticker)
    const most = tickers.map(() => 0)
    for (let i = 0; i < 45; i++) {
      await pass(2)
      tickers.forEach((ticker, t) => { most[t] = Math.max(most[t], waiting(ticker)) })
    }
    assert.deepEqual(most, tickers.map(() => 2))
    assert.equal(screen().status, 'training')
    for (let i = 0; i < 5; i++) await pass(2)
    assert.deepEqual(screen(), { ...LOST, currentTicker: tickers.at(-1) })
    assertQuiet()
  })

  test(`progress goes on when the backend answers again after a silence, for each of ${tickers.length} trainings`, async () => {
    for (const ticker of tickers) await startTraining(ticker)
    for (let i = 0; i < 25; i++) await pass(2) // 50 seconds
    for (const ticker of tickers) while (waiting(ticker)) await reply(`/status?ticker=${ticker}`, running(70))
    assert.equal(values[2], 70)
    await pollAll(Object.fromEntries(tickers.map((ticker) => [ticker, running(80)])))
    assert.equal(values[2], 80)
    assert.equal(screen().status, 'training')
  })
}

test('a silence whose requests are never answered delays the progress, but does not end it', async () => {
  await startTraining('A')
  for (let i = 0; i < 25; i++) await pass(2)
  const lost = requests.splice(0) // never answered, so they run out of time
  assert.equal(lost.length, 2)
  for (let i = 0; i < 15 && !waiting('A'); i++) await pass(2)
  await reply('/status?ticker=A', running(70))
  assert.equal(values[2], 70)
  assert.deepEqual(screen(), A_TRAINING)
})

// ── Replies that make no sense ───────────────────────────────────────────────

const NOT_READABLE = { shown: null, status: 'error', apiError: 'Could not load this ticker', currentTicker: 'A' }

for (const body of [null, {}, [], { status: 'training' }]) {
  test(`a load answered with ${JSON.stringify(body)} is an error, not results`, async () => {
    const load = api.loadTicker('A')
    await reply('/predict?ticker=A', body)
    assert.deepEqual(screen(), NOT_READABLE)
    assert.equal(await load, false)
    assertQuiet()
  })
}

// FastAPI's own errors give a list, which cannot be drawn as text
const LIST = [{ loc: ['query', 'ticker'], msg: 'Field required' }]

test('an error that is not text is replaced by a message that is', async () => {
  api.loadTicker('A')
  await reply('/predict?ticker=A', { detail: LIST }, 422)
  assert.deepEqual(screen(), NOT_READABLE)
  api.trainTicker('A')
  await reply('/train?ticker=A', { detail: LIST }, 422)
  assert.equal(screen().apiError, 'Could not start training')
  await startTraining('A')
  await poll('A', { status: 'error', error_message: LIST })
  assert.equal(screen().apiError, 'Training failed')
  api.trainTicker('A')
  await fail('/train?ticker=A')
  await reply('/status?ticker=A', { status: 'error', error_message: LIST })
  assert.match(screen().apiError, /latest training of A failed: no reason given$/)
})

// ── Leaving the page ─────────────────────────────────────────────────────────

const leave = () => cleanups.forEach((cleanup) => cleanup?.())

test('leaving the page stops following every training', async () => {
  await trainBoth()
  leave()
  assertQuiet()
})

test('an answer to /train after leaving the page starts no polling', async () => {
  api.trainTicker('A')
  leave()
  await reply('/train?ticker=A', { status: 'started' })
  assertQuiet()
})

test('a lost answer to /train is not asked about after leaving the page', async () => {
  api.trainTicker('A')
  api.trainTicker('B')
  await fail('/train?ticker=B')
  await fail('/status?ticker=B')
  leave()
  await fail('/train?ticker=A')
  await pass(2)
  assertQuiet()
})

// ── Checking recent tickers after a reload ───────────────────────────────────

const IDLE = { shown: null, status: 'idle', apiError: null, currentTicker: null }

/** Starts the checks and lets their requests be sent. */
function checkTraining(tickers) {
  api.checkTraining(tickers)
  mock.timers.tick(1)
}

for (const [name, end, after] of [
  ['the page is left', () => leave(), false],
  ['a training of it is started', () => { api.trainTicker('A') }, true],
]) {
  test(`a ticker counts as training before its check is sent, which never happens if ${name}`, () => {
    api.checkTraining(['A'])
    assert.equal(api.isTraining('A'), true)
    assert.deepEqual(requests, [])
    end()
    assert.equal(api.isTraining('A'), after)
    mock.timers.tick(1)
    assert.equal(requests.some((r) => r.path === '/status?ticker=A'), false)
  })
}

test('checkTraining restores isTraining for a recent ticker without calling /predict or /train, and stops when it completes', async () => {
  checkTraining(['A', 'B'])
  assert.deepEqual(requests.map((r) => r.path).sort(), ['/status?ticker=A', '/status?ticker=B'])
  await reply('/status?ticker=A', running(40))
  await reply('/status?ticker=B', { status: 'idle', progress: 0 })
  assert.equal(api.isTraining('A'), true)
  assert.equal(api.isTraining('B'), false)
  assert.deepEqual(screen(), IDLE)
  await pollAll({ A: running(60) })
  assert.deepEqual(screen(), IDLE)
  assert.equal(api.isTraining('A'), true)
  await pollAll({ A: { status: 'complete' } })
  assert.equal(api.isTraining('A'), false)
  assert.deepEqual(screen(), IDLE)
  assert.equal(fetch.mock.calls.some(({ arguments: [url] }) => /\/(predict|train)/.test(url)), false)
  assertQuiet()
})

for (const [name, answerCheck] of [
  ['idle', () => reply('/status?ticker=A', { status: 'idle', progress: 0 })],
  ['complete', () => reply('/status?ticker=A', { status: 'complete', progress: 100 })],
  ['error', () => reply('/status?ticker=A', { status: 'error', error_message: 'old failure' })],
  ['network failure', () => fail('/status?ticker=A')],
  ['server error', () => reply('/status?ticker=A', { detail: 'Internal Server Error' }, 500)],
  ['unexpected reply', () => reply('/status?ticker=A', null)],
]) {
  test(`checkTraining does not retry, poll, or show an error when /status is ${name}`, async () => {
    checkTraining(['A'])
    await answerCheck()
    assert.equal(api.isTraining('A'), false)
    assert.deepEqual(screen(), IDLE)
    assertQuiet()
  })
}

test('checkTraining deduplicates tickers and skips ones already followed or checked', async () => {
  checkTraining(['A', 'A', 'B'])
  checkTraining(['A', 'B'])
  assert.deepEqual(requests.map((r) => r.path).sort(), ['/status?ticker=A', '/status?ticker=B'])
  await reply('/status?ticker=A', running(20))
  await reply('/status?ticker=B', { status: 'idle', progress: 0 })
  checkTraining(['A'])
  assert.deepEqual(requests, [])
})

test('reopening a ticker found training by checkTraining reuses its live progress', async () => {
  checkTraining(['A', 'B'])
  await reply('/status?ticker=A', running(35))
  await reply('/status?ticker=B', running(55))
  api.loadTicker('A')
  await reply('/predict?ticker=A', { status: 'untrained' })
  assert.deepEqual(screen(), A_TRAINING)
  assert.equal(values[2], 35)
  api.loadTicker('B')
  await reply('/predict?ticker=B', scores('B', 7))
  assert.deepEqual(screen(), B_SHOWN)
  assert.equal(retraining(), true)
  assert.equal(values[2], 55)
  await pollAll({ A: running(45), B: running(65) })
  assert.equal(values[2], 65)
})

for (const [name, finish, apiError] of [
  ['fails', () => poll('A', { status: 'error', error_message: 'boom' }), 'Training failed: boom'],
  ['is interrupted', () => poll('A', { status: 'idle' }), 'Training was interrupted. The backend may have restarted.'],
  ['loses its connection', async () => { for (let i = 0; i < 3; i++) await failPoll('A') }, LOST.apiError],
]) {
  test(`a training found by checkTraining that ${name} while idle stops protection and says so when opened`, async () => {
    checkTraining(['A'])
    await reply('/status?ticker=A', running(20))
    assert.equal(api.isTraining('A'), true)
    await finish()
    assert.equal(api.isTraining('A'), false)
    assert.deepEqual(screen(), IDLE)
    api.loadTicker('A')
    await reply('/predict?ticker=A', { status: 'untrained' })
    assert.deepEqual(screen(), { shown: null, status: 'untrained', apiError, currentTicker: 'A' })
  })
}

test('a checkTraining reply in flight is dropped when trainTicker starts the same ticker', async () => {
  checkTraining(['A'])
  const stale = pending('/status?ticker=A')
  await startTraining('A')
  await answer(stale, running(90))
  assert.equal(values[2], 0)
  await pollAll({ A: running(10) })
  assert.equal(values[2], 10)
})

test('leaving the page aborts in-flight checkTraining requests and stops polling', async () => {
  checkTraining(['A', 'B'])
  await reply('/status?ticker=A', running(30))
  leave()
  assert.equal(api.isTraining('A'), false)
  assertQuiet()
})

for (const [name, settleCheck] of [
  ['says idle', () => reply('/status?ticker=A', { status: 'idle', progress: 0 })],
  ['says complete', () => reply('/status?ticker=A', { status: 'complete', progress: 100 })],
  ['fails', () => fail('/status?ticker=A')],
  ['takes too long', () => pass(30)],
  ['is ended by leaving the page', leave],
]) {
  test(`a ticker counts as training while its reload check waits, until that ${name}`, async () => {
    checkTraining(['A'])
    assert.equal(api.isTraining('A'), true)
    assert.equal(api.isTraining('B'), false)
    await settleCheck()
    await settle()
    assert.equal(api.isTraining('A'), false)
    assertQuiet()
  })
}

for (const [name, results] of [
  ['first training', { status: 'untrained' }],
  ['retraining', scores('A', 5)],
]) {
  test(`a late reload check does not bring back a ${name} that /predict found and that has ended`, async () => {
    checkTraining(['A'])
    const stale = pending('/status?ticker=A')
    api.loadTicker('A')
    await reply('/predict?ticker=A', { ...results, training_progress: 80 })
    assert.equal(api.isTraining('A'), true)
    await poll('A', { status: 'complete' })
    await reply('/predict?ticker=A', scores('A'))
    await answer(stale, running(70))
    assert.equal(api.isTraining('A'), false)
    assert.deepEqual(screen(), { ...B_SHOWN, shown: 'A', currentTicker: 'A' })
    assertQuiet()
  })
}

for (const [name, results, answerQuestion] of [
  ['results without a training', scores('A')],
  ['no model and no training', { status: 'untrained' }, () => reply('/status?ticker=A', { status: 'idle' })],
]) {
  test(`a late reload check does not start polling after /predict found ${name}`, async () => {
    checkTraining(['A'])
    const stale = pending('/status?ticker=A')
    api.loadTicker('A')
    await reply('/predict?ticker=A', results)
    await answerQuestion?.()
    const shown = screen()
    await answer(stale, running(70))
    assert.equal(api.isTraining('A'), false)
    assert.deepEqual(screen(), shown)
    assertQuiet()
  })
}

test('a reload check still counts when opening its ticker fails', async () => {
  checkTraining(['A'])
  api.loadTicker('A')
  await fail('/predict?ticker=A')
  assert.equal(api.isTraining('A'), true)
  await reply('/status?ticker=A', running(20))
  assert.equal(api.isTraining('A'), true)
  await pollAll({ A: running(30) })
})
