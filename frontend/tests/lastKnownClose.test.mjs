// Runs the real ForecastChart and ExportButton against tiny stand-ins for React's
// hooks and the chart library, and records the points drawn and the CSV written.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const stubs = {
  '/react-stub.js': `
    export const control = { states: [] }
    export const useState = (initial) =>
      [control.states.length ? control.states.shift() : initial, () => {}]
    export const useRef = (current) => ({ current: current ?? { clientWidth: 300, focus() {}, scrollIntoView() {} } })
    export const useEffect = (fn) => { fn() }
  `,
  '/charts-stub.js': `
    export const drawn = { lines: [] }
    export const ColorType = {}, LineStyle = {}, LineSeries = {}
    export const createChart = () => {
      drawn.lines = []
      return {
        addSeries: (_, options) => {
          const line = { options, recolored: [], points: [] }
          drawn.lines.push(line)
          return {
            update: ({ time, value }) => line.points.push([time, value]),
            lastValueData: () => ({ noData: false }),
            applyOptions: ({ color }) => line.recolored.push(color),
          }
        },
        applyOptions() {},
        timeScale: () => ({ options: () => ({ barSpacing: 6 }), scrollPosition: () => 0, fitContent() { drawn.done() }, subscribeVisibleLogicalRangeChange() {} }),
      }
    }
  `,
  '/theme-stub.js': `
    export const theme = { current: 'dark' }
    export const useThemeValue = () => theme.current
  `,
}

let vite, control, drawn, theme, ForecastChart, ExportButton

before(async () => {
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.document = { addEventListener() {}, removeEventListener() {} }
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom', logLevel: 'error', cacheDir: 'node_modules/.vite-test/lastKnownClose', optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'stubs',
      enforce: 'pre',
      transform: (code, id) =>
        /\/(ForecastChart|ExportButton)\.jsx$/.test(id)
          ? code
            .replace("from 'react'", "from '/react-stub.js'")
            .replace("from 'lightweight-charts'", "from '/charts-stub.js'")
            .replace("from '../hooks/useTheme'", "from '/theme-stub.js'")
          : null,
      resolveId: (id) => (id in stubs ? id : null),
      load: (id) => stubs[id] ?? null,
    }],
  })
  control = (await vite.ssrLoadModule('/react-stub.js')).control
  drawn = (await vite.ssrLoadModule('/charts-stub.js')).drawn
  theme = (await vite.ssrLoadModule('/theme-stub.js')).theme
  ForecastChart = (await vite.ssrLoadModule('/src/components/ForecastChart.jsx')).default
  ExportButton = (await vite.ssrLoadModule('/src/components/ExportButton.jsx')).default
})
after(async () => {
  await vite?.close()
  delete globalThis.ResizeObserver
  delete globalThis.document
})
beforeEach(() => { control.states = []; theme.current = 'dark' })

const response = {
  dates: ['2024-03-06', '2024-03-07'],
  actual: [10, 11],
  forecastDates: ['2024-03-11', '2024-03-12'],
  forecast: [13, 14],
}
const lastKnown = { lastKnownDate: '2024-03-08', lastKnownClose: 12 }

async function draw(props) {
  await new Promise((resolve) => {
    drawn.done = resolve
    ForecastChart({ ...response, animationSpeed: 0, ...props })
  })
  const [actual, forecast] = drawn.lines
  return { actual: actual.points, forecast: forecast.points }
}

test('forecast line starts from the last known close, where the actual line ends', async () => {
  const { actual, forecast } = await draw(lastKnown)
  assert.deepEqual(actual, [['2024-03-06', 10], ['2024-03-07', 11], ['2024-03-08', 12]])
  assert.deepEqual(forecast, [['2024-03-08', 12], ['2024-03-11', 13], ['2024-03-12', 14]])
})

for (const [name, props] of [
  ['both fields', {}],
  ['the close', { lastKnownDate: '2024-03-08' }],
  ['the date', { lastKnownClose: 12 }],
]) {
  test(`a response missing ${name} is drawn from the last evaluated price`, async () => {
    const { actual, forecast } = await draw(props)
    assert.deepEqual(actual, [['2024-03-06', 10], ['2024-03-07', 11]])
    assert.deepEqual(forecast, [['2024-03-07', 11], ['2024-03-11', 13], ['2024-03-12', 14]])
  })
}

test('lines are named in a key, not by tags drawn over the forecast', async () => {
  await draw(lastKnown)
  // The chart library paints a series title inside the plot, over the newest points
  for (const { options } of drawn.lines) assert.ok(!options.title)

  const html = renderToStaticMarkup(ForecastChart({ ...response, animationSpeed: 0 }))
  assert.match(html, /2px solid [^>]*><\/span>Actual</)
  assert.match(html, /2px dashed [^>]*><\/span>Forecast</)
})

