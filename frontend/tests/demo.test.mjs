// Builds the frontend with VITE_DEMO=1, serves it with vite preview, and checks the
// demo experience in an installed Chrome or Edge (headless) at 390px and 1280px wide.
// Run from frontend/: node --test tests/demo.test.mjs
// Set SCREENSHOT_DIR to a folder to save screenshots for visual review.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, preview } from 'vite'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BANNER = 'Demo with made-up sample data. Not real prices, not investment advice.'
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR

const BROWSERS = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]

let outDir, server, browser, socket, profile, url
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

  outDir = mkdtempSync(join(tmpdir(), 'demo-preview-'))
  const prev = process.env.VITE_DEMO
  process.env.VITE_DEMO = '1'
  try {
    await build({
      root: ROOT,
      logLevel: 'error',
      build: { outDir, emptyOutDir: true },
    })
  } finally {
    if (prev === undefined) delete process.env.VITE_DEMO
    else process.env.VITE_DEMO = prev
  }

  server = await preview({
    root: ROOT,
    logLevel: 'error',
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  })
  url = server.resolvedUrls.local[0]

  profile = mkdtempSync(join(tmpdir(), 'demo-test-'))
  browser = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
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
  if (server) server.httpServer?.close()
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  if (outDir) rmSync(outDir, { recursive: true, force: true })
})

async function openPage(t, width, height) {
  const { browserContextId } = await send('Target.createBrowserContext')
  t.after(() => send('Target.disposeBrowserContext', { browserContextId }))
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const page = (method, params) => send(method, params, sessionId)

  const requests = []
  const consoleErrors = []
  socket.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data)
    if (msg.sessionId !== sessionId) return
    if (msg.method === 'Network.requestWillBeSent') {
      requests.push(msg.params.request.url)
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '))
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params.exceptionDetails.text)
    }
  })

  await page('Network.enable')
  await page('Runtime.enable')
  await page('Page.enable')
  await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 })

  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await page('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description)
    return result.value
  }
  const waitFor = async (expression, message) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.fail(message)
  }
  const checkBanner = async (view) => {
    const result = await evaluate(`(() => {
      const header = document.querySelector('header')
      const banner = [...document.querySelectorAll('*')].find((el) => el.children.length === 0 && el.textContent.trim() === ${JSON.stringify(BANNER)})
      if (!banner) return { found: false }
      const br = banner.getBoundingClientRect()
      const hr = header.getBoundingClientRect()
      const nav = header.querySelector('nav').getBoundingClientRect()
      return {
        found: true,
        visible: br.width > 0 && br.height > 0 && br.top >= 0,
        belowNav: br.top >= nav.bottom - 1,
        headerBottom: hr.bottom,
        contentTop: [...document.querySelectorAll('main *')].find((el) => !el.children.length && el.textContent.startsWith('Stock Forecast')).getBoundingClientRect().top + scrollY,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }
    })()`)
    assert.equal(result.found, true, `banner not found on ${view} at ${width}px`)
    assert.equal(result.visible, true, `banner not visible on ${view} at ${width}px`)
    assert.equal(result.belowNav, true, `banner overlaps nav on ${view} at ${width}px`)
    assert.ok(result.contentTop >= result.headerBottom, `header covers the title on ${view} at ${width}px`)
    assert.equal(result.scrollWidth, result.clientWidth, `sideways scroll on ${view} at ${width}px`)
  }
  // A real mouse click, so a button that something covers does not count as working
  const clickButton = async (text) => {
    const spot = await evaluate(`(() => {
      const button = [...document.querySelectorAll('main button')].find((b) => b.textContent.includes(${JSON.stringify(text)}))
      button.scrollIntoView({ block: 'nearest' })
      const { left, top, width, height } = button.getBoundingClientRect()
      const x = left + width / 2, y = top + height / 2
      return { x, y, onTop: button.contains(document.elementFromPoint(x, y)) }
    })()`)
    assert.ok(spot.onTop, `${text} is covered at ${width}px`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page('Input.dispatchMouseEvent', { type, x: spot.x, y: spot.y, button: 'left', clickCount: 1 })
    }
  }
  const shot = async (name) => {
    if (!SCREENSHOT_DIR) return
    await new Promise((resolve) => setTimeout(resolve, 2500)) // the page fades in and the charts draw themselves
    mkdirSync(SCREENSHOT_DIR, { recursive: true })
    const { data } = await page('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(SCREENSHOT_DIR, `${name}-${width}.png`), Buffer.from(data, 'base64'))
  }

  await page('Page.navigate', { url })
  await waitFor(`!!document.querySelector('main input')`, 'app did not load')
  await evaluate(`Promise.all(document.querySelector('main').getAnimations().map((a) => a.finished)).then(() => true)`)

  return { page, evaluate, waitFor, checkBanner, clickButton, shot, requests, consoleErrors }
}

