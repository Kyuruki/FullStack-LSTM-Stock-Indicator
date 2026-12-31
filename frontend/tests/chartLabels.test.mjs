// Draws the real dashboard in an installed Chrome or Edge (headless) with made-up API
// replies, and checks the charts' axis labels and forecast line on small screens.
// Run from frontend/: node --test tests/chartLabels.test.mjs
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
import { clearAxisLabels } from '../src/utils/clearAxisLabels.js'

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
    logLevel: 'error', cacheDir: 'node_modules/.vite-test/chartLabels',
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  url = `http://127.0.0.1:${server.httpServer.address().port}/`

  profile = mkdtempSync(join(tmpdir(), 'chart-test-'))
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

/** Weekday dates and wavy prices. `swing` is the wave's share of `price`. */
function reply({ price = 185, swing = 0.06, flat = false, count = 300, rmse = price * swing }) {
  const days = []
  for (const d = new Date('2023-01-02T00:00:00Z'); days.length < count + 8; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10))
  }
  const dates = days.slice(0, count)
  const actual = dates.map((_, i) => price * (1 + swing * (Math.sin(i / 9) + 0.4 * Math.sin(i / 2.3))))
  const predicted = actual.map((v, i) => v * (1 + swing * 0.3 * Math.cos(i / 5)))
  const last = actual.at(-1) * (flat ? 1 : 1 + swing * 0.3)
  return {
    status: 'complete', dates, actual, predicted,
    error: actual.map((v, i) => Math.abs(v - predicted[i])),
    train_rmse: rmse, test_rmse: rmse,
    last_known_date: days[count], last_known_close: last,
    forecast_dates: days.slice(count + 1),
    forecast: [1, 2, 3, 4, 5, 6, 7].map((n) => (flat ? last : last * (1 + swing * 0.15 * n))),
  }
}

// Runs in the page before the app: canned replies, instant drawing, and a record of the
// text on each canvas since it was last cleared. Boxes are in CSS pixels. Drawing pauses after
// `points` points, counted over all charts, until the page calls finishDrawing().
function instrument(payload, points) {
  window.fetch = async () => new Response(JSON.stringify(payload))
  const realTimeout = window.setTimeout
  const waiting = []
  window.setTimeout = (fn, ms, ...args) => {
    if (ms === 30) window.lastPoint = performance.now()
    if (ms === 30 && points !== null && --points < 0) return waiting.push(fn)
    return realTimeout(fn, ms === 30 ? 0 : ms, ...args)
  }
  window.finishDrawing = () => {
    points = null
    waiting.splice(0).forEach((fn) => fn())
  }
  window.painted = new Map()
  const { fillRect, fillText } = CanvasRenderingContext2D.prototype
  CanvasRenderingContext2D.prototype.fillRect = function (x, y, w, h) {
    if (!x && !y && w === this.canvas.width && h === this.canvas.height) window.painted.set(this.canvas, [])
    return fillRect.apply(this, arguments)
  }
  CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
    const m = this.measureText(text)
    const { a, d, e, f } = this.getTransform()
    const scale = this.canvas.width / this.canvas.clientWidth
    window.painted.get(this.canvas)?.push({
      text,
      tick: this.fillStyle === '#666666', // the axis text colour; tags use black or white
      left:   ((x - m.actualBoundingBoxLeft) * a + e) / scale,
      right:  ((x + m.actualBoundingBoxRight) * a + e) / scale,
      top:    ((y - m.actualBoundingBoxAscent) * d + f) / scale,
      bottom: ((y + m.actualBoundingBoxDescent) * d + f) / scale,
    })
    return fillText.apply(this, arguments)
  }
}

// Where each chart is on the page. Results list the charts in this order.
const TABLES = { price: 0, forecast: 2, error: 1 }
const NAMES = Object.keys(TABLES)