test('heading and key hide the moving background and wrap on narrow screens', () => {
  const html = renderToStaticMarkup(ForecastChart({ ...response, animationSpeed: 0 }))
  const row = html.match(/<div style="([^"]*)"><h3/)[1]
  assert.match(row, /background:var\(--bg\)/)
  assert.match(row, /flex-wrap:wrap/)
})

test('a last price from a day that may not be over is said to be one', () => {
  const page = (props) => renderToStaticMarkup(ForecastChart({ ...response, ...lastKnown, animationSpeed: 0, ...props }))
  assert.match(page({ lastDayMayBeOpen: true }),
    /The last price is from 2024-03-08\. That day may not be over where it trades/)
  assert.doesNotMatch(page({ lastDayMayBeOpen: false }), /may not be over/)
  assert.doesNotMatch(page({}), /may not be over/) // older responses do not tell
})

/** WCAG contrast ratio of two #rrggbb colours. */
function contrast(a, b) {
  const [hi, lo] = [a, b].map((hex) => [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)).sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

for (const [name, background] of [['dark', '#0e0e0e'], ['light', '#ffffff']]) {
  test(`lines stand out and match the key in the ${name} theme`, () => {
    theme.current = name
    const html = renderToStaticMarkup(ForecastChart({ ...response, animationSpeed: 0 }))
    const key = [...html.matchAll(/2px (?:solid|dashed) (#\w{6})/g)].map((m) => m[1])
    assert.equal(key.length, 2)
    drawn.lines.forEach(({ options, recolored }, i) => {
      assert.equal(options.color, key[i])
      assert.equal(recolored.at(-1), key[i]) // the theme effect recolours existing lines
      assert.ok(contrast(key[i], background) >= 4.5, `${key[i]} on ${background}`)
    })
  })
}

test('no price line is drawn across the plot over a flat forecast', async () => {
  await draw({ ...lastKnown, forecast: [12, 12] })
  for (const { options } of drawn.lines) assert.equal(options.priceLineVisible, false)
})

test('the axis labels both end prices, or one when they read the same', async () => {
  const labels = () => drawn.lines.map(({ options }) => options.lastValueVisible !== false)
  await draw(lastKnown)
  assert.deepEqual(labels(), [true, true])
  await draw({ ...lastKnown, forecast: [13, 12.004] })
  assert.deepEqual(labels(), [false, true])
  await draw({ forecast: [13, 11] }) // older response: compared with the last evaluated price
  assert.deepEqual(labels(), [false, true])
})

/** Press Export in the opened menu and return the file's text. */
async function exportCsv(props, { predictions = true, forecast = true } = {}) {
  control.states = [true, predictions, forecast] // menu open, then the two checkboxes
  const find = (node) => {
    if (Array.isArray(node)) return node.map(find).find(Boolean)
    if (!node?.props) return null
    if (node.type === 'button' && node.props.onClick?.name === 'handleExport') return node
    return find(node.props.children)
  }
  const button = find(ExportButton({
    ticker: 'TEST', ...response, predicted: [9, 12], residuals: [1, 1], ...props,
  }))
  let blob
  const { createObjectURL, revokeObjectURL } = URL
  URL.createObjectURL = (b) => { blob = b; return 'blob:test' }
  URL.revokeObjectURL = () => {}
  document.createElement = () => ({ click() {} })
  try {
    button.props.onClick()
  } finally {
    Object.assign(URL, { createObjectURL, revokeObjectURL })
  }
  return (await blob.text()).split('\n')
}

const PREDICTIONS = [
  'date,actual,predicted,residual', '2024-03-06,10,9,1', '2024-03-07,11,12,1']
const FORECAST = ['2024-03-11,13', '2024-03-12,14']

test('full CSV has the last known close in its own labelled section', async () => {
  assert.deepEqual(await exportCsv(lastKnown), [
    ...PREDICTIONS, '', '# Last known close', '2024-03-08,12', '', '# Forecast', ...FORECAST])
})

test('full CSV says so when the last known close may be from an unfinished day', async () => {
  assert.deepEqual(await exportCsv({ ...lastKnown, lastDayMayBeOpen: true }), [
    ...PREDICTIONS, '', '# Last known price (the day may not be over)', '2024-03-08,12', '', '# Forecast', ...FORECAST])
})

test('CSV is unchanged when the fields are missing', async () => {
  assert.deepEqual(await exportCsv({}), [...PREDICTIONS, '', '# Forecast', ...FORECAST])
})

test('single-table CSVs stay plain tables', async () => {
  assert.deepEqual(await exportCsv(lastKnown, { forecast: false }), PREDICTIONS)
  assert.deepEqual(await exportCsv(lastKnown, { predictions: false }),
    ['forecast_date,forecast_price', ...FORECAST])
})
