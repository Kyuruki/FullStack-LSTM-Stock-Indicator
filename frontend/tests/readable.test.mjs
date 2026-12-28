// Draws the real dashboard in an installed Chrome or Edge (headless) with made-up API
// replies, and checks that its text can be read over the animated lines, that nothing
// overlaps or jumps when training starts and ends, and what a screen reader is told.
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
function instrument(theme, prediction) {
  localStorage.setItem('theme', theme)
  localStorage.setItem('watchlist', JSON.stringify({ pinned: ['AAPL'], recents: ['NVDA'] }))
  window.backend = { predict: prediction, offline: false, status: 'training', hold: false }
  window.fetch = async (address) => {
    const path = new URL(address).pathname
    if (window.backend.offline) throw new TypeError('Failed to fetch')
    while (window.backend.hold && path === '/predict') await new Promise((r) => setTimeout(r, 20))
    return new Response(JSON.stringify(path === '/predict' ? window.backend.predict
      : path === '/status' ? { status: window.backend.status, progress: 40 } : { status: 'started' }))
  }
}

/** Opens the dashboard at `width` and returns what is needed to use and look at it. */
async function open(t, width, theme = 'dark') {
  const { browserContextId } = await send('Target.createBrowserContext')
  t.after(() => send('Target.disposeBrowserContext', { browserContextId }))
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
    source: `(${instrument})(${JSON.stringify(theme)}, ${JSON.stringify(PREDICTION)})`,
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
  const shows = (text) => waitFor(`document.querySelector('main').innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`, `the page does not show "${text}"`)
  const backend = (changes) => evaluate(`void Object.assign(window.backend, ${JSON.stringify(changes)})`)
  return { page, evaluate, waitFor, press, type, shows, backend }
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
          assert.ok(share > (name === 'results' ? 0.05 : 0.6), `only ${share} of the page still shows the animation`)
        })
      }
    }

    test(`progress, notes and errors stand out from the page, ${theme}`, async (t) => {
      for (const [name, text] of [
        ['training', 'Training model'],
        ['training', '1000 epochs'],
        ['untrained', 'No model found'],
        ['a failed load with another ticker typed', 'Cannot reach backend'],
      ]) {
        const app = await open(t, 390, theme)
        await SCREENS[name](app)
        const contrast = await app.evaluate(`(() => {
          const el = [...document.querySelectorAll('main p, main span')].find((e) => e.textContent.includes('${text}'))
          const light = (color) => {
            const [r, g, b] = color.match(/[\\d.]+/g).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
            return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
          }
          const pair = [light(getComputedStyle(el).color), light(getComputedStyle(document.body).backgroundColor)]
          return Math.max(...pair) / Math.min(...pair)
        })()`)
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
  }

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
})
