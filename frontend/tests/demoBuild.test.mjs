// Verifies that demo code and copy stay out of the normal build and that
// localhost:8000 stays out of the VITE_DEMO=1 build.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BANNER = 'Demo with made-up sample data. Not real prices, not investment advice.'

function readAllFiles(dir) {
  let content = ''
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) content += readAllFiles(full)
    else content += readFileSync(full, 'utf8') + '\n'
  }
  return content
}

function buildInto(outDir, envValue) {
  const prev = process.env.VITE_DEMO
  if (envValue === undefined) delete process.env.VITE_DEMO
  else process.env.VITE_DEMO = envValue
  return build({
    root: ROOT,
    logLevel: 'silent',
    build: { outDir, emptyOutDir: true },
  }).finally(() => {
    if (prev === undefined) delete process.env.VITE_DEMO
    else process.env.VITE_DEMO = prev
  })
}

test('normal build contains no demo ticker or banner text', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'stocksignal-normal-'))
  try {
    await buildInto(outDir, undefined)
    const bundle = readAllFiles(outDir)
    assert.equal(bundle.includes('DEMO1'), false, 'normal build must not contain DEMO1')
    assert.equal(bundle.includes(BANNER), false, 'normal build must not contain demo banner text')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('VITE_DEMO=1 build contains no localhost:8000', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'stocksignal-demo-'))
  try {
    await buildInto(outDir, '1')
    const bundle = readAllFiles(outDir)
    assert.equal(bundle.includes('localhost:8000'), false, 'demo build must not contain localhost:8000')
    assert.equal(bundle.includes(BANNER), true, 'demo build should contain demo banner text')
    assert.equal(bundle.includes('DEMO1'), true, 'demo build should contain DEMO1')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('build includes favicon.svg link and vercel.json SPA rewrite', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 'stocksignal-assets-'))
  try {
    await buildInto(outDir, '1')
    assert.equal(existsSync(join(outDir, 'favicon.svg')), true, 'build output must include favicon.svg')
    const html = readFileSync(join(outDir, 'index.html'), 'utf8')
    assert.match(html, /<link[^>]+rel="icon"[^>]+href="\/favicon\.svg"/, 'index.html must link /favicon.svg')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }

  const vercelConfig = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8'))
  assert.ok(Array.isArray(vercelConfig.rewrites), 'vercel.json must define rewrites')
  assert.ok(
    vercelConfig.rewrites.some((r) => r.source === '/(.*)' && r.destination === '/index.html'),
    'vercel.json must rewrite unknown routes to /index.html'
  )
})
