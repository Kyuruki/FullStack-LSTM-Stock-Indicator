// Draws the real dashboard in an installed Chrome or Edge (headless) with made-up API
// replies, and checks that its text can be read over the animated lines, that nothing
// overlaps or jumps when training starts and ends, what a screen reader is told, where the
// keyboard focus goes, how easy the ticker chips are to tap, and what the watchlist keeps.
// Run from frontend/: node --test tests/readable.test.mjs
// Set CHROME_PATH if the browser is not in a standard location.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const BROWSERS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]

let server, browser, socket, profile, url
let nextId = 0
const pending = new Map()

function send(method, params = {}, sessionId) {
  const id = ++nextId
  socket.send(JSON.stringify({ id, method, params, sessionId }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

before(async () => {
  const executable = BROWSERS.find((path) => path && existsSync(path))
  assert.ok(executable, 'No Chrome or Edge found; set CHROME_PATH')

  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    logLevel: 'error', cacheDir: 'node_modules/.vite-test/readable',
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  url = `http://127.0.0.1:${server.httpServer.address().port}/`

  profile = mkdtempSync(join(tmpdir(), 'readable-test-'))
  browser = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // stay offline
    'about:blank',
  ])
  const endpoint = await new Promise((resolve, reject) => {
    let output = ''
    browser.on('error', reject)
    browser.on('exit', () => reject(new Error(`browser exited: ${output}`)))
    browser.stderr.on('data', (chunk) => {
      output += chunk
      const match = output.match(/DevTools listening on (\S+)/)
      if (match) resolve(match[1])
    })
  })
  socket = new WebSocket(endpoint)
  await once(socket, 'open')
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data)
    if (!pending.has(id)) return
    const { resolve, reject } = pending.get(id)
    pending.delete(id)
    error ? reject(new Error(error.message)) : resolve(result)
  })
}, { timeout: 60000 })

