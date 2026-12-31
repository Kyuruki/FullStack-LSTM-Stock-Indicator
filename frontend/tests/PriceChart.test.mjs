// Runs the real PriceChart with stand-ins for React's hooks and the chart library.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transformSync } from 'esbuild'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/components/PriceChart.jsx', import.meta.url), 'utf8')
const { code } = transformSync(source, { loader: 'jsx', jsx: 'transform', jsxFactory: 'h', format: 'cjs' })

function mount(firstTheme) {
  // Refs keep their identity between renders; effects run again only when a dependency changes
  let theme = firstTheme, ref, effects
  const refs = [], before = []
  const charts = []
  const createChart = (_, options) => {
    const chart = {
      options, series: [],
      applyOptions: (o) => { chart.options = { ...chart.options, ...o } },
      addSeries: (_, o) => {
        const series = { options: { ...o }, applyOptions: (n) => Object.assign(series.options, n) }
        chart.series.push(series)
        return series
      },
      remove() { chart.removed = true },
    }
    charts.push(chart)
    return chart
  }
  const modules = {
    react: {
      useRef: (value) => (refs[ref] ??= { current: ref === 0 ? { clientWidth: 600 } : value }) && refs[ref++],
      useEffect: (run, deps) => effects.push({ run, deps }),
    },
    'lightweight-charts': { createChart, ColorType: { Solid: 'solid' }, LineSeries: 'line' },
    '../utils/animateChartData': { animateChartData: (series, data) => { series.data = data; series.drawn = (series.drawn ?? 0) + 1; return () => {} } },
    '../utils/clearAxisLabels': { clearAxisLabels: () => () => [] },
    '../utils/chartView': { followWidth: () => () => {}, showWholeChart() {}, SWIPES: {} },
    '../utils/priceDecimals': { priceFormat: () => ({}) },
    '../hooks/useTheme': { useThemeValue: () => theme },
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', 'h', code)(mod, mod.exports, (name) => modules[name], () => null)
  let props = { dates: ['2026-01-02', '2026-01-05'], actual: [1, 2], predicted: [1.5, 2.5] }
  function render() {
    ref = 0
    effects = []
    mod.exports.default(props)
    effects.forEach(({ run, deps }, i) => {
      if (before[i] && deps.every((d, n) => Object.is(d, before[i].deps[n]))) return
      before[i]?.stop?.()
      before[i] = { deps, stop: run() }
    })
  }
  render()
  return {
    charts,
    setTheme(next) { theme = next; render() },
    setProps(next) { props = { ...props, ...next }; render() },
    unmount() { before.forEach(({ stop }) => stop?.()) },
    refs,
  }
}

function contrast(a, b) {
  const light = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [x, y] = [light(a), light(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

function assertVisible(chart, theme) {
  const page = chart.options.layout.background.color
  assert.equal(page, { dark: '#0e0e0e', light: '#ffffff' }[theme])
  for (const { options } of chart.series) {
    const c = contrast(options.color, page)
    assert.ok(c >= 4, `${options.title} (${options.color}) has a contrast of only ${c.toFixed(1)} in the ${theme} theme`)
  }
}

for (const theme of ['dark', 'light']) {
  test(`both lines stand out from the page, ${theme}`, () => assertVisible(mount(theme).charts[0], theme))
}

test('changing the theme recolors both lines, there and back', () => {
  const app = mount('dark')
  app.setTheme('light')
  assertVisible(app.charts[0], 'light')
  app.setTheme('dark')
  assertVisible(app.charts[0], 'dark')
})

test('the chart draws both price lines and a theme change does not rebuild it', () => {
  const app = mount('dark')
  app.setTheme('light')
  assert.equal(app.charts.length, 1)
  const [actual, predicted] = app.charts[0].series
  assert.deepEqual([actual.options.title, predicted.options.title], ['Actual', 'Predicted'])
  assert.deepEqual([actual.drawn, predicted.drawn], [1, 1]) // not animated again
  assert.deepEqual(actual.data.map((p) => p.value), [1, 2])
  assert.deepEqual(predicted.data.map((p) => p.value), [1.5, 2.5])
})

test('new prices after a theme change keep the colors of that theme, and later changes reach the new chart', () => {
  const app = mount('dark')
  app.setTheme('light')
  app.setProps({ actual: [3, 4] })
  assert.equal(app.charts.length, 2)
  assert.ok(app.charts[0].removed)
  assertVisible(app.charts[1], 'light')
  app.setTheme('dark')
  assertVisible(app.charts[1], 'dark')
  assertVisible(app.charts[0], 'light') // the removed chart is left alone
})

test('leaving the page removes the chart and lets go of it and its lines', () => {
  const app = mount('dark')
  const held = () => app.refs.some(({ current }) => current === app.charts[0] || current?.actual === app.charts[0].series[0])
  assert.ok(held())
  app.unmount()
  assert.ok(app.charts[0].removed)
  assert.ok(!held())
})
