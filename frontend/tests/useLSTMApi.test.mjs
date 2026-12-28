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
  pending(path).resolve({ ok: status >= 200 && status < 300, status, json: async () => body })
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
  mock.timers.tick(60000)
  assert.deepEqual(requests.map((r) => r.path), [])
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
  await fail('/train?ticker=A')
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
  mock.timers.tick(6000)
  const polls = [1, 2, 3].map(() => pending('/status?ticker=A'))
  for (const slow of polls.reverse()) slow.reject(new Error('network'))
  await settle()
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
  'cannot reach the backend': [() => fail('/train?ticker=A'), 'Cannot reach backend. Is it running on port 8000?'],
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
  await fail('/train?ticker=B')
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
  await fail('/train?ticker=A')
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
  ['lost', () => fail('/train?ticker=A')],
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
  ['lost', () => fail('/train?ticker=A'), OFFLINE],
]) {
  test(`a train request ${name} after its ticker was loaded again is reported beside those results`, async () => {
    await reloadBeforeTrainReply()
    await reply('/predict?ticker=A', scores('A', 8))
    await refuse()
    assert.deepEqual(screen(), { ...A_SHOWN, apiError: `The training request failed. ${reason}` })
    assert.equal(values[0].test_rmse, 8)
  })
}
