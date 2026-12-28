// Presses the real page's buttons to check which ticker each one sends to the backend.
// Uses tiny stand-ins for React's state functions and for fetch, so no browser is needed.
import { after, before, beforeEach, afterEach, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

// Hooks keep their values per component, by the order they are called in
const reactStub = `
  const slots = new Map()
  let name, index
  export const reset = () => slots.clear()
  export const enter = (component) => { name = component; index = 0 }
  const slot = (create) => {
    const key = name + ':' + index++
    if (!slots.has(key)) slots.set(key, create())
    return [slots.get(key), key]
  }
  export const useState = (initial) => {
    const [value, key] = slot(() => (typeof initial === 'function' ? initial() : initial))
    return [value, (next) => slots.set(key, typeof next === 'function' ? next(slots.get(key)) : next)]
  }
  export const useRef = (current) => slot(() => ({ current }))[0]
  export const useCallback = (fn) => fn
  export const useEffect = () => {}
`

let vite, react, DashboardPage, requests, untrained, offline, trainError

before(async () => {
  vite = await createServer({
    // No file watcher: it would use, and disturb, the made-up clock
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom', logLevel: 'error', cacheDir: 'node_modules/.vite-test/trainTarget', optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'react-stub',
      enforce: 'pre',
      transform: (code, id) => (id.includes('/src/') ? code.replace("from 'react'", "from '/react-stub.js'") : null),
      resolveId: (id) => (id === '/react-stub.js' ? id : null),
      load: (id) => (id === '/react-stub.js' ? reactStub : null),
    }],
  })
  react = await vite.ssrLoadModule('/react-stub.js')
  DashboardPage = (await vite.ssrLoadModule('/src/pages/DashboardPage.jsx')).default
})
after(() => vite?.close())

beforeEach(() => {
  react.reset()
  requests = []
  untrained = offline = false
  trainError = null
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  globalThis.window = {} // no Notification support
  const watchlist = JSON.stringify({ pinned: ['CHIP', 'OTHER'], recents: [] })
  globalThis.localStorage = { getItem: () => watchlist, setItem() {} }
  mock.method(globalThis, 'fetch', async (url) => {
    const { pathname, searchParams } = new URL(url)
    requests.push(`${pathname} ${searchParams.get('ticker')}`)
    if (offline) throw new TypeError('Failed to fetch')
    if (pathname === '/train' && trainError) return Response.json({ detail: trainError }, { status: 409 })
    if (pathname === '/predict' && !untrained) {
      return Response.json({ status: 'complete', actual: [10], last_known_close: 10 })
    }
    return Response.json({ status: pathname === '/predict' ? 'untrained' : pathname === '/status' ? (untrained ? 'idle' : 'complete') : 'started' })
  })
})
afterEach(() => {
  mock.timers.reset()
  mock.restoreAll()
  delete globalThis.window
  delete globalThis.localStorage
})

/** Every host element on the page now, with the ticker bar and watchlist drawn for real. */
function page() {
  const found = []
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node?.type) return
    if (typeof node.type === 'string') {
      found.push(node)
      walk(node.props.children)
    } else if (typeof node.type === 'symbol') {
      walk(node.props.children)
    } else if (['TickerBar', 'TickerList'].includes(node.type.name)) {
      react.enter(node.type.name)
      walk(node.type(node.props))
    }
  }
  react.enter('DashboardPage')
  walk(DashboardPage())
  return found
}
const text = (node) => (Array.isArray(node) ? node.map(text).join('')
  : node?.props ? text(node.props.children) : ['string', 'number'].includes(typeof node) ? String(node) : '')
const pageText = () => page().filter((el) => el.type === 'p').map(text).join('\n')
const box = () => page().find((el) => el.type === 'input').props
const button = (label) => page().find((el) => el.type === 'button' && text(el) === label)?.props
const settle = () => new Promise((resolve) => setImmediate(resolve))

function type(value) {
  assert.ok(!box().disabled, 'the box is disabled')
  box().onChange({ target: { value } })
}
/** Presses a button like a user would: a disabled one does nothing. */
async function press(label) {
  const props = button(label)
  assert.ok(props, `there is no ${label} button`)
  if (props.disabled) return
  if (props.type === 'submit') await submit()
  else props.onClick()
  for (let i = 0; i < 5; i++) await settle()
}
async function submit() {
  page().find((el) => el.type === 'form').props.onSubmit({ preventDefault() {} })
  for (let i = 0; i < 5; i++) await settle()
}
/** Lets the page ask twice more what became of a training request that got no answer. */
async function giveUp() {
  for (let i = 0; i < 2; i++) {
    mock.timers.tick(2000)
    for (let j = 0; j < 5; j++) await settle()
  }
}
const trained = () => requests.filter((r) => r.startsWith('/train'))

