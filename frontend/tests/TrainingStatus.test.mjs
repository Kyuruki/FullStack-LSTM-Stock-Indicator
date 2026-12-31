import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { transformSync } from 'esbuild'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '../src/components/TrainingStatus.jsx'), 'utf8')
const { code } = transformSync(src, { loader: 'jsx', jsx: 'transform', jsxFactory: 'h', format: 'cjs' })
const mod = { exports: {} }
new Function('module', 'exports', 'h', code)(mod, mod.exports, createElement)
const TrainingStatus = mod.exports.default

test('TrainingStatus renders null when hidden', () => {
  assert.equal(renderToStaticMarkup(createElement(TrainingStatus, { progress: 42, visible: false })), '')
})

test('TrainingStatus shows epoch count and percentage', () => {
  const html = renderToStaticMarkup(createElement(TrainingStatus, { progress: 42, visible: true }))
  assert.match(html, /420 \/ 1000 epochs \(42%\)/)
})

test('TrainingStatus exposes progressbar ARIA attributes', () => {
  const html = renderToStaticMarkup(createElement(TrainingStatus, { progress: 42, visible: true }))
  assert.match(html, /role="progressbar"/)
  assert.match(html, /aria-valuemin="0"/)
  assert.match(html, /aria-valuemax="100"/)
  assert.match(html, /aria-valuenow="42"/)
  assert.match(html, /aria-label="Training progress"/)
})
