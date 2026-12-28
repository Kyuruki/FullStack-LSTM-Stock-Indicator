// Drives the real app in an installed Chrome or Edge (headless), because Tab order
// depends on real CSS. Run from frontend/: node --test tests/Navbar.test.mjs
// Set CHROME_PATH if the browser is not in a standard location.
import { test, before, after, beforeEach, afterEach } from 'node:test'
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

const KEYS = {
  Tab:    { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Enter:  { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
}

let server, browser, socket, profile, url, sessionId, browserContextId
let nextId = 0
const pending = new Map()

function send(method, params = {}) {
  const id = ++nextId
  socket.send(JSON.stringify({ id, method, params, sessionId }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

async function evaluate(expression) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  })
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description)
  return result.value
}

async function waitFor(expression, message) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(message)
}

async function press(name) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', ...KEYS[name] })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS[name] })
}

async function click(selector) {
  const point = await evaluate(`(() => {
    const r = document.querySelector('${selector}').getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
  }
}

async function resize(width) {
  await send('Emulation.setDeviceMetricsOverride', {
    width, height: 844, deviceScaleFactor: 1, mobile: false,
  })
  await waitFor(`innerWidth === ${width}`, 'viewport did not resize')
  // Let the page render at the new size before checking focus.
  await evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`)
}

async function load(width) {
  await resize(width)
  await send('Page.navigate', { url })
  await waitFor(`location.href !== 'about:blank' && !!document.querySelector('.hamburger-btn')`, 'app did not load')
}

const MENU = `document.querySelector('.mobile-menu')`
const HAMBURGER = `document.querySelector('.hamburger-btn')`
const FOCUS_IN_MENU = `${MENU}.contains(document.activeElement)`
const FOCUS_ON_HAMBURGER = `document.activeElement === ${HAMBURGER}`
const FOCUS_ON_DESKTOP_THEME = `document.activeElement.matches('.desktop-nav button')`
// The closed menu keeps its 1px top border.
const menuOpen = () => waitFor(`${MENU}.offsetHeight > 40`, 'menu did not open')
const menuClosed = () => waitFor(`${MENU}.offsetHeight <= 1`, 'menu did not close')

before(async () => {
  const executable = BROWSERS.find((path) => path && existsSync(path))
  assert.ok(executable, 'No Chrome or Edge found; set CHROME_PATH')

  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    logLevel: 'error', cacheDir: 'node_modules/.vite-test/Navbar',
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  url = `http://127.0.0.1:${server.httpServer.address().port}/`

  profile = mkdtempSync(join(tmpdir(), 'navbar-test-'))
  browser = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--disable-background-networking',
    // Keep the test offline (web fonts are not needed).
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
    sessionId = undefined
    send('Browser.close').catch(() => {})
    await exited
  } else {
    browser?.kill()
  }
  await server?.close()
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

beforeEach(async () => {
  // Fresh context per test: clean localStorage and focus.
  sessionId = undefined
  ;({ browserContextId } = await send('Target.createBrowserContext'))
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId })
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
})

afterEach(async () => {
  sessionId = undefined
  await send('Target.disposeBrowserContext', { browserContextId })
})

test('Tab skips the closed menu and moves on to the page', async () => {
  await load(390)
  for (let i = 0; i < 10; i++) {
    await press('Tab')
    assert.equal(await evaluate(FOCUS_IN_MENU), false, `Tab ${i + 1} landed in the closed menu`)
    if (await evaluate(`document.activeElement.matches('main input')`)) return
  }
  assert.fail('Tab never reached the ticker input')
})

test('Tab skips the menu while it is still sliding shut', async () => {
  await load(390)
  await click('.hamburger-btn')
  await menuOpen()
  // Slow the slide down so the key press reliably lands in the middle of it.
  await send('Animation.enable')
  await send('Animation.setPlaybackRate', { playbackRate: 0.1 })
  await press('Enter')
  await waitFor(`${MENU}.getAnimations().length > 0`, 'menu must still animate shut')
  await press('Tab')
  assert.equal(await evaluate(`${MENU}.offsetHeight > 1`), true, 'Tab must land mid-slide')
  assert.equal(await evaluate(FOCUS_IN_MENU), false, 'Tab landed in the closing menu')
  await send('Animation.setPlaybackRate', { playbackRate: 1 })
  await menuClosed()
  assert.equal(await evaluate(`document.activeElement.matches('main input')`), true)
})