for (const typed of ['', 'typed']) {
  test(`Retrain trains the ticker shown after opening its chip with "${typed}" in the box`, async () => {
    type(typed)
    await press('CHIP')
    await press('Retrain')
    assert.deepEqual(trained(), ['/train CHIP'])
  })

  test(`Train Model trains the untrained ticker opened from its chip with "${typed}" in the box`, async () => {
    untrained = true
    type(typed)
    await press('CHIP')
    assert.equal(box().value, 'CHIP')
    await press('Train Model')
    assert.deepEqual(trained(), ['/train CHIP'])
  })
}

test('Retrain ignores a ticker typed but not loaded, and keeps the text', async () => {
  type('loaded')
  await press('Load')
  type('next')
  await press('Retrain')
  assert.deepEqual(trained(), ['/train LOADED'])
  assert.equal(box().value, 'next')
  mock.timers.tick(2000) // the training finishes and its results load
  for (let i = 0; i < 10; i++) await settle()
  assert.equal(requests.at(-1), '/predict LOADED')
  assert.equal(box().value, 'next')
})

test('pressing the chip of the ticker already shown selects it for Train Model again', async () => {
  untrained = true
  await press('CHIP')
  type('typed')
  await press('CHIP')
  await press('Train Model')
  assert.deepEqual(trained(), ['/train CHIP'])
})

for (const [how, load] of [['Load', () => press('Load')], ['Enter', submit]]) {
  test(`a ticker typed after opening a chip still loads with ${how}`, async () => {
    await press('CHIP')
    type(' typed ')
    await load()
    assert.deepEqual(requests, ['/predict CHIP', '/predict TYPED'])
    await press('Retrain')
    assert.deepEqual(trained(), ['/train TYPED'])
  })
}

test('a ticker typed after opening a chip still trains with Train Model', async () => {
  untrained = true
  await press('CHIP')
  type('typed')
  assert.match(pageText(), /Train Model will train TYPED, not CHIP/)
  await press('Train Model')
  assert.deepEqual(trained(), ['/train TYPED'])
})

test('opening chips, loading and typing never train', async () => {
  for (untrained of [false, true]) {
    await press('CHIP')
    type('typed')
    await press('Load')
    await press('OTHER')
    type('')
    await submit()
  }
  assert.equal(requests.filter((r) => r.startsWith('/predict')).length, 6)
  assert.equal(requests.length, 9) // each of the 3 without a model asks once for its status
  assert.deepEqual(trained(), [])
})

test('after Retrain fails, a retry trains the same ticker', async () => {
  await press('CHIP')
  type('')
  trainError = 'Already training'
  await press('Retrain')
  assert.match(pageText(), /Already training/)
  assert.equal(box().value, 'CHIP')
  assert.doesNotMatch(pageText(), /will train/)
  await press('Train Model')
  assert.deepEqual(trained(), ['/train CHIP', '/train CHIP'])
})

test('after Retrain fails with another ticker in the box, the page says which one a retry trains', async () => {
  await press('CHIP')
  type('typed')
  trainError = 'Already training'
  await press('Retrain')
  assert.equal(box().value, 'typed')
  assert.match(pageText(), /Train Model will train TYPED, not CHIP/)
  await press('Train Model')
  assert.deepEqual(trained(), ['/train CHIP', '/train TYPED'])
})

test('a chip that fails to load is the ticker that Load and Train Model retry', async () => {
  type('typed')
  offline = true
  await press('CHIP')
  assert.equal(box().value, 'CHIP')
  assert.doesNotMatch(pageText(), /will train/)
  await press('Load')
  await press('Train Model')
  assert.deepEqual(requests, ['/predict CHIP', '/predict CHIP', '/train CHIP', '/status CHIP'])
})

for (const label of ['Retrain', 'Train Model']) {
  test(`after ${label} cannot reach the backend, the same training can be tried again`, async () => {
    untrained = label === 'Train Model'
    await press('CHIP')
    type(label === 'Retrain' ? '' : 'chip')
    offline = true
    await press(label)
    await giveUp()
    assert.match(pageText(), /Cannot reach backend/)
    assert.match(pageText(), /Stock Forecast: CHIP/)
    offline = false
    await press('Train Model')
    assert.deepEqual(trained(), ['/train CHIP', '/train CHIP'])
  })
}

test('while a training runs, nothing in the ticker bar sends another request', async () => {
  await press('CHIP')
  await press('Retrain')
  requests = []
  await press('Load')
  await press('Train Model')
  await submit() // Enter in the ticker box
  assert.deepEqual(requests, [])
})