describe('demo site', () => {
  for (const [width, height] of [[320, 480], [390, 900], [1280, 900]]) {
    test(`works offline with sample buttons, unknown ticker, and reload at ${width}x${height}px`, async (t) => {
      const app = await openPage(t, width, height)

      // Start page
      await app.checkBanner('start page')
      assert.equal(await app.evaluate(`document.querySelector('main input').placeholder`), 'DEMO1')
      await app.shot('start')

      // Load each sample by its start-page button (go back home via StockSignal link between samples)
      for (const ticker of ['DEMO1', 'DEMO2', 'DEMO3']) {
        await app.waitFor(
          `!![...document.querySelectorAll('main button')].find((b) => b.textContent.includes(${JSON.stringify(ticker)}))`,
          `missing start-page button for ${ticker}`,
        )
        if (ticker === 'DEMO1') {
          await app.evaluate(`[...document.querySelectorAll('main button')].find((b) => b.textContent.includes('DEMO1')).focus()`)
          for (const type of ['keyDown', 'keyUp']) {
            await app.page('Input.dispatchKeyEvent', {
              type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
              ...(type === 'keyDown' ? { text: '\r' } : {}),
            })
          }
        } else {
          await app.clickButton(ticker)
        }
        await app.waitFor(
          `(() => { const t = document.querySelector('main').innerText.toLowerCase(); return t.includes('stock forecast: ${ticker.toLowerCase()}') && t.includes('7-day forecast') })()`,
          `${ticker} did not load`,
        )
        // Export button must not be rendered in demo
        assert.equal(
          await app.evaluate(`!![...document.querySelectorAll('main button')].find((b) => b.textContent.includes('Export'))`),
          false,
          'Export button must be hidden in demo mode',
        )
        // Metrics note must be visible
        assert.equal(
          await app.evaluate(`document.querySelector('main').innerText.toLowerCase().includes('made-up') || document.querySelector('main').innerText.toLowerCase().includes('made up')`),
          true,
          'metrics demo note missing',
        )
        await app.checkBanner(ticker)
        if (ticker === 'DEMO1') {
          await app.shot('sample')
          assert.equal(
            await app.evaluate(`document.activeElement === document.querySelector('main input')`),
            true,
            'keyboard sample selection must move focus to the ticker input',
          )
        }

        // Return to start page via navbar wordmark
        await app.evaluate(`document.querySelector('header a').click()`)
        await app.waitFor(
          `!![...document.querySelectorAll('main button')].find((b) => b.textContent.includes('DEMO1')) && document.querySelector('main').innerText.toLowerCase().includes('stock forecast')`,
          'did not return to start page',
        )
      }

      // Unknown ticker
      await app.evaluate(`document.querySelector('main input').focus()`)
      await app.evaluate(`document.querySelector('main input').select()`)
      await app.page('Input.insertText', { text: 'AAPL' })
      await app.clickButton('Load')
      await app.waitFor(
        `document.querySelector('main [role=alert]')?.textContent.includes('DEMO1')`,
        'unknown ticker message missing sample names',
      )
      await app.checkBanner('unknown ticker')
      await app.shot('unknown')

      // Reload
      await app.page('Page.reload')
      await app.waitFor(`!!document.querySelector('main input')`, 'app did not reload')
      await app.checkBanner('after reload')

      // Zero requests to port 8000 and zero console errors
      assert.deepEqual(
        app.requests.filter((u) => u.includes(':8000')),
        [],
        'demo made requests to port 8000',
      )
      assert.deepEqual(app.consoleErrors, [], 'console errors occurred')
    })
  }
})