test('hamburger exposes the menu state and the menu it controls', async () => {
  await load(390)
  const expanded = `${HAMBURGER}.getAttribute('aria-expanded')`
  assert.equal(await evaluate(expanded), 'false')
  assert.equal(
    await evaluate(`document.getElementById(${HAMBURGER}.getAttribute('aria-controls')) === ${MENU}`),
    true,
  )
  await click('.hamburger-btn')
  await menuOpen()
  assert.equal(await evaluate(expanded), 'true')
  await click('.hamburger-btn')
  await menuClosed()
  assert.equal(await evaluate(expanded), 'false')
})

test('Escape closes the menu and returns focus from it to the hamburger', async () => {
  await load(390)
  await click('.hamburger-btn')
  await menuOpen()
  await press('Tab')
  assert.equal(await evaluate(FOCUS_IN_MENU), true, 'open menu must be reachable with Tab')
  await press('Escape')
  await menuClosed()
  assert.equal(await evaluate(FOCUS_ON_HAMBURGER), true)
})

test('Escape closes the menu without taking focus from the page', async () => {
  await load(390)
  await click('.hamburger-btn')
  await menuOpen()
  await click('main input')
  await press('Escape')
  await menuClosed()
  assert.equal(await evaluate(`document.activeElement.matches('main input')`), true)
})

test('choosing a theme from the menu closes it and keeps a visible focus', async () => {
  await load(390)
  await click('.hamburger-btn')
  await menuOpen()
  await press('Tab')
  await press('Enter')
  await menuClosed()
  assert.equal(await evaluate(`document.documentElement.dataset.theme`), 'light')
  assert.equal(await evaluate(FOCUS_ON_HAMBURGER), true)
})

for (const [where, tabs] of [['the hamburger', 0], ['the menu', 1]]) {
  test(`widening past the breakpoint closes the menu and keeps focus visible from ${where}`, async () => {
    await load(767)
    await click('.hamburger-btn')
    await menuOpen()
    for (let i = 0; i < tabs; i++) await press('Tab')
    assert.equal(await evaluate(tabs ? FOCUS_IN_MENU : FOCUS_ON_HAMBURGER), true)

    await resize(768)
    assert.equal(await evaluate(`${HAMBURGER}.getAttribute('aria-expanded')`), 'false')
    assert.equal(await evaluate(FOCUS_ON_DESKTOP_THEME), true, 'focus must move to the visible theme button')

    await resize(767)
    assert.equal(await evaluate(`${MENU}.offsetHeight <= 1`), true, 'menu must stay closed when narrowing again')
  })
}

test('narrowing past the breakpoint moves focus from the hidden theme button to the hamburger', async () => {
  await load(768)
  await click('.desktop-nav button')
  assert.equal(await evaluate(FOCUS_ON_DESKTOP_THEME), true)
  await resize(767)
  assert.equal(await evaluate(FOCUS_ON_HAMBURGER), true)
})

test('focus stays visible over repeated breakpoint crossings', async () => {
  await load(390)
  // Whether the blur or the media query event comes first depends on speed; cover the slow order.
  await send('Emulation.setCPUThrottlingRate', { rate: 6 })
  for (let round = 1; round <= 3; round++) {
    for (const tabs of [0, 1]) {
      await evaluate(`${HAMBURGER}.focus()`)
      await press('Enter')
      await menuOpen()
      for (let i = 0; i < tabs; i++) await press('Tab')
      const step = `round ${round}, focus ${tabs ? 'in the menu' : 'on the hamburger'}`
      await resize(844)
      assert.equal(await evaluate(FOCUS_ON_DESKTOP_THEME), true, `widening: ${step}`)
      await resize(390)
      assert.equal(await evaluate(FOCUS_ON_HAMBURGER), true, `narrowing: ${step}`)
    }
  }
})

test('crossing the breakpoint leaves focus in the page alone', async () => {
  await load(767)
  await click('.hamburger-btn')
  await menuOpen()
  await click('main input')
  await resize(768)
  assert.equal(await evaluate(`${HAMBURGER}.getAttribute('aria-expanded')`), 'false')
  assert.equal(await evaluate(`document.activeElement.matches('main input')`), true)
})

test('small screens hide the desktop theme button', async () => {
  const display = `getComputedStyle(document.querySelector('.desktop-nav')).display`
  await load(767)
  assert.equal(await evaluate(display), 'none')
  await resize(768)
  assert.equal(await evaluate(display), 'flex')
})

test('desktop shows only the inline theme button', async () => {
  await load(1280)
  assert.equal(await evaluate(`getComputedStyle(${HAMBURGER}).display`), 'none')
  assert.equal(await evaluate(`getComputedStyle(${MENU}).display`), 'none')
  await click('.desktop-nav button')
  await waitFor(`document.documentElement.dataset.theme === 'light'`, 'theme did not change')
})