after(async () => {
  if (socket?.readyState === WebSocket.OPEN) {
    const exited = once(browser, 'exit')
    send('Browser.close').catch(() => {})
    await exited
  } else {
    browser?.kill()
  }
  await server?.close()
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

const OFFLINE = 'Cannot reach backend. Is it running on port 8000?'
const PREDICTION = {
  status: 'complete',
  dates: ['2024-01-02', '2024-01-03', '2024-01-04'],
  actual: [10, 11, 12], predicted: [10.5, 11.5, 11], error: [0.5, 0.5, 1],
  train_rmse: 1, test_rmse: 1, baseline_rmse: 2, evaluation: { scaler_fit: 'training_only' },
  last_known_date: '2024-01-05', last_known_close: 12,
  forecast_dates: ['2024-01-08', '2024-01-09'], forecast: [12.5, 13],
}

// Runs in the page before the app. `backend` says how each made-up reply behaves.
// Without a `watchlist`, the page keeps the one that is stored.
function instrument(theme, prediction, watchlist) {
  localStorage.setItem('theme', theme)
  if (watchlist) localStorage.setItem('watchlist', JSON.stringify(watchlist))
  window.backend = { predict: prediction, offline: false, status: 'training', hold: false, holdTrain: false, refuseTrain: false }
  window.requests = []
  const trained = new Set() // only these have a training to tell about
  window.fetch = async (address) => {
    const { pathname: path, searchParams } = new URL(address)
    if (path !== '/status') window.requests.push(`${path} ${searchParams.get('ticker')}`)
    while (window.backend.hold && path === '/predict') await new Promise((r) => setTimeout(r, 20))
    while (window.backend.holdTrain && path === '/train') await new Promise((r) => setTimeout(r, 20))
    if (window.backend.offline) throw new TypeError('Failed to fetch')
    if (window.backend.refuseTrain && path === '/train') {
      return new Response(JSON.stringify({ detail: 'Invalid ticker format' }), { status: 400 })
    }
    if (path === '/train') trained.add(searchParams.get('ticker'))
    return new Response(JSON.stringify(path === '/predict' ? window.backend.predict
      : path === '/status' ? !trained.has(searchParams.get('ticker')) && !window.backend.trainedElsewhere ? { status: 'idle', progress: 0 } : { status: window.backend.status, progress: 40 } : { status: 'started' }))
  }
}

/**
 * Opens the dashboard at `width` and returns what is needed to use and look at it.
 * With `firstTab`, it is a second tab beside that one, with the same stored data.
 */
async function open(t, width, theme = 'dark', watchlist = { pinned: ['AAPL'], recents: ['NVDA'] }, firstTab) {
  const { browserContextId } = firstTab ?? await send('Target.createBrowserContext')
  if (!firstTab) t.after(() => send('Target.disposeBrowserContext', { browserContextId }))
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const page = (method, params) => send(method, params, sessionId)
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await page('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description)
    return result.value
  }
  const waitFor = async (expression, message) => {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.fail(message)
  }
  await page('Emulation.setDeviceMetricsOverride', { width, height: 1700, deviceScaleFactor: 1, mobile: true })
  await page('Page.enable')
  await page('Page.addScriptToEvaluateOnNewDocument', {
    source: `(${instrument})(${JSON.stringify(theme)}, ${JSON.stringify(PREDICTION)}, ${JSON.stringify(watchlist)})`,
  })
  await page('Page.navigate', { url })
  await waitFor(`!!document.querySelector('main input')`, 'app did not load')
  await evaluate(`Promise.all(document.querySelector('main').getAnimations().map((a) => a.finished)).then(() => true)`)

  const button = (label) => `[...document.querySelectorAll('main button')].find((b) => b.textContent === '${label}' && !b.disabled)`
  const press = async (label) => {
    await waitFor(`!!${button(label)}`, `no ${label} button to press`)
    await evaluate(`${button(label)}.click()`)
  }
  const type = async (text) => {
    await evaluate(`document.querySelector('main input').focus()`)
    await evaluate(`document.querySelector('main input').select()`)
    await page('Input.insertText', { text })
  }
  // A real key press. More `presses` are the repeats sent while the key is held down.
  const enter = async (presses = 1) => {
    await page('Emulation.setFocusEmulationEnabled', { enabled: true }) // other tests have pages open too
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    for (let i = 0; i < presses; i++) {
      await page('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', autoRepeat: i > 0, ...key })
      await new Promise((r) => setTimeout(r, 50))
    }
    await page('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
  }
  const shows = (text) => waitFor(`document.querySelector('main').innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`, `the page does not show "${text}"`)
  const backend = (changes) => evaluate(`void Object.assign(window.backend, ${JSON.stringify(changes)})`)
  return { page, evaluate, waitFor, press, type, enter, shows, backend, browserContextId }
}

// Each screen the dashboard can show, and how a person gets there
const SCREENS = {
  start: async () => {},
  untrained: async ({ backend, press, shows }) => {
    await backend({ predict: { status: 'untrained' } })
    await press('AAPL')
    await shows('No model found')
  },
  training: async ({ backend, press, shows }) => {
    await SCREENS.untrained({ backend, press, shows })
    await press('Train Model')
    await shows('400 / 1000')
  },
  'a failed load with another ticker typed': async ({ backend, press, shows, type }) => {
    await backend({ offline: true })
    await press('AAPL')
    await shows(OFFLINE)
    await type('tsla')
    await shows('will train TSLA')
  },
  results: async ({ press, shows }) => {
    await press('AAPL')
    await shows('7-Day Forecast')
  },
  'results from a day that may not be over': async ({ backend, press, shows }) => {
    await backend({ predict: { ...PREDICTION, last_day_may_be_open: true } })
    await press('AAPL')
    await shows('The last price is from 2024-01-05')
  },
  'a failed retrain': async ({ backend, press, shows }) => {
    await SCREENS.results({ press, shows })
    await backend({ status: 'error' })
    await press('Retrain')
    await shows('Training failed')
    await shows('7-Day Forecast')
  },
}

// Fills the animated background with magenta, as if there were a line everywhere.
const FLOOD = `(() => {
  const canvas = document.querySelector('canvas[style*="fixed"]')
  const ctx = canvas.getContext('2d')
  ctx.stroke = ctx.fillRect = () => {}
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  canvas.style.background = '#ff00ff'
  document.querySelectorAll('main input').forEach((i) => i.blur())
  return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))
})()`

// Texts, boxes and buttons with magenta behind them, and how much is magenta overall
async function readFlood(png) {
  const image = new Image()
  image.src = `data:image/png;base64,${png}`
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(image, 0, 0)
  const flooded = (x, y, w, h) => {
    const { data } = ctx.getImageData(x, y, w, h)
    let count = 0
    for (let i = 0; i < data.length; i += 4) if (Math.min(data[i], data[i + 2]) - data[i + 1] > 100) count++
    return count
  }
  const things = [...document.querySelectorAll('main input, main button')]
    .map((el) => [el.value || el.placeholder || el.textContent, el.getBoundingClientRect()])
  const walker = document.createTreeWalker(document.querySelector('main'), NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    if (!walker.currentNode.data.trim() || walker.currentNode.parentElement.closest('table')) continue
    const range = document.createRange()
    range.selectNodeContents(walker.currentNode)
    for (const rect of range.getClientRects()) things.push([walker.currentNode.data, rect])
  }
  // Whole pixels only: one that a box covers partly also shows what is beside the box
  const behind = (r) => {
    const x = Math.ceil(r.left), y = Math.ceil(r.top)
    const width = Math.floor(r.right) - x, height = Math.floor(r.bottom) - y
    return width > 0 && height > 0 && flooded(x, y, width, height) > 0
  }
  const covered = things
    .filter(([, r]) => behind(r))
    .map(([text]) => text)
  return { texts: things.length, covered: [...new Set(covered)], share: flooded(0, 0, image.width, image.height) / image.width / image.height }
}

// How much the text of an element stands out from the page
const contrastOf = (element) => `(() => {
  const light = (color) => {
    const [r, g, b] = color.match(/[\\d.]+/g).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
  }
  const pair = [light(getComputedStyle(${element}).color), light(getComputedStyle(document.body).backgroundColor)]
  return Math.max(...pair) / Math.min(...pair)
})()`

// What has the keyboard focus, and a way to give it to a button
const FOCUSED = `(document.activeElement.ariaLabel || document.activeElement.textContent)`
const mainButton = (name) => `[...document.querySelectorAll('main button')].find((b) => (b.ariaLabel || b.textContent) === '${name}')`

describe('dashboard', { concurrency: 4 }, () => {
  for (const theme of ['dark', 'light']) {
    for (const width of [320, 390, 450, 1280]) {
      for (const [name, go] of Object.entries(SCREENS)) {
        test(`no line crosses the text at ${width}px, ${theme}, ${name}`, async (t) => {
          const app = await open(t, width, theme)
          await go(app)
          await app.evaluate(FLOOD)
          const { data } = await app.page('Page.captureScreenshot', { format: 'png' })
          const { texts, covered, share } = await app.evaluate(`(${readFlood})(${JSON.stringify(data)})`)
          assert.ok(texts > 5)
          assert.deepEqual(covered, [])
          // The lines still show around the text. The charts fill most of the results screen.
          assert.ok(share > (['results', 'results from a day that may not be over', 'a failed retrain'].includes(name) ? 0.05 : 0.6), `only ${share} of the page still shows the animation`)
        })
      }
    }

    test(`the star and × of a ticker chip stand out from the page, ${theme}`, async (t) => {
      const app = await open(t, 390, theme)
      for (const symbol of ['★', '☆', '×']) {
        const contrast = await app.evaluate(contrastOf(`[...document.querySelectorAll('main button')].find((b) => b.textContent === '${symbol}')`))
        assert.ok(contrast >= 4.5, `${symbol} has a contrast of only ${contrast.toFixed(1)}`)
      }
    })

    test(`progress, notes and errors stand out from the page, ${theme}`, async (t) => {
      for (const [name, text] of [
        ['training', 'Training model'],
        ['training', '1000 epochs'],
        ['untrained', 'No model found'],
        ['a failed load with another ticker typed', 'Cannot reach backend'],
      ]) {
        const app = await open(t, 390, theme)
        await SCREENS[name](app)
        const contrast = await app.evaluate(contrastOf(`[...document.querySelectorAll('main p, main span')].find((e) => e.textContent.includes('${text}'))`))
        assert.ok(contrast >= 4.5, `"${text}" has a contrast of only ${contrast.toFixed(1)}`)
      }
    })
  }

  for (const width of [320, 390, 450, 1280]) {
    const chips = `[...document.querySelectorAll('main button')].find((b) => b.textContent === 'AAPL').parentElement.parentElement.getBoundingClientRect()`

    test(`the training progress is clear of the ticker chips at ${width}px`, async (t) => {
      const app = await open(t, width)
      await SCREENS.training(app)
      const gap = await app.evaluate(`[...document.querySelectorAll('main span')]
        .find((e) => e.textContent === 'Training model').getBoundingClientRect().top - ${chips}.bottom`)
      assert.ok(gap >= 8, `the gap is ${gap}px`)
    })

    test(`the ticker chips stay in place when training starts and ends at ${width}px`, async (t) => {
      const app = await open(t, width)
      const top = () => app.evaluate(`${chips}.top`)
      await SCREENS.results(app)
      const start = await top()
      await app.press('Retrain')
      await app.shows('400 / 1000')
      assert.equal(await top(), start, 'moved when training started')
      await app.backend({ status: 'complete', hold: true })
      await app.waitFor(`!document.querySelector('main').innerText.toLowerCase().includes('epochs')`, 'training did not end')
      assert.equal(await top(), start, 'moved while the results load')
      await app.backend({ hold: false })
      await app.shows('7-Day Forecast')
      assert.equal(await top(), start, 'moved when the results appeared')
    })

    test(`the ticker chips stay in place when an error appears at ${width}px`, async (t) => {
      const app = await open(t, width)
      const top = () => app.evaluate(`${chips}.top`)
      await SCREENS.results(app)
      const start = await top()
      await app.type('tsla') // so the note about what Train Model trains appears too
      await app.backend({ status: 'error' })
      await app.press('Retrain')
      await app.shows('Training failed')
      await app.shows('will train TSLA')
      assert.equal(await top(), start, 'moved when the training failed')
      await app.backend({ offline: true })
      await app.press('AAPL')
      await app.shows(OFFLINE)
      assert.equal(await top(), start, 'moved when the load failed')
    })
  }

  test('with another ticker typed, training is not said to replace the model that cannot be read', async (t) => {
    const app = await open(t, 390)
    await app.backend({ predict: { status: 'untrained', unreadable: true } })
    await app.press('AAPL')
    await app.shows('The saved model for AAPL could not be read — Train Model to replace it.')
    await app.type('tsla')
    await app.shows('will train TSLA')
    await app.shows('The saved model for AAPL could not be read.')
    assert.doesNotMatch(await app.evaluate(`document.querySelector('main').innerText`), /to replace it/)
  })

  test('the ticker box has a name and errors are announced', async (t) => {
    const app = await open(t, 390)
    const find = async (role) => {
      const { nodes } = await app.page('Accessibility.getFullAXTree')
      return nodes.filter((n) => !n.ignored && n.role?.value === role)
    }
    assert.deepEqual((await find('textbox')).map((n) => n.name.value), ['Ticker'])
    // Some screen readers only notice text that arrives in an alert already on the page
    await app.evaluate(`void (window.alertBox = document.querySelector('main [role=alert]'))`)
    assert.equal(await app.evaluate(`window.alertBox?.textContent`), '')
    const announced = () => app.evaluate(`window.alertBox.isConnected && window.alertBox.textContent`)

    await SCREENS['a failed load with another ticker typed'](app)
    assert.equal(await announced(), OFFLINE)
    await app.backend({ offline: false })
    await app.press('AAPL')
    await app.press('Retrain')
    await app.shows('400 / 1000')
    assert.equal(await announced(), '')
    await app.backend({ status: 'error' })
    await app.shows('Training failed')
    assert.equal(await announced(), 'Training failed')
  })

  test('what happens after a press is announced once, without the numbers, and the focus stays', async (t) => {
    const app = await open(t, 390)
    await app.page('Emulation.setFocusEmulationEnabled', { enabled: true })
    // Every text that arrives in a status or alert that is already on the page
    await app.evaluate(`{
      window.heard = []
      const live = [...document.querySelectorAll('main [role=status], main [role=alert]')]
      window.present = () => live.length > 1 && live.every((el) => el.isConnected)
        && document.querySelectorAll('main [role=status], main [role=alert]').length === live.length
      for (const el of live) new MutationObserver(() => {
        if (el.textContent) window.heard.push(el.textContent)
      }).observe(el, { childList: true, subtree: true, characterData: true })
    }`)
    const hears = async (texts, after) => {
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual(await app.evaluate('window.heard.splice(0)'), texts, after)
      assert.equal(await app.evaluate('window.present()'), true, 'the statuses should stay on the page')
      assert.equal(await app.evaluate(FOCUSED), 'Ticker', 'the focus moved')
    }
    const TRAINING = 'The model for AAPL is training.'
    const READY = 'The forecast for AAPL is ready.'
    await app.type('aapl')

    await app.backend({ predict: { status: 'untrained' } })
    await app.press('Load')
    await app.shows('No model found')
    await hears(['No model found for this ticker'], 'without a model')

    await app.backend({ predict: { status: 'untrained', unreadable: true } })
    await app.press('Load')
    await app.shows('could not be read')
    await hears(['The saved model for AAPL could not be read'], 'with a model that cannot be read')
    // Its training ended earlier, so the page looks for the results once more by itself
    await app.backend({ status: 'complete', trainedElsewhere: true })
    await app.press('Load')
    await app.shows('could not be read')
    await hears(['The saved model for AAPL could not be read'], 'when it looks for the results again')
    await app.backend({ status: 'training', trainedElsewhere: false })
    await app.type('tsla')
    await app.shows('will train TSLA')
    await app.type('aapl')
    await app.shows('to replace it')
    await hears([], 'while typing')

    await app.press('Train Model')
    await app.shows('400 / 1000')
    await app.evaluate(`window.fetch = ((ask) => async (address) => (address.includes('/status')
      ? new Response(JSON.stringify({ status: window.backend.status, progress: 60 })) : ask(address)))(window.fetch)`)
    await app.shows('600 / 1000')
    await hears([TRAINING], 'during the training')
    await app.backend({ status: 'complete', predict: PREDICTION })
    await app.shows('7-Day Forecast')
    await hears([READY], 'after the training')

    await app.backend({ status: 'training' })
    await app.press('Retrain')
    await app.shows('600 / 1000')
    await app.backend({ status: 'error' })
    await app.shows('Training failed')
    const heard = await app.evaluate('window.heard.splice(0)')
    assert.deepEqual(heard.sort(), [
      TRAINING, 'These are the earlier results. The last training did not deliver new ones.', 'Training failed',
    ].sort())

    await app.press('Load')
    await app.shows('LSTM model RMSE')
    await hears([READY], 'loaded again')
  })

  for (const width of [320, 390, 1280]) {
    test(`an error is as large as the notes and fits the page at ${width}px`, async (t) => {
      const app = await open(t, width)
      await SCREENS['a failed retrain'](app)
      const size = (selector) => app.evaluate(`getComputedStyle(document.querySelector('main ${selector}')).fontSize`)
      assert.equal(await size('[role=alert] p'), await size('section p:last-child'))
      assert.equal(await app.evaluate(`document.documentElement.scrollWidth`), width)
    })
  }

  test('a training that cannot reach the backend can be tried again', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.backend({ offline: true })
    await app.press('Retrain')
    await app.shows(OFFLINE)
    await app.shows('Stock Forecast: AAPL')
    await app.backend({ offline: false })
    await app.press('Train Model')
    await app.shows('400 / 1000')
  })

  test('a failed retrain keeps the earlier results, says so, and can be tried again', async (t) => {
    const app = await open(t, 390)
    const EARLIER = 'These are the earlier results'
    await SCREENS.results(app)
    assert.equal(await app.evaluate(`document.querySelector('main').innerText.includes('${EARLIER}')`), false)
    for (const label of ['Retrain', 'Train Model']) { // the first try and the retry both fail
      await app.backend({ status: 'training' })
      await app.press(label)
      await app.shows('400 / 1000')
      await app.backend({ status: 'error' })
      await app.shows('Training failed')
      await app.shows(EARLIER)
      await app.shows('LSTM model RMSE')
      await app.shows('Export ▾')
      assert.equal(await app.evaluate(`document.querySelectorAll('main table').length`), 3, 'charts')
    }
    await app.backend({ status: 'complete' })
    await app.press('Train Model')
    await app.waitFor(`!!${mainButton('Retrain')}`, 'the retry did not finish')
    await app.shows('LSTM model RMSE')
    assert.equal(await app.evaluate(`document.querySelector('main').innerText.includes('${EARLIER}')`), false)
  })

  test('losing a training after its ticker was loaded again does not call those results earlier ones', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.backend({ holdTrain: true })
    await app.press('Retrain')
    await app.press('AAPL')
    await app.shows('7-Day Forecast')
    await app.backend({ holdTrain: false })
    await new Promise((r) => setTimeout(r, 300)) // the /train reply arrives, and only then the backend goes away
    await app.backend({ offline: true })
    await app.waitFor(`document.querySelector('main [role=alert]').textContent.includes('Lost connection')`, 'the training was not followed')
    await app.shows('LSTM model RMSE')
    assert.equal(await app.evaluate(`document.querySelectorAll('main table').length`), 3, 'charts')
    assert.equal(await app.evaluate(`document.querySelector('main').innerText.includes('earlier results')`), false)
  })

  for (const width of [320, 390]) {
    test(`a very long ticker does not make the page scroll sideways at ${width}px`, async (t) => {
      const long = 'VERYLONGTICKER'.repeat(5)
      const app = await open(t, width, 'dark', { pinned: [long], recents: ['NVDA'] })
      // Sideways scrolling makes a phone zoom out, so compare with the width asked for
      const pageWidth = () => app.evaluate(`document.documentElement.scrollWidth`)
      assert.equal(await pageWidth(), width, 'on the start page')
      await app.press(long)
      await app.shows('7-Day Forecast')
      assert.equal(await pageWidth(), width, 'with results')
    })
  }

  // Each button that starts work, and how a person gets to it
  const WORK = {
    Load: { busy: 'Load', done: 'Load', sends: '/predict TSLA' },
    'Train Model': { ready: 'untrained', busy: 'Train Model', done: 'Retrain', sends: '/train AAPL' },
    Retrain: { ready: 'results', busy: 'Train Model', done: 'Retrain', sends: '/train AAPL' },
    'the ticker box': { busy: 'Ticker', done: 'Ticker', sends: '/predict TSLA' },
  }
  for (const [name, { ready, busy, done, sends }] of Object.entries(WORK)) {
    for (const ends of ['works', 'fails']) {
      test(`Enter on ${name} keeps the focus there when it ${ends}, and sends one request`, async (t) => {
        const app = await open(t, 390)
        if (ready) await SCREENS[ready](app)
        else await app.type('tsla')
        const training = sends.startsWith('/train')
        await app.evaluate(`void (window.requests = [])`)
        await app.backend({ hold: true, predict: PREDICTION })
        if (name !== 'the ticker box') await app.evaluate(`${mainButton(name)}.focus()`)
        await app.enter()
        if (training) await app.shows('400 / 1000')
        assert.equal(await app.evaluate(FOCUSED), busy, 'while busy')

        // Both buttons are greyed out and say so, and pressing again sends nothing
        for (const button of ['Load', 'Train Model']) {
          assert.deepEqual(await app.evaluate(`(() => {
            const b = ${mainButton(button)}
            return [getComputedStyle(b).opacity < 0.6, b.disabled || b.ariaDisabled === 'true']
          })()`), [true, true], `${button} while busy`)
        }
        await app.enter()
        await app.evaluate(`['Load', 'Train Model'].forEach((n) => [...document.querySelectorAll('main button')].find((b) => b.textContent === n).click())`)
        assert.deepEqual(await app.evaluate(`window.requests`), [sends])

        if (ends === 'fails') await app.backend({ offline: true, hold: false })
        else await app.backend({ status: 'complete', hold: false })
        await app.shows(ends === 'works' ? '7-Day Forecast' : training ? 'Lost connection' : OFFLINE)
        assert.equal(await app.evaluate(FOCUSED), ends === 'works' ? done : busy, 'at the end')
      })
    }
  }

  test('holding Enter down starts the work once and removes one ticker', async (t) => {
    const app = await open(t, 390)
    await app.type('tsla')
    await app.evaluate(`${mainButton('Load')}.focus()`)
    await app.enter(6)
    await app.shows('7-Day Forecast')
    assert.deepEqual(await app.evaluate(`window.requests`), ['/predict TSLA'])
    await app.evaluate(`[...document.querySelectorAll('main button')].find((b) => b.textContent === '×').focus()`)
    await app.enter(6)
    assert.equal(await app.evaluate(`[...document.querySelectorAll('main button')].filter((b) => b.textContent === '×').length`), 2)
  })

  test('the star and × of each ticker chip say what they do and to which ticker', async (t) => {
    const app = await open(t, 390)
    const names = async () => {
      const { nodes } = await app.page('Accessibility.getFullAXTree')
      return nodes.filter((n) => !n.ignored && n.role?.value === 'button').map((n) => n.name.value)
        .filter((name) => /AAPL|NVDA|[★☆×]/.test(name))
    }
    assert.deepEqual(await names(), ['AAPL', 'Unpin AAPL', 'Remove AAPL', 'NVDA', 'Pin NVDA', 'Remove NVDA'])
    await app.evaluate(`${mainButton('Unpin AAPL')}.focus()`)
    await app.enter()
    await app.waitFor(`${FOCUSED} === 'Pin AAPL'`, 'the focus left the star, or its name did not change')
  })

  test('removing a ticker chip with the keyboard moves the focus to its neighbour', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: ['AAPL'], recents: ['NVDA', 'MSFT'] })
    await app.evaluate(`[...document.querySelectorAll('main button')].filter((b) => b.textContent === '×')[1].focus()`)
    const after = []
    for (let i = 0; i < 3; i++) {
      await app.enter()
      after.push(await app.evaluate(FOCUSED))
    }
    // The next chip, then the one before when there is no next, then the ticker box
    assert.deepEqual(after, ['Remove MSFT', 'Remove AAPL', 'Ticker'])
  })

  for (const theme of ['dark', 'light']) {
    test(`the focus is easy to see on every button of the ticker area, ${theme}`, async (t) => {
      const app = await open(t, 390, theme)
      await SCREENS.results(app)
      await app.enter() // from here on the focus came from the keyboard
      for (const name of ['Load', 'Retrain', 'AAPL', 'Unpin AAPL', 'Remove AAPL', 'Export ▾']) {
        assert.deepEqual(await app.evaluate(`(() => {
          const b = ${mainButton(name)}
          b.focus()
          const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(b)
          return [outlineStyle, outlineWidth, outlineColor === getComputedStyle(document.body).color]
        })()`), ['solid', '2px', true], name)
      }
    })
  }

  // A real mouse press. The second of a double click has a count of 2.
  const click = async (app, name, times = 1) => {
    const [x, y] = await app.evaluate(`(() => {
      const r = ${mainButton(name)}.getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })()`)
    await app.page('Emulation.setFocusEmulationEnabled', { enabled: true })
    const presses = []
    for (let clickCount = 1; clickCount <= times; clickCount++) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        presses.push(app.page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount }))
      }
    }
    await Promise.all(presses)
  }

  test('removing a ticker chip with the mouse does not aim the keyboard at the next one', async (t) => {
    const app = await open(t, 390)
    await click(app, 'Remove AAPL')
    await app.waitFor(`!${mainButton('Remove AAPL')}`, 'the chip is still there')
    assert.notEqual(await app.evaluate(FOCUSED), 'Remove NVDA')
  })

  for (const [name, sends] of [['Load', '/predict TSLA'], ['Retrain', '/train AAPL']]) {
    test(`a double click on ${name} sends one request`, async (t) => {
      const app = await open(t, 390)
      if (name === 'Retrain') await SCREENS.results(app)
      else await app.type('tsla')
      await app.evaluate(`void (window.requests = [])`)
      await app.backend({ hold: true })
      await click(app, name, 2)
      await new Promise((r) => setTimeout(r, 300))
      assert.deepEqual(await app.evaluate(`window.requests`), [sends])
    })
  }

  test('the Export button tells a screen reader whether its menu is open', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    const expanded = async () => {
      const { nodes } = await app.page('Accessibility.getFullAXTree')
      const button = nodes.find((n) => n.role?.value === 'button' && /export ▾/i.test(n.name.value))
      return button.properties.find((p) => p.name === 'expanded')?.value.value
    }
    assert.equal(await expanded(), false)
    await app.press('Export ▾')
    assert.equal(await expanded(), true)
    await app.press('Export')
    assert.equal(await expanded(), false)
  })

  // Presses Escape with the Export menu open and the focus on `element`
  const escapeFrom = async (t, element) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.press('Export ▾')
    await app.waitFor(`!!${mainButton('Export')}`, 'the menu did not open')
    await app.page('Emulation.setFocusEmulationEnabled', { enabled: true })
    await app.evaluate(`${element}.focus()`)
    const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
    await app.page('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
    await app.page('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    await app.waitFor(`!${mainButton('Export')}`, 'the menu did not close')
    return app.evaluate(FOCUSED)
  }

  for (const [name, element] of [
    ['a checkbox', `document.querySelector('main input[type=checkbox]')`],
    ['its Export button', mainButton('Export')],
    ['the button that opened it', mainButton('Export ▾')],
  ]) {
    test(`Escape in the Export menu moves the focus from ${name} to the button that opens it`, async (t) => {
      assert.equal(await escapeFrom(t, element), 'Export ▾')
    })
  }

  test('Escape closes the Export menu without taking the focus from the ticker box', async (t) => {
    assert.equal(await escapeFrom(t, `document.querySelector('main input')`), 'Ticker')
  })

  test('saving the export moves the focus to the button that opens the menu', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.press('Export ▾')
    await app.waitFor(`!!${mainButton('Export')}`, 'the menu did not open')
    // Notes the file instead of saving it
    await app.evaluate(`HTMLAnchorElement.prototype.click = function () { window.saved = this.download }`)
    await app.evaluate(`${mainButton('Export')}.focus()`)
    await app.press('Export')
    await app.waitFor(`!${mainButton('Export')}`, 'the menu did not close')
    assert.match(await app.evaluate('window.saved'), /-export\.csv$/)
    assert.equal(await app.evaluate(FOCUSED), 'Export ▾')
  })

  test('a finger tap on a chart closes the Export menu, one inside the menu does not', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.page('Emulation.setTouchEmulationEnabled', { enabled: true })
    const tap = async (element) => {
      const [x, y] = await app.evaluate(`(() => {
        const r = ${element}.getBoundingClientRect()
        return [r.right - 12, r.y + r.height / 2]
      })()`)
      await app.page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      await app.page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await tap(mainButton('Export ▾'))
    await app.waitFor(`!!${mainButton('Export')}`, 'the menu did not open')
    await tap(`document.querySelector('main label')`)
    await app.waitFor(`document.querySelector('main input[type=checkbox]')?.checked === false`, 'the tap did not untick the box')
    // The plot itself: the chart library keeps the browser from making a click of this tap
    await tap(`document.querySelector('main table').rows[0].cells[1]`)
    await app.waitFor(`!${mainButton('Export')}`, 'the menu did not close')
  })

  test('the Export menu opens on the screen from a button near the bottom of it', async (t) => {
    const app = await open(t, 320)
    await SCREENS.results(app)
    await app.page('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true })
    const box = (element) => app.evaluate(`(() => {
      const r = ${element}.getBoundingClientRect()
      return { top: r.top, bottom: innerHeight - r.bottom }
    })()`)
    await app.evaluate(`${mainButton('Export ▾')}.scrollIntoView({ block: 'end' })`)
    assert.ok((await box(mainButton('Export ▾'))).bottom < 20, 'the button is not near the bottom')
    await app.press('Export ▾')
    await app.waitFor(`!!${mainButton('Export')}`, 'the menu did not open')
    const menu = await box(`${mainButton('Export')}.parentElement`)
    assert.ok(menu.bottom >= 0, `the menu ends ${-menu.bottom}px below the screen`)
    assert.ok(menu.top >= 0)
  })

  test('only the main mouse button closes the Export menu from outside', async (t) => {
    const app = await open(t, 1280)
    await SCREENS.results(app)
    const [x, y] = await app.evaluate(`(() => {
      const r = document.querySelector('main table').rows[0].cells[1].getBoundingClientRect()
      return [r.right - 12, r.y + r.height / 2]
    })()`)
    const press = async (button) => {
      for (const type of ['mousePressed', 'mouseReleased'])
        await app.page('Input.dispatchMouseEvent', { type, button, x, y, clickCount: 1 })
    }
    await app.evaluate(`${mainButton('Export ▾')}.click()`)
    await app.waitFor(`!!${mainButton('Export')}`, 'the menu did not open')
    for (const button of ['right', 'middle']) {
      await press(button)
      assert.ok(await app.evaluate(`!!${mainButton('Export')}`), `the ${button} button closed the menu`)
    }
    await press('left')
    await app.waitFor(`!${mainButton('Export')}`, 'the menu did not close')
  })

  test('holding Enter down opens the Export menu once and saves one file', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.evaluate(`window.saves = 0; HTMLAnchorElement.prototype.click = () => { window.saves++ }`)
    await app.evaluate(`${mainButton('Export ▾')}.focus()`)
    await app.enter(6)
    assert.ok(await app.evaluate(`!!${mainButton('Export')}`), 'the menu is not open')
    await app.evaluate(`${mainButton('Export')}.focus()`)
    await app.enter(6)
    assert.equal(await app.evaluate('window.saves'), 1)
    assert.ok(await app.evaluate(`!${mainButton('Export')}`), 'the menu opened again')
  })

  // The tickers of the chips on the page and in storage, pinned ones with a star
  const CHIPS = `[...document.querySelectorAll('main button')].filter((b) => /^(Unp|P)in /.test(b.ariaLabel))
    .map((b) => b.ariaLabel.replace(/^Unpin (.*)/, '★$1').replace(/^Pin /, '')).join(' ')`
  const STORED = `(({ pinned, recents }) => [...pinned.map((t) => '★' + t), ...recents].join(' '))(JSON.parse(localStorage.getItem('watchlist')))`
  const chipsAre = async (app, expected) => {
    await app.waitFor(`${CHIPS} === '${expected}'`, `the chips are not ${expected}`)
      .catch(async (error) => { throw new Error(`${error.message} but ${await app.evaluate(CHIPS)}`) })
    assert.equal(await app.evaluate(STORED), expected, 'stored')
  }
  const tap = (app, name) => app.evaluate(`${mainButton(name)}.click()`)

  test('two tabs keep each other\'s watchlist changes and show them', async (t) => {
    const one = await open(t, 390)
    const two = await open(t, 390, 'dark', null, one)
    await one.type('tsla')
    await one.press('Load')
    await chipsAre(one, '★AAPL TSLA NVDA')
    await chipsAre(two, '★AAPL TSLA NVDA')
    await tap(two, 'Pin NVDA')
    await chipsAre(two, '★NVDA ★AAPL TSLA')
    await chipsAre(one, '★NVDA ★AAPL TSLA')
    await tap(one, 'Remove AAPL')
    await chipsAre(two, '★NVDA TSLA')
  })

  test('a tab that has not heard of another tab\'s changes yet does not undo or repeat them', async (t) => {
    const app = await open(t, 390)
    // Storage changed by the page itself sends it no event, just like one still on its way
    const change = (watchlist) => app.evaluate(`localStorage.setItem('watchlist', '${JSON.stringify(watchlist)}')`)
    await change({ pinned: ['AAPL', 'MSFT'], recents: ['TSLA', 'NVDA'] })
    await tap(app, 'Pin NVDA')
    await chipsAre(app, '★NVDA ★AAPL ★MSFT TSLA')
    await change({ pinned: ['NVDA', 'MSFT'], recents: ['AAPL', 'TSLA'] })
    await tap(app, 'Unpin AAPL')
    await chipsAre(app, '★NVDA ★MSFT AAPL TSLA')
  })

  for (const [name, stored, expected] of [
    ['missing', null, ''],
    ['cut off', '{"pinned":["AAPL"', ''],
    ['null', 'null', ''],
    ['another kind of data', '{"pinned":"AAPL"}', ''],
    ['partly damaged', '{"pinned":["AAPL",null,{}]}', '★AAPL'],
    ['full of repeats and blanks', '{"pinned":["AAPL","AAPL",""],"recents":["AAPL"," "]}', '★AAPL'],
  ]) {
    test(`the dashboard opens and saves when the stored watchlist is ${name}`, async (t) => {
      const first = await open(t, 390)
      await first.page('Page.navigate', { url: 'about:blank' }) // so that only the new tab is open
      const helper = await open(t, 390, 'dark', null, first)
      await helper.evaluate(stored === null ? `localStorage.removeItem('watchlist')` : `localStorage.setItem('watchlist', ${JSON.stringify(stored)})`)
      const app = await open(t, 390, 'dark', null, first)
      assert.equal(await app.evaluate(CHIPS), expected)
      await app.type('tsla')
      await app.press('Load')
      await chipsAre(app, `${expected} TSLA`.trim())
    })
  }

  test('a tab keeps its watchlist when the stored one is damaged, and saves it again', async (t) => {
    const one = await open(t, 390)
    const two = await open(t, 390, 'dark', null, one)
    for (const damage of ['{"pinned":', 'null']) {
      await two.evaluate(`localStorage.setItem('watchlist', '${damage}')`)
      await new Promise((r) => setTimeout(r, 300)) // the other tab hears of it
      assert.equal(await one.evaluate(CHIPS), '★AAPL NVDA')
      await tap(one, 'Pin NVDA')
      await chipsAre(one, '★NVDA ★AAPL')
      await tap(one, 'Unpin NVDA')
      await chipsAre(one, '★AAPL NVDA')
    }
  })

  test('a ticker typed and trained without Load joins the watchlist', async (t) => {
    const app = await open(t, 390)
    await SCREENS.untrained(app)
    await app.type('tsla')
    await app.press('Train Model')
    await app.shows('400 / 1000')
    await chipsAre(app, '★AAPL TSLA NVDA')
    // It stays removed if that is what the person wants, also when the results arrive
    await tap(app, 'Remove TSLA')
    await app.backend({ status: 'complete', predict: PREDICTION })
    await app.shows('7-Day Forecast')
    await chipsAre(app, '★AAPL NVDA')
  })

  test('a ticker trained while another is opened joins the watchlist too', async (t) => {
    const app = await open(t, 390)
    await SCREENS.untrained(app)
    await app.type('tsla')
    await app.backend({ holdTrain: true })
    await app.press('Train Model')
    await app.press('AAPL')
    await app.shows('No model found')
    await app.backend({ holdTrain: false })
    await chipsAre(app, '★AAPL TSLA NVDA')
  })

  test('a ticker that is training stays in the watchlist until it ends', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: [], recents: ['AMD'] })
    const load = async (ticker) => {
      await app.type(ticker)
      await app.press('Load')
      await app.waitFor(`${CHIPS}.includes('${ticker}')`, `${ticker} did not load`)
    }
    await load('TSLA')
    await app.press('Retrain')
    await app.shows('400 / 1000')
    await app.press('AMD') // the ticker box cannot be used while a training is shown
    await app.shows('Stock Forecast: AMD')
    await app.shows('7-Day Forecast')
    for (const ticker of ['IBM', 'KO', 'PEP']) await load(ticker)
    await chipsAre(app, 'PEP KO IBM TSLA')
    // Unpinning adds to the same part of the list
    await tap(app, 'Pin KO')
    await load('GE')
    await tap(app, 'Unpin KO')
    await chipsAre(app, 'KO GE PEP TSLA')

    // Once it has ended, it makes room like any other
    await app.backend({ status: 'complete' })
    await new Promise((r) => setTimeout(r, 3000)) // the page asks every 2 seconds
    await load('CAT')
    await chipsAre(app, 'CAT KO GE')
  })

  test('a ticker that is training stays in the watchlist after a reload until it ends', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: [], recents: ['TSLA', 'AMD'] })
    // Simulate a backend where TSLA is still training across a full page reload
    await app.evaluate(`{
      window.statusCalls = []
      window.allRequests = []
      window.tslaStatus = 'training'
      window.fetch = async (address) => {
        const { pathname: path, searchParams } = new URL(address)
        const ticker = searchParams.get('ticker')
        window.allRequests.push(path + ' ' + ticker)
        if (path === '/status') {
          window.statusCalls.push(ticker)
          return new Response(JSON.stringify(ticker === 'TSLA'
            ? { status: window.tslaStatus, progress: 40 }
            : { status: 'idle', progress: 0 }))
        }
        return new Response(JSON.stringify(path === '/predict' ? ${JSON.stringify(PREDICTION)} : { status: 'started' }))
      }
    }`)
    // Inject the same mock on reload so it runs before the app mounts
    await app.page('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('watchlist', JSON.stringify({ pinned: [], recents: ['TSLA', 'AMD'] }));
      window.statusCalls = [];
      window.allRequests = [];
      window.tslaStatus = 'training';
      window.fetch = async (address) => {
        const { pathname: path, searchParams } = new URL(address);
        const ticker = searchParams.get('ticker');
        window.allRequests.push(path + ' ' + ticker);
        if (path === '/status') {
          window.statusCalls.push(ticker);
          return new Response(JSON.stringify(ticker === 'TSLA'
            ? { status: window.tslaStatus, progress: 40 }
            : { status: 'idle', progress: 0 }));
        }
        return new Response(JSON.stringify(path === '/predict' ? ${JSON.stringify(PREDICTION)} : { status: 'started' }));
      };`,
    })
    await app.evaluate(`void (window.old = true)`)
    await app.page('Page.reload')
    await app.waitFor(`!window.old && !!document.querySelector('main input')`, 'the page did not reload')
    await app.waitFor(`window.statusCalls.includes('TSLA')`, 'did not check TSLA status on reload')
    assert.deepEqual(
      await app.evaluate(`window.allRequests.filter((r) => !r.startsWith('/status '))`),
      [],
      'reloading must not call /predict or /train',
    )

    const load = async (ticker) => {
      await app.type(ticker)
      await app.press('Load')
      await app.waitFor(`${CHIPS}.includes('${ticker}')`, `${ticker} did not load`)
    }
    for (const ticker of ['IBM', 'KO', 'PEP']) await load(ticker)
    await chipsAre(app, 'PEP KO IBM TSLA')

    // Unpinning adds to the same part of the list
    await tap(app, 'Pin KO')
    await load('GE')
    await tap(app, 'Unpin KO')
    await chipsAre(app, 'KO GE PEP TSLA')

    // Once it has ended, it makes room like any other
    await app.evaluate(`void (window.tslaStatus = 'complete')`)
    await new Promise((r) => setTimeout(r, 3000)) // the page asks every 2 seconds
    await load('CAT')
    await chipsAre(app, 'CAT KO GE')
    assert.equal(
      await app.evaluate(`window.allRequests.some((r) => r === '/predict TSLA' || r.startsWith('/train '))`),
      false,
      'must never download TSLA prices or launch training',
    )
  })

  // Reloads with made-up /status replies that wait until `window.answerStatus[ticker](reply)`
  const reloadHoldingStatus = async (app, ready = 'window.statusCalls?.length >= 3') => {
    await app.page('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
        const answerOthers = window.fetch
        window.statusCalls = []
        window.answerStatus = {}
        window.fetch = (address, options) => {
          const { pathname, searchParams } = new URL(address)
          if (pathname !== '/status') return answerOthers(address, options)
          const ticker = searchParams.get('ticker')
          window.statusCalls.push(ticker)
          return new Promise((resolve, reject) => {
            window.answerStatus[ticker] = (reply) => resolve(new Response(JSON.stringify(reply)))
            options.signal.addEventListener('abort', () => reject(options.signal.reason))
          })
        }
      }`,
    })
    await app.evaluate(`void (window.old = true)`)
    await app.page('Page.reload')
    await app.waitFor(`!window.old && !!(${ready})`, 'the page did not reload and check the recent tickers')
  }

  for (const [reply, expected] of [
    [{ status: 'training', progress: 40 }, 'KO IBM AMD TSLA'],
    [{ status: 'idle', progress: 0 }, 'KO IBM AMD'],
  ]) {
    test(`a recent ticker stays while its check after a reload waits, and then if it is ${reply.status} ${expected.includes('TSLA') ? 'too' : 'makes room'}`, async (t) => {
      const app = await open(t, 390, 'dark', { pinned: [], recents: ['AMD', 'MSFT', 'TSLA'] })
      await reloadHoldingStatus(app)
      const idle = JSON.stringify({ status: 'idle', progress: 0 })
      await app.evaluate(`answerStatus.AMD(${idle}), answerStatus.MSFT(${idle}), new Promise((r) => setTimeout(r, 100))`)
      const load = async (ticker) => {
        await app.type(ticker)
        await app.press('Load')
        await app.waitFor(`${CHIPS}.includes('${ticker}')`, `${ticker} did not load`)
      }
      await load('IBM')
      await chipsAre(app, 'IBM AMD MSFT TSLA')
      await app.evaluate(`answerStatus.TSLA(${JSON.stringify(reply)}), new Promise((r) => setTimeout(r, 100))`)
      await load('KO')
      await chipsAre(app, expected)
    })
  }

  test('a recent ticker stays when another is unpinned after a reload before its check is sent', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: ['AAPL'], recents: ['AMD', 'MSFT', 'TSLA'] })
    // Holds every timer without a delay until `window.runTimers()`
    await app.page('Page.addScriptToEvaluateOnNewDocument', {
      source: `{
        const { setTimeout: start, clearTimeout: stop } = window
        const held = new Map()
        let lastId = 0
        window.setTimeout = (callback, delay, ...rest) => {
          if (delay) return start(callback, delay, ...rest)
          held.set(--lastId, callback)
          return lastId
        }
        window.clearTimeout = (id) => { if (!held.delete(id)) stop(id) }
        window.runTimers = () => { for (const [id, callback] of held) { held.delete(id); callback() } }
      }`,
    })
    await reloadHoldingStatus(app, `document.querySelector('[aria-label="Unpin AAPL"]')`)
    await app.evaluate(`document.querySelector('[aria-label="Unpin AAPL"]').click()`)
    await app.waitFor(`!document.querySelector('[aria-label="Unpin AAPL"]')`, 'AAPL was not unpinned')
    assert.deepEqual(await app.evaluate(`window.statusCalls`), [], 'the checks were sent too early for this test')
    await chipsAre(app, 'AAPL AMD MSFT TSLA')
    await app.evaluate(`window.runTimers()`)
    assert.deepEqual(await app.evaluate(`window.statusCalls`), ['AMD', 'MSFT', 'TSLA'])
  })

  test('each recent ticker is checked only once after a reload, also in React\'s Strict Mode', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: ['AAPL'], recents: ['AMD', 'MSFT', 'TSLA'] })
    await reloadHoldingStatus(app)
    await new Promise((r) => setTimeout(r, 500)) // a second round would come right away
    assert.deepEqual(await app.evaluate(`window.statusCalls`), ['AMD', 'MSFT', 'TSLA'])
  })

  test('a ticker whose training is refused after another was opened does not join the watchlist', async (t) => {
    const app = await open(t, 390)
    await SCREENS.untrained(app)
    await app.type('tsla')
    await app.backend({ holdTrain: true, refuseTrain: true })
    await app.press('Train Model')
    await app.press('AAPL')
    await app.shows('No model found')
    await app.backend({ holdTrain: false })
    await new Promise((r) => setTimeout(r, 300))
    await chipsAre(app, '★AAPL NVDA')
  })

  test('a ticker removed while its training request waits stays removed', async (t) => {
    const app = await open(t, 390)
    await SCREENS.results(app)
    await app.backend({ holdTrain: true, status: 'training' })
    await app.press('Retrain')
    await tap(app, 'Remove AAPL')
    await app.backend({ holdTrain: false })
    await app.shows('400 / 1000')
    await chipsAre(app, 'NVDA')
  })

  test('the watchlist still works, unsaved, when the browser cannot store it', async (t) => {
    const app = await open(t, 390)
    await SCREENS.untrained(app)
    await app.evaluate(`Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }`)
    await app.type('tsla')
    await app.press('Train Model')
    await app.shows('400 / 1000')
    await app.waitFor(`${CHIPS} === '★AAPL TSLA NVDA'`, 'the trained ticker is missing')
    await tap(app, 'Pin NVDA')
    await app.waitFor(`${CHIPS} === '★NVDA ★AAPL TSLA'`, 'the earlier change was lost')
  })

  test('the theme button still works when the browser cannot store the theme', async (t) => {
    const app = await open(t, 1280)
    const themeIs = (theme) => app.waitFor(`document.documentElement.dataset.theme === '${theme}' && !!document.querySelector('input')`, `the page is not shown in the "${theme}" theme`)
    await app.evaluate(`Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }`)
    await app.evaluate(`[...document.querySelectorAll('nav button')].find((b) => /light|dark/i.test(b.innerText)).click()`)
    await themeIs('light')
    await app.evaluate(`[...document.querySelectorAll('nav button')].find((b) => /light|dark/i.test(b.innerText)).click()`)
    await themeIs('')
  })

  const themeButton = `document.querySelector('.desktop-nav button')`
  const themeIs = (app, theme) => app.waitFor(
    `(document.documentElement.dataset.theme || 'dark') === '${theme}' && ${themeButton}.textContent === '${theme === 'dark' ? '☀ Light' : '☾ Dark'}'`,
    `the page is not shown in the ${theme} theme`)

  test('changing the theme in one tab changes it in the other, both ways', async (t) => {
    const one = await open(t, 1280)
    const two = await open(t, 1280, 'dark', null, one)
    await one.evaluate(`${themeButton}.click()`)
    await themeIs(one, 'light')
    await themeIs(two, 'light')
    await two.evaluate(`${themeButton}.click()`)
    await themeIs(two, 'dark')
    await themeIs(one, 'dark')
    // Quick changes must not set the tabs answering each other
    await one.evaluate(`for (let i = 0; i < 5; i++) ${themeButton}.click()`)
    await themeIs(two, 'light')
    await new Promise((r) => setTimeout(r, 500))
    await themeIs(one, 'light')
    await themeIs(two, 'light')
    await two.evaluate(`localStorage.clear()`)
    await themeIs(one, 'dark')
  })

  test('the theme changes, for this visit only, when the browser blocks storage', async (t) => {
    const app = await open(t, 1280)
    await app.page('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError') } })`,
    })
    await app.page('Page.reload')
    await app.waitFor(`!!${themeButton}`, 'the page did not open')
    for (const theme of ['light', 'dark']) {
      await app.evaluate(`${themeButton}.click()`)
      await themeIs(app, theme)
    }
  })

  test('a stored theme that makes no sense is dark, and one press makes it light', async (t) => {
    const app = await open(t, 1280, 'blue')
    await themeIs(app, 'dark')
    await app.evaluate(`${themeButton}.click()`)
    await themeIs(app, 'light')
  })

  test('a first training is followed after a reload and in a second tab', async (t) => {
    const app = await open(t, 390)
    await app.backend({ predict: { status: 'untrained' }, status: 'idle' })
    await app.press('AAPL')
    await app.shows('No model found')
    await app.backend({ status: 'training' })
    await app.press('Train Model')
    await app.shows('400 / 1000')
    const tab = await open(t, 390, 'dark', null, app)
    await app.evaluate(`void (window.old = true)`)
    await app.page('Page.reload')
    await app.waitFor(`!window.old && !!document.querySelector('main input')`, 'the page did not reload')
    for (const page of [app, tab]) {
      await page.backend({ predict: { status: 'untrained' }, trainedElsewhere: true })
      await page.press('AAPL')
      await page.shows('400 / 1000')
      await page.backend({ status: 'complete', predict: PREDICTION })
      await page.shows('7-Day Forecast')
      assert.deepEqual(await page.evaluate(`window.requests`), ['/predict AAPL', '/predict AAPL'])
    }
  })

  for (const width of [390, 1280]) {
    test(`a retrain is followed beside the earlier results after a reload and in a second tab at ${width}px`, async (t) => {
      const app = await open(t, width)
      await SCREENS.results(app)
      await app.press('Retrain')
      await app.shows('400 / 1000')
      const tab = await open(t, width, 'dark', null, app)
      await app.evaluate(`void (window.old = true)`)
      await app.page('Page.reload')
      await app.waitFor(`!window.old && !!document.querySelector('main input')`, 'the page did not reload')
      for (const page of [app, tab]) {
        await page.evaluate(`{
          window.heard = []
          for (const el of document.querySelectorAll('main [role=status], main [role=alert]')) new MutationObserver(() => {
            if (el.textContent) window.heard.push(el.textContent)
          }).observe(el, { childList: true, subtree: true, characterData: true })
        }`)
        await page.backend({ predict: { ...PREDICTION, training_progress: 30 }, trainedElsewhere: true })
        await page.press('AAPL')
        await page.shows('300 / 1000')
        await page.shows('7-Day Forecast')
        await page.shows('A new training is still running')
        await page.shows('400 / 1000')
        const READY = 'The forecast for AAPL is ready.'
        assert.deepEqual((await page.evaluate('window.heard.splice(0)')).sort(), [
          READY, 'These are the earlier results. A new training is still running.',
        ])
        // It says that it is busy, and pressing it sends nothing
        assert.deepEqual(await page.evaluate(`(() => {
          const b = ${mainButton('Retrain')}
          b.click()
          return [getComputedStyle(b).opacity < 0.6, b.ariaDisabled]
        })()`), [true, 'true'])
        assert.equal(await page.evaluate(`document.documentElement.scrollWidth`), width)
        await page.backend({ status: 'complete', predict: PREDICTION })
        await page.waitFor(`!document.querySelector('main').innerText.toLowerCase().includes('epochs')`, 'the training did not end')
        await page.shows('7-Day Forecast')
        assert.equal(await page.evaluate(`document.querySelector('main').innerText.includes('earlier results')`), false)
        assert.notEqual(await page.evaluate(`${mainButton('Retrain')}.ariaDisabled`), 'true')
        assert.deepEqual(await page.evaluate('window.heard.splice(0)'), [READY])
        assert.deepEqual(await page.evaluate(`window.requests`), ['/predict AAPL', '/predict AAPL'])
      }
    })
  }

  test('results of a training that just ended in another tab are shown as loading', async (t) => {
    const app = await open(t, 390)
    await app.backend({ predict: { status: 'untrained' }, status: 'complete', trainedElsewhere: true })
    await app.evaluate(`window.fetch = ((ask) => (address) => {
      if (address.includes('/status')) Object.assign(window.backend, { hold: true, predict: ${JSON.stringify(PREDICTION)} })
      return ask(address)
    })(window.fetch)`)
    await app.press('AAPL')
    await app.waitFor('window.requests.length === 2', 'the page did not ask for the results again')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(await app.evaluate(`document.querySelector('main').innerText.includes('No model found')`), false)
    assert.equal(await app.evaluate(`${mainButton('Train Model')}.getAttribute('aria-disabled')`), 'true')
    await app.backend({ hold: false })
    await app.shows('7-Day Forecast')
  })

  // Presses or taps twice where the button is now. The browser counts the clicks of a double one.
  const twice = async (app, name, how, gap, counts = [1, 2]) => {
    const [x, y] = await app.evaluate(`(() => {
      const r = ${mainButton(name)}.getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })()`)
    await app.page('Emulation.setFocusEmulationEnabled', { enabled: true })
    if (how === 'tap') await app.page('Emulation.setTouchEmulationEnabled', { enabled: true })
    for (const [i, clickCount] of counts.entries()) {
      if (how === 'tap') {
        await app.page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
        await app.page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      } else {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await app.page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount })
        }
      }
      if (i === 0) await new Promise((r) => setTimeout(r, gap))
    }
    await new Promise((r) => setTimeout(r, 200))
  }

  for (const how of ['click', 'tap']) {
    for (const where of ['start', 'results']) {
      test(`a double ${how} on the × of a ticker removes only that one, ${where}`, async (t) => {
        const app = await open(t, 390, 'dark', { pinned: [], recents: ['AAPL', 'NVDA', 'MSFT'] })
        await SCREENS[where](app)
        await app.evaluate(`void (window.requests = [])`)
        await twice(app, 'Remove AAPL', how, 150)
        await chipsAre(app, 'NVDA MSFT')
        assert.deepEqual(await app.evaluate(`window.requests`), [])
        assert.equal(await app.evaluate(`document.activeElement.closest('span')?.textContent`), undefined, 'focus on another chip')
      })
    }
  }

  test('two separate clicks on an × remove two tickers', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: [], recents: ['AAPL', 'NVDA', 'MSFT'] })
    await SCREENS.results(app)
    await twice(app, 'Remove AAPL', 'click', 700, [1, 1])
    await chipsAre(app, 'MSFT')
  })

  test('a double click that arrives late still removes only one ticker', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: [], recents: ['AAPL', 'NVDA', 'MSFT'] })
    await SCREENS.results(app)
    await twice(app, 'Remove AAPL', 'click', 700)
    await chipsAre(app, 'NVDA MSFT')
  })

  test('a quick press on another ticker right after a removal counts', async (t) => {
    const app = await open(t, 390, 'dark', { pinned: [], recents: ['AAPL', 'NVDA', 'MSFT'] })
    await SCREENS.results(app)
    const at = (name) => app.evaluate(`(() => {
      const r = ${mainButton(name)}.getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })()`)
    const spots = [await at('Remove MSFT'), await at('Remove AAPL')]
    for (const [x, y] of spots) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await app.page('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      }
    }
    await chipsAre(app, 'NVDA')
  })

  test('unpinning a ticker that another tab removed does not bring it back', async (t) => {
    const app = await open(t, 390)
    await app.evaluate(`localStorage.setItem('watchlist', '{"pinned":[],"recents":["NVDA"]}')`)
    await tap(app, 'Unpin AAPL')
    await chipsAre(app, 'NVDA')
  })

  test('a ticker whose training is refused does not join the watchlist until a retry works', async (t) => {
    const app = await open(t, 390)
    await SCREENS.untrained(app)
    await app.type('tsla')
    await app.backend({ refuseTrain: true })
    await app.press('Train Model')
    await app.shows('Invalid ticker format')
    await new Promise((r) => setTimeout(r, 100))
    await chipsAre(app, '★AAPL NVDA')
    await app.backend({ refuseTrain: false })
    await app.press('Train Model')
    await app.shows('400 / 1000')
    await chipsAre(app, '★AAPL TSLA NVDA')
  })

  for (const width of [320, 390, 1280]) {
    test(`every part of a ticker chip is easy to tap and never hits its neighbour at ${width}px`, async (t) => {
      const app = await open(t, width, 'dark', { pinned: ['F', 'AAPL', '^GSPC', 'BRK-B'], recents: ['VERYLONGTICKER'.repeat(4), 'BTC-USD', 'T'] })
      // Points all over the 24 by 24 pixels around each middle, with the button that is hit
      const problems = await app.evaluate(`(() => {
        const bad = []
        for (const b of document.querySelectorAll('main .over-lines > span > button')) {
          const r = b.getBoundingClientRect()
          const name = b.ariaLabel || b.textContent
          if (r.width < 24 || r.height < 24) bad.push(name + ' is ' + r.width + ' by ' + r.height)
          for (const dx of [-11.5, 0, 11.5]) for (const dy of [-11.5, 0, 11.5]) {
            const hit = document.elementFromPoint(r.x + r.width / 2 + dx, r.y + r.height / 2 + dy)
            if (hit !== b) bad.push(name + ' at ' + dx + ',' + dy + ' hits ' + (hit?.ariaLabel || hit?.tagName))
          }
        }
        return bad
      })()`)
      assert.deepEqual(problems, [])
      assert.equal(await app.evaluate(`document.querySelectorAll('main .over-lines > span > button').length`), 21)
    })
  }

  test('a finger tap near the edge of a star or × works that one', async (t) => {
    const app = await open(t, 390)
    await app.page('Emulation.setTouchEmulationEnabled', { enabled: true })
    // 11 pixels from the middle, towards the neighbour
    const touch = async (name, side) => {
      const [x, y] = await app.evaluate(`(() => {
        const r = ${mainButton(name)}.getBoundingClientRect()
        return [r.x + r.width / 2 + ${side * 11}, r.y + r.height / 2]
      })()`)
      await app.page('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      await app.page('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await touch('Pin NVDA', 1)
    await chipsAre(app, '★NVDA ★AAPL')
    await touch('Unpin NVDA', -1)
    await chipsAre(app, '★AAPL NVDA')
    await touch('Remove AAPL', -1)
    await chipsAre(app, 'NVDA')
    assert.deepEqual(await app.evaluate(`window.requests`), [])
  })

  for (const [name, predict] of [['without results', {}], ['of another kind', { status: 'training' }]]) {
    test(`a reply ${name} is an error, and the page stays up`, async (t) => {
      const app = await open(t, 390)
      await app.backend({ predict })
      await app.press('AAPL')
      await app.shows('Could not load this ticker')
      await app.backend({ predict: PREDICTION })
      await app.press('AAPL')
      await app.shows('7-Day Forecast')
    })
  }

  test('scroll bars and form controls follow the theme', async (t) => {
    const app = await open(t, 1280)
    // The colour the browser itself gives a form control
    const native = () => app.evaluate(`(() => {
      const probe = document.body.appendChild(document.createElement('div'))
      probe.style.color = 'Field'
      const { color } = getComputedStyle(probe)
      probe.remove()
      return [getComputedStyle(document.documentElement).colorScheme, color === 'rgb(255, 255, 255)' ? 'light' : 'dark']
    })()`)
    assert.deepEqual(await native(), ['dark', 'dark'])
    await app.evaluate(`document.querySelector('.desktop-nav button').click()`)
    await app.waitFor(`document.documentElement.dataset.theme === 'light'`, 'the theme did not change')
    assert.deepEqual(await native(), ['light', 'light'])
  })

  // Touches the page like a finger: down at x, y, then up after moving by `dy` and `dx`. The first moves
  // don't wait for the page, or on a busy computer a chart would see a long press instead of a swipe.
  // The later ones do, or Chrome never takes the touch over, not even when a chart lets it.
  const finger = async ({ page }, x, y, dy = 0, dx = 0) => {
    await page('Emulation.setTouchEmulationEnabled', { enabled: true })
    const touch = (type, touchPoints) => page('Input.dispatchTouchEvent', { type, touchPoints })
    const sent = [touch('touchStart', [{ x, y }])]
    for (let i = 1; (dy || dx) && i <= 10; i++) {
      sent.push(touch('touchMove', [{ x: x + dx * i / 10, y: y + dy * i / 10 }]))
      if (i >= 2) await Promise.all(sent)
    }
    await Promise.all([...sent, touch('touchEnd', [])])
  }

  for (const [width, height] of [[320, 568], [390, 844]]) {
    for (const [i, name] of ['price', 'error', 'forecast'].entries()) {
      test(`a finger swiping down over the ${name} chart scrolls the page at ${width}px`, async (t) => {
        const app = await open(t, width)
        await SCREENS.results(app)
        await app.page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
        const { x, y, top } = await app.evaluate(`(() => {
          const plot = document.querySelectorAll('table')[${i}].rows[0].cells[1]
          plot.scrollIntoView({ block: 'center' })
          const r = plot.getBoundingClientRect()
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, top: scrollY }
        })()`)
        await finger(app, x, y, 100) // down, as the last chart is at the end of the page
        await app.waitFor(`scrollY < ${top} - 50`, 'the page stays put')
      })
    }
  }

  // Chrome cancels a touch when it takes it over, here to go back or forward in the history
  for (const [i, name] of ['price', 'error', 'forecast'].entries()) {
    test(`a finger swiping sideways over the ${name} chart is not taken as Back or Forward`, async (t) => {
      const app = await open(t, 390)
      await SCREENS.results(app)
      await app.page('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
      await app.evaluate(`addEventListener('pointercancel', () => { window.taken = true }, true)`)
      const middles = await app.evaluate(`(() => {
        const [prices, dates] = document.querySelectorAll('table')[${i}].rows
        prices.scrollIntoView({ block: 'center' })
        return Object.entries({ plot: prices.cells[1], 'price axis': prices.cells[2], 'date axis': dates.cells[1] }).map(([part, el]) => {
          const r = el.getBoundingClientRect()
          return { part, x: r.x + r.width / 2, y: r.y + r.height / 2 }
        })
      })()`)
      for (const { part, x, y } of middles) {
        for (const dx of [-120, 30]) {
          await finger(app, x, y, 0, dx)
          assert.equal(await app.evaluate('!!window.taken'), false, `${part}, ${dx}px`)
        }
      }
    })
  }

  test('the cursor ring follows a mouse but does not appear where a finger taps', async (t) => {
    const app = await open(t, 1280)
    const ring = () => app.evaluate(`(() => {
      const { x, y, width } = document.querySelector('div[style*="99999"]').getBoundingClientRect()
      return [Math.round(x + width / 2), Math.round(y + width / 2)]
    })()`)
    await app.evaluate(`addEventListener('click', () => { window.tapped = true })`)
    await finger(app, 200, 300)
    await app.waitFor('window.tapped', 'the tap did nothing')
    await finger(app, 200, 300, 8)
    await new Promise((r) => setTimeout(r, 1000))
    assert.deepEqual(await ring(), [-200, -200])

    await app.page('Emulation.setTouchEmulationEnabled', { enabled: false })
    await app.page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400, y: 500 })
    await new Promise((r) => setTimeout(r, 1000))
    assert.deepEqual(await ring(), [400, 500])
  })

  const RING = `document.querySelector('div[style*="99999"]')`
  const LINES = `document.querySelector('canvas[style*="fixed"]')`
  // How often the page runs animation code, and draws the background, in one second
  const work = ({ evaluate }) => evaluate(`(async () => {
    const ctx = ${LINES}.getContext('2d')
    const frame = window.requestAnimationFrame
    const count = { frames: 0, draws: 0 }
    ctx.fillRect = function (...args) { count.draws++; return CanvasRenderingContext2D.prototype.fillRect.apply(this, args) }
    window.requestAnimationFrame = (f) => frame((now) => { count.frames++; f(now) })
    await new Promise((r) => setTimeout(r, 1000))
    window.requestAnimationFrame = frame
    delete ctx.fillRect
    return count
  })()`)
  const mouse = ({ page }, x, y) => page('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

  test('the cursor ring is out of sight before the mouse moves and after it leaves', async (t) => {
    const app = await open(t, 1280)
    // Where the ring has been since the last call, as [x, y] of its centre
    await app.page('Page.addScriptToEvaluateOnNewDocument', { source: `
      const path = []
      window.ringPath = () => path.splice(0)
      new MutationObserver(() => {
        const ring = ${RING}?.getBoundingClientRect()
        if (ring) path.push([Math.round(ring.x + 18), Math.round(ring.y + 18)])
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] })` })
    await app.page('Page.reload')
    await app.waitFor(`!!window.ringPath && !!${RING}`, 'app did not load again')
    const path = async () => {
      await new Promise((r) => setTimeout(r, 1200))
      return app.evaluate('ringPath()')
    }
    assert.deepEqual((await path()).filter(([x, y]) => x > -18 && y > -18), [], 'the ring shows before the mouse moves')

    for (const [x, y] of [[900, 600], [300, 700]]) {
      await mouse(app, x, y)
      const shown = await path()
      assert.ok(shown.length > 0, 'the ring did not come')
      assert.deepEqual(shown.filter((at) => at[0] !== x || at[1] !== y), [], 'the ring flies in from elsewhere')
      await mouse(app, -20, 300)
      assert.deepEqual((await path()).at(-1), [-200, -200], 'the ring stays behind')
    }
  })

  // Back shows the page as it was left, with the ring where the mouse was then
  test('the cursor ring is out of sight when Back returns to the page', async (t) => {
    const app = await open(t, 1280)
    // Vite's own connection, which the built page does not have, reloads the page after Back
    await app.page('Page.addScriptToEvaluateOnNewDocument', { source: 'window.WebSocket = EventTarget; window.fresh = true' })
    await app.page('Page.reload')
    await app.waitFor(`!!window.fresh && !!${RING}`, 'app did not load again')
    await app.evaluate(`addEventListener('pageshow', (e) => {
      window.kept = e.persisted
      window.shownAt = ${RING}.style.transform // before anything is drawn again
    })`)
    const at = (place) => app.waitFor(`${RING}.style.transform === 'translate(${place})'`, `the ring is not at ${place}`)
    await mouse(app, 400, 500)
    await at('400px, 500px')
    await app.page('Page.navigate', { url: `${url}src/styles/global.css` })
    await app.waitFor(`location.pathname.endsWith('.css')`, 'the page was not left')
    await app.evaluate(`void setTimeout(() => history.back())`)
    await app.waitFor('window.kept', 'Back did not return, or the browser loaded the page anew')
    assert.equal(await app.evaluate('window.shownAt'), 'translate(-200px, -200px)')
    await at('-200px, -200px')
    await mouse(app, 900, 600)
    await at('900px, 600px')
  })

  for (const ratio of [1, 1.5, 2, 3]) {
    // More than 2 can't be seen in these faint lines, and costs a phone a lot of drawing
    const sharp = Math.min(ratio, 2)
    test(`the background is drawn at ${sharp} dots per pixel on a screen with ${ratio}`, async (t) => {
      const app = await open(t, 390)
      const size = () => app.evaluate(`[${LINES}.width, ${LINES}.height, ${LINES}.clientWidth, ${LINES}.clientHeight]`)
      for (const [width, height] of [[390, 844], [844, 390], [390, 844]]) {
        await app.page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: ratio, mobile: true })
        await new Promise((r) => setTimeout(r, 400))
        assert.deepEqual(await size(), [width * sharp, height * sharp, width, height])
      }
    })
  }

  // Moving a window to another screen can change this without a resize event
  test('the background gets sharp again on a denser screen', async (t) => {
    const app = await open(t, 1280)
    for (const ratio of [2, 1, 1.5]) {
      await app.page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: ratio, mobile: false })
      await app.waitFor(`devicePixelRatio === ${ratio}`, 'the screen did not change')
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(await app.evaluate(`${LINES}.width / innerWidth`), ratio)
      assert.ok(await app.evaluate(`${LINES}.getContext('2d').getImageData(5, 5, 1, 1).data[3] === 255`), 'the background is empty')
    }
  })

  describe('with reduced motion', () => {
    const reduce = ({ page }, value = 'reduce') => page('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    })
    // Whether a canvas looks different after a while
    const changes = ({ evaluate }, canvas) => evaluate(`(async () => {
      const before = ${canvas}.toDataURL()
      await new Promise((r) => setTimeout(r, 400))
      return ${canvas}.toDataURL() !== before
    })()`)

    test('the background lines stand still, and still follow the theme and the window', async (t) => {
      const app = await open(t, 390)
      const lines = `document.querySelector('canvas[style*="fixed"]')`
      assert.equal(await changes(app, lines), true, 'the lines should move without the setting')
      await reduce(app)
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(await changes(app, lines), false, 'the lines move')

      const colours = async () => app.evaluate(`(() => {
        const { data } = ${lines}.getContext('2d').getImageData(0, 0, ${lines}.width, ${lines}.height)
        let light = 0
        for (let i = 0; i < data.length; i += 4) if (data[i] > 127) light++
        return { width: ${lines}.width, light: light / (data.length / 4) }
      })()`)
      assert.ok((await colours()).light < 0.5)
      await app.evaluate(`[...document.querySelectorAll('nav button, #mobile-menu button')].find((b) => /light/i.test(b.textContent)).click()`)
      await new Promise((r) => setTimeout(r, 300))
      assert.ok((await colours()).light > 0.5, 'the background does not follow the theme')
      await app.page('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true })
      await new Promise((r) => setTimeout(r, 300))
      const turned = await colours()
      assert.equal(turned.width, 844)
      assert.ok(turned.light > 0.5, 'the background is still dark')

      await reduce(app, 'no-preference')
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(await changes(app, lines), true, 'the lines should move again')
    })

    test('nothing is drawn while nothing moves', async (t) => {
      const app = await open(t, 1280)
      await reduce(app)
      await new Promise((r) => setTimeout(r, 500))
      assert.deepEqual(await work(app), { frames: 0, draws: 0 }, 'before the mouse moves')
      const arrived = (x) => app.waitFor(`${RING}.style.transform === 'translate(${x}px, 500px)'`, 'the ring did not arrive')
      await mouse(app, 400, 500)
      await arrived(400)
      await mouse(app, 900, 500)
      assert.ok((await work(app)).frames > 5, 'the ring does not follow the mouse')
      await arrived(900)
      assert.deepEqual(await work(app), { frames: 0, draws: 0 }, 'after the mouse stops')

      await reduce(app, 'no-preference')
      await new Promise((r) => setTimeout(r, 100))
      const { frames, draws } = await work(app)
      assert.ok(draws > 5, 'the lines should move again')
      assert.ok(frames <= draws + 1, `${frames} frames for ${draws} drawings of the lines: the resting ring still runs`)
    })

    for (const [width, height] of [[320, 568], [390, 844]]) {
      test(`the background canvas returns to the portrait size after rotating with results at ${width}px`, async (t) => {
        const app = await open(t, width)
        await app.page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
        await reduce(app)
        await SCREENS.results(app)
        const size = () => app.evaluate(`(() => {
          const canvas = document.querySelector('canvas[style*="fixed"]')
          const rect = canvas.getBoundingClientRect()
          return {
            viewport: [innerWidth, innerHeight],
            bitmap: [canvas.width, canvas.height],
            css: [Math.round(rect.width), Math.round(rect.height)],
          }
        })()`)
        await app.page('Emulation.setDeviceMetricsOverride', { width: height, height: width, deviceScaleFactor: 1, mobile: true })
        await app.waitFor(`document.querySelector('table').getBoundingClientRect().width > ${width}`, 'charts did not widen in landscape')
        assert.deepEqual(await size(), { viewport: [height, width], bitmap: [height, width], css: [height, width] })

        await app.page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true })
        await app.waitFor(`document.querySelector('table').getBoundingClientRect().width < ${width}`, 'charts did not shrink in portrait')
        await new Promise((r) => setTimeout(r, 300))
        assert.deepEqual(await size(), { viewport: [width, height], bitmap: [width, height], css: [width, height] })
      })
    }

    for (const when of ['before', 'while']) test(`the charts are drawn at once, turned on ${when} they are drawn`, async (t) => {
      const app = await open(t, 390)
      if (when === 'before') await reduce(app)
      const dates = Array.from({ length: 300 }, (_, i) => new Date(Date.UTC(2023, 0, 2 + i)).toISOString().slice(0, 10))
      const actual = dates.map((_, i) => 100 + 10 * Math.sin(i / 9))
      await app.backend({ predict: {
        ...PREDICTION, dates, actual, predicted: actual.map((v) => v + 1), error: actual.map(() => 1),
        last_known_date: '2023-12-01', last_known_close: 101,
        forecast_dates: ['2023-12-04', '2023-12-05'], forecast: [102, 103],
      } })
      await SCREENS.results(app)
      if (when === 'while') await reduce(app)
      // Point by point, 300 of them take over nine seconds
      const plot = (i) => `document.querySelectorAll('table')[${i}].rows[0].cells[1].querySelector('canvas')`
      const end = Date.now() + 4000
      for (const i of [0, 1, 2]) {
        while (await changes(app, plot(i))) assert.ok(Date.now() < end, `chart ${i + 1} is still being drawn`)
      }
      const colours = await app.evaluate(`[0, 1, 2].map((i) => {
        const canvas = document.querySelectorAll('table')[i].rows[0].cells[1].querySelector('canvas')
        const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
        let count = 0
        for (let p = 0; p < data.length; p += 4) if (Math.max(...data.slice(p, p + 3)) - Math.min(...data.slice(p, p + 3)) > 80) count++
        return count
      })`)
      assert.ok(colours.every((count) => count > 100), `a chart has no line: ${colours}`)
    })
  })
})