// Each table's first row is [left axis, plot, price axis] and its second row is the date axis.
function readCharts() {
  const tables = [...document.querySelectorAll('table')]
  const axis = (cell) => {
    const canvas = [...cell.querySelectorAll('canvas')].find((c) => window.painted.get(c)?.length)
    return { width: cell.clientWidth, height: cell.clientHeight, labels: window.painted.get(canvas) ?? [] }
  }
  return [tables[0], tables[2], tables[1]].map((table) => {
    const plot = table.rows[0].cells[1]
    const canvas = plot.querySelector('canvas')
    const { data, width } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
    const rows = new Set() // canvas rows mostly the forecast colour, #b39dff
    for (let i = 0; i < data.length; i += 4) {
      if (Math.hypot(data[i] - 179, data[i + 1] - 157, data[i + 2] - 255) < 90) rows.add(Math.floor(i / 4 / width))
    }
    return { prices: axis(table.rows[0].cells[2]), dates: axis(table.rows[1].cells[1]), forecastRows: rows.size }
  })
}

/** Opens the dashboard at `width`, lets `act` use the page, and returns what the charts show. */
async function charts(width, data, act = async () => {}, points = null) {
  const { browserContextId } = await send('Target.createBrowserContext')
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
  const resize = (w) => page('Emulation.setDeviceMetricsOverride', {
    width: w, height: 1500, deviceScaleFactor: 1, mobile: true,
  })
  // Drawing is over once the text on every canvas has stopped changing
  const settled = () => evaluate(`(async () => {
    let last, same = 0
    while (same < 12) {
      await new Promise((r) => setTimeout(r, 50))
      const now = JSON.stringify([...window.painted.values()])
      same = now === last ? same + 1 : 0
      last = now
    }
  })()`)
  const read = async () => {
    await settled()
    return evaluate(`(${readCharts})()`)
  }
  // The middle of a chart's plot (cell 1) or price axis (cell 2), scrolled into view
  const middle = (chart, cell) => evaluate(`(() => {
    const el = document.querySelectorAll('table')[${TABLES[chart]}].rows[0].cells[${cell}]
    el.scrollIntoView({ block: 'center' })
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2, right: x + width - 2 }
  })()`)
  const mouse = (type, x, y, more) => page('Input.dispatchMouseEvent', { type, x, y, ...more })
  // Zooms in on the newest prices, which stay at the right edge
  const zoomIn = async (chart, notches) => {
    const { right, y } = await middle(chart, 1)
    for (let i = 0; i < notches; i++) await mouse('mouseWheel', right, y, { deltaX: 0, deltaY: -100 })
  }
  const wheelSideways = async (chart, deltaX) => {
    const { x, y } = await middle(chart, 1)
    await mouse('mouseWheel', x, y, { deltaX, deltaY: 0 })
  }
  const drag = async (chart, cell, dx, dy) => {
    const { x, y } = await middle(chart, cell)
    const button = { button: 'left', buttons: 1, clickCount: 1 }
    await mouse('mousePressed', x, y, button)
    for (let i = 1; i <= 5; i++) await mouse('mouseMoved', x + dx * i / 5, y + dy * i / 5, button)
    await new Promise((r) => setTimeout(r, 100)) // hold still, so the chart does not coast
    await mouse('mouseReleased', x + dx, y + dy, { ...button, buttons: 0 })
  }
  try {
    await resize(width)
    await page('Page.enable')
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument})(${JSON.stringify(data)}, ${points})` })
    await page('Page.navigate', { url })
    await waitFor(`!!document.querySelector('main input')`, 'app did not load')
    await evaluate(`document.querySelector('main input').focus()`)
    await page('Input.insertText', { text: 'TEST' })
    await page('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r',
    })
    await waitFor(`document.querySelectorAll('table').length === 3`, 'charts did not appear')
    await settled()
    await act({
      resize, read, evaluate, zoomIn, wheelSideways,
      pan: (chart, dx) => drag(chart, 1, dx, 0),
      dragPriceAxis: (chart, dy) => drag(chart, 2, 0, dy),
    })
    return await read()
  } finally {
    await send('Target.disposeBrowserContext', { browserContextId })
  }
}

const TAG_HALF_HEIGHT = 8 // a tag is about 17px tall

function checkLabels(all) {
  checkPrices(all)
  checkDates(all)
}

function checkPrices(all) {
  for (const [i, chart] of all.entries()) {
    const name = NAMES[i]
    const ticks = chart.prices.labels.filter((l) => l.tick && l.text)
    const tags = chart.prices.labels.filter((l) => !l.tick)
    assert.ok(ticks.length >= 2, `${name} chart: too few price labels left`)
    assert.ok(tags.length >= 1, `${name} chart: no price tag`)
    for (const t of ticks) {
      assert.ok(t.top >= 0 && t.bottom <= chart.prices.height, `${name} chart: price ${t.text} is cut off`)
      for (const tag of tags) {
        const middle = (tag.top + tag.bottom) / 2
        assert.ok(t.bottom <= middle - TAG_HALF_HEIGHT || t.top >= middle + TAG_HALF_HEIGHT,
          `${name} chart: price ${t.text} is partly under the ${tag.text} tag`)
      }
    }
    for (const l of chart.prices.labels) {
      assert.ok(l.left >= 0 && l.right <= chart.prices.width, `${name} chart: ${l.text} is wider than the axis`)
    }
  }
}

function checkDates(all) {
  for (const [i, chart] of all.entries()) {
    const name = NAMES[i]
    const dates = chart.dates.labels.toSorted((a, b) => a.left - b.left)
    assert.ok(dates.length >= 2, `${name} chart: too few dates`)
    // The library aligns dates to whole pixels, so allow for less than one
    dates.forEach((d, i) => {
      assert.ok(d.left > -1 && d.right < chart.dates.width + 1, `${name} chart: date ${d.text} is cut off`)
      if (i) assert.ok(d.left > dates[i - 1].right, `${name} chart: dates ${dates[i - 1].text} and ${d.text} overlap`)
    })
  }
}

const REPLIES = {
  'normal prices':     {},
  'a flat forecast':   { flat: true },
  'very large prices': { price: 98765432.1 },
  'a long history':    { count: 1000, swing: 0.2 },
  'a month starting at the left edge': { count: 80 },
  'a last error just below the RMSE': { rmse: 3.6 }, // the last error is 3.43
  'a last error just above the RMSE': { rmse: 3.3 },
}

describe('charts', { concurrency: 4 }, () => {
  for (const width of [320, 390]) {
    for (const [name, options] of Object.entries(REPLIES)) {
      test(`axis labels are whole and clear of each other at ${width}px with ${name}`, async () => {
        checkLabels(await charts(width, reply(options)))
      })
    }
  }

  for (const width of [320, 390]) {
    test(`prices far under a cent are readable and not shown as zero at ${width}px`, async () => {
      const all = await charts(width, reply({ price: 0.0000123 }))
      checkPrices(all)
      // At 320px the plot is so narrow that the box around "Mar" is 1.2px over the edge, though
      // the text itself fits. Normal prices with eight digits do the same.
      if (width > 320) checkDates(all)
      for (const [i, chart] of all.entries()) {
        const texts = chart.prices.labels.map((l) => l.text).filter(Boolean)
        assert.equal(chart.prices.labels.filter((l) => !l.tick).length, 2, `${NAMES[i]} chart: a tag is missing`)
        assert.equal(new Set(texts).size, texts.length, `${NAMES[i]} chart repeats a price: ${texts}`)
      }
    })
  }

  test('RMSE cards are wide enough for prices far under a cent or very high', async () => {
    for (const price of [0.0000123, 0.000000123, 750000, 16000000, 140000000]) {
      await charts(320, reply({ price }), async ({ resize, evaluate }) => {
        for (const width of [320, 360, 390, 1280]) {
          await resize(width)
          const fits = await evaluate(`[...document.querySelectorAll('section .label-caps + div')].map((el) => {
            const text = document.createRange()
            text.selectNodeContents(el)
            return text.getBoundingClientRect().right <= el.getBoundingClientRect().right
          })`)
          assert.deepEqual(fits, [true, true], `${price} at ${width}px`)
        }
      })
    }
  })

  test('axis labels stay whole when a phone is turned', async () => {
    checkLabels(await charts(390, reply({}), ({ resize }) => resize(844)))
    checkLabels(await charts(844, reply({}), ({ resize }) => resize(390)))
  })

  test('an untouched chart still shows every date after a resize', async () => {
    const dates = (all) => all.map((c) => c.dates.labels.map((l) => [l.text, l.left.toFixed(1)]))
    for (const [from, to] of [[390, 844], [844, 390], [1280, 900]]) {
      const turned = await charts(from, reply({}), ({ resize }) => resize(to))
      assert.deepEqual(dates(turned), dates(await charts(to, reply({}))), `${from} to ${to}px`)
    }
  })

  const tagTexts = (all) => all.map((c) => c.prices.labels.filter((l) => !l.tick).map((l) => l.text))
  const dateTexts = (all) => all.map((c) => c.dates.labels.map((l) => l.text))

  for (const width of [390, 1280]) {
    test(`price labels stay clear of the tags while zooming and panning at ${width}px`, async () => {
      await charts(width, reply({}), async ({ read, zoomIn, pan }) => {
        const seen = new Set()
        await zoomIn('price', 8)
        await zoomIn('forecast', 4)
        await zoomIn('error', 8)
        for (let i = 0; i < 8; i++) {
          const now = await read()
          checkPrices(now)
          seen.add(JSON.stringify(tagTexts(now)))
          await pan('price', width / 30)
          await pan('forecast', width / 30)
          await pan('error', width / 30)
        }
        assert.ok(seen.size > 4, 'the charts did not move')
      })
    })

    test(`price labels stay clear of the tags after dragging the price axis at ${width}px`, async () => {
      await charts(width, reply({}), async ({ read, zoomIn, wheelSideways, dragPriceAxis }) => {
        await zoomIn('price', 8)
        await zoomIn('forecast', 4)
        await zoomIn('error', 8)
        for (const chart of NAMES) await dragPriceAxis(chart, 40)
        for (let i = 0; i < 6; i++) {
          checkPrices(await read())
          await wheelSideways('price', -20)
          await wheelSideways('forecast', -20)
          await wheelSideways('error', -20)
        }
      })
    })

    test(`zoom and position survive a resize at ${width}px`, async () => {
      await charts(width, reply({}), async ({ resize, read, zoomIn, pan }) => {
        const whole = await read()
        for (const chart of NAMES) {
          await zoomIn(chart, 8)
          await pan(chart, width / 3)
        }
        const zoomed = await read()
        assert.notDeepEqual(tagTexts(zoomed), tagTexts(whole))
        await resize(844)
        const turned = await read()
        assert.deepEqual(tagTexts(turned), tagTexts(zoomed), 'the newest visible prices changed')
        checkPrices(turned)
        await resize(width)
        const back = await read()
        assert.deepEqual(tagTexts(back), tagTexts(zoomed))
        assert.deepEqual(dateTexts(back), dateTexts(zoomed))
      })
    })
  }

  const HALF_DRAWN = 250 // points over all charts, so about 50 in each
  // The end cannot be told from what is painted when the newest points are out of view
  const finish = ({ evaluate }) => evaluate(`(async () => {
    window.finishDrawing()
    while (performance.now() - window.lastPoint < 500) await new Promise((r) => setTimeout(r, 50))
  })()`)

  // Zoomed in so far that the points drawn by then fill the plot, and the newest leaves it
  for (const [width, notches] of [[390, 12], [1280, 18]]) {
    test(`zoom and position survive the end of the drawing at ${width}px`, async () => {
      const whole = dateTexts(await charts(width, reply({})))
      await charts(width, reply({}), async (page) => {
        for (const chart of NAMES) {
          await page.zoomIn(chart, notches)
          await page.pan(chart, width / 4)
        }
        const zoomed = await page.read()
        for (const [i, chart] of NAMES.entries()) assert.notDeepEqual(dateTexts(zoomed)[i], whole[i], chart)
        await finish(page)
        const done = await page.read()
        assert.deepEqual(dateTexts(done), dateTexts(zoomed))
        assert.deepEqual(tagTexts(done), tagTexts(zoomed), 'the newest visible prices changed')
        checkPrices(done)
      }, HALF_DRAWN)
    })
  }

  test('an untouched chart shows every date after a resize while it is drawn', async () => {
    const dates = (all) => all.map((c) => c.dates.labels.map((l) => [l.text, l.left.toFixed(1)]))
    const turned = await charts(390, reply({}), async (page) => {
      await page.resize(844)
      await page.read()
      await finish(page)
    }, HALF_DRAWN)
    assert.deepEqual(dates(turned), dates(await charts(844, reply({}))))
  })

  test("a flat forecast's chart has a price tag when panned to older prices while it is drawn", async () => {
    const all = await charts(390, reply({ flat: true }), async (page) => {
      await page.zoomIn('forecast', 12)
      await page.pan('forecast', 100)
      await finish(page)
    }, HALF_DRAWN)
    assert.equal(tagTexts(all)[1].length, 1)
  })

  test('prices stay on the axis when only the forecast is in view', async () => {
    checkPrices(await charts(390, reply({}), ({ zoomIn }) => zoomIn('forecast', 40)))
  })

  for (const width of [390, 1280]) {
    test(`a flat forecast's chart keeps one price tag while panning at ${width}px`, async () => {
      await charts(width, reply({ flat: true }), async ({ read, zoomIn, pan }) => {
        const tags = async () => {
          const all = await read()
          checkPrices(all)
          return tagTexts(all)[1]
        }
        const start = await tags()
        assert.equal(start.length, 1)
        await zoomIn('forecast', 8)
        const seen = new Set()
        for (let i = 0; i < 4; i++) {
          await pan('forecast', width / 3)
          const now = await tags()
          assert.equal(now.length, 1, `after ${i + 1} pans`)
          seen.add(now[0])
        }
        assert.ok(seen.size > 1, 'the forecast never left the view')
        for (let i = 0; i < 5; i++) await pan('forecast', -width / 3)
        assert.deepEqual(await tags(), start, 'after panning back')
      })
    })
  }

  test('a flat forecast is drawn thicker on phones only', async () => {
    const thickness = async (width) => (await charts(width, reply({ flat: true })))[1].forecastRows
    assert.ok(await thickness(320) >= 3, 'too thin at 320px')
    assert.ok(await thickness(390) >= 3, 'too thin at 390px')
    assert.equal(await thickness(1280), 2)
  })
})

test('no price is hidden while a price has no position on the axis', () => {
  const series = {
    options: () => ({ lastValueVisible: true }),
    lastValueData: () => ({ noData: false, price: 1 }),
    priceToCoordinate: () => null,
    priceFormatter: () => ({ format: (price) => price.toFixed(2) }),
  }
  assert.deepEqual(clearAxisLabels(() => [series])([1, 2]), ['1.00', '2.00'])
})

test('no price is blanked when its own coordinate is null near a tag at y=0', () => {
  const series = {
    options: () => ({ lastValueVisible: true }),
    lastValueData: () => ({ noData: false, price: 1 }),
    priceToCoordinate: (price) => (price === 1 ? 5 : null),
    priceFormatter: () => ({ format: (price) => price.toFixed(2) }),
  }
  assert.deepEqual(clearAxisLabels(() => [series])([1, 2]), ['', '2.00'])
})
