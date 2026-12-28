// Renders the real component with packages already in the lockfile.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let vite, MetricsRow

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom', logLevel: 'error', cacheDir: 'node_modules/.vite-test/MetricsRow', optimizeDeps: { noDiscovery: true },
  })
  MetricsRow = (await vite.ssrLoadModule('/src/components/MetricsRow.jsx')).default
})
after(() => vite?.close())

const fair = {
  visible: true, trainRmse: 1, testRmse: 3, baselineRmse: 2,
  dates: ['2024-01-02', '2024-01-03'],
  evaluation: { scaler_fit: 'training_only', train_end: '2024-01-01' },
}
const render = (props) =>
  renderToStaticMarkup(createElement(MetricsRow, { ...fair, ...props }))

test('says the model lost, and by how much', () => {
  assert.match(render(), /did worse than the baseline: its error was 1\.00 higher/)
})

test('says the model won, and by how much', () => {
  assert.match(render({ testRmse: 1.5 }), /did better than the baseline: its error was 0\.50 lower/)
})

test('verdict does not claim a gap when both cards show the same value', () => {
  const html = render({ testRmse: 1.914, baselineRmse: 1.906 })
  assert.equal(html.match(/>1\.91</g).length, 2)
  assert.doesNotMatch(html, /did worse|did better/)
  assert.match(html, /same to two decimal places/)
})

test('verdict gap equals the difference between the two cards', () => {
  const html = render({ testRmse: 1.916, baselineRmse: 1.904 })
  assert.match(html, />1\.92</)
  assert.match(html, />1\.90</)
  assert.match(html, /0\.02 higher/)
})

test('errors of a very cheap ticker are shown with the decimals it needs', () => {
  const cheap = { decimals: 8, trainRmse: 0.0000005, testRmse: 0.0000007, baselineRmse: 0.0000006 }
  const html = render(cheap)
  assert.match(html, />0\.00000070</)
  assert.match(html, />0\.00000060</)
  assert.match(html, /its error was 0\.00000010 higher/)
  assert.match(html, /training data: 0\.00000050/)
  assert.match(render({ ...cheap, testRmse: 0.0000006 }), /same to 8 decimal places/)
})

test('a legacy model is described as legacy', () => {
  const html = render({
    baselineRmse: null, evaluation: { scaler_fit: 'legacy_full_history', train_end: null },
  })
  assert.match(html, /saved before a scoring fix/)
  assert.doesNotMatch(html, /did worse|did better/)
})

for (const [name, props] of [
  ['baseline', { baselineRmse: null }],
  ['dates', { dates: [] }],
  ['evaluation', { evaluation: undefined }],
]) {
  test(`missing ${name} is reported as missing, not as a legacy model`, () => {
    const html = render(props)
    assert.match(html, /comparison is unavailable/i)
    assert.doesNotMatch(html, /saved before a scoring fix|\(old\)|did worse|did better/)
  })
}
