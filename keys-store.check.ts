/**
 * Two-process keys.json merge: both rememberKey() values must survive.
 * Run: bun app/keys-store.check.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const appDir = path.dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(path.join(tmpdir(), 'oo-keys-'))
const docs = path.join(root, 'ds-data', 'docs')
mkdirSync(docs, { recursive: true })
writeFileSync(path.join(docs, 'keys.json'), '{}\n')

const worker = `
import { initDocsStore, rememberKey, listRememberedKeys } from ${JSON.stringify(path.join(appDir, 'docs-store.ts'))}
const root = process.env.OO_ROOT
const key = process.env.OO_KEY
const file = process.env.OO_FILE
const delay = Number(process.env.OO_DELAY || '0')
initDocsStore(root)
if (delay) await Bun.sleep(delay)
rememberKey(key, file)
const map = listRememberedKeys()
if (map[key] !== file) {
  console.error('worker missing own key', key, map)
  process.exit(2)
}
console.log('worker-ok', key, file)
// Watchers from initDocsStore keep the event loop alive.
process.exit(0)
`

const workerPath = path.join(root, 'worker.ts')
writeFileSync(workerPath, worker)

async function runWorker(key: string, file: string, delay = 0) {
  const proc = Bun.spawn({
    cmd: ['bun', workerPath],
    env: {
      ...process.env,
      OO_ROOT: root,
      OO_KEY: key,
      OO_FILE: file,
      OO_DELAY: String(delay),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timeout = setTimeout(() => {
    try { proc.kill() } catch {}
  }, 8000)
  const out = await new Response(proc.stdout).text()
  const err = await new Response(proc.stderr).text()
  const code = await proc.exited
  clearTimeout(timeout)
  if (code !== 0) {
    throw new Error(`worker ${key} exit=${code} out=${out} err=${err}`)
  }
  return out.trim()
}

let failed = 0
function ok(name: string, cond: boolean, detail = '') {
  if (cond) console.log('ok  ' + name)
  else {
    failed++
    console.error('FAIL ' + name + (detail ? ' ' + detail : ''))
  }
}

try {
  // Overlapping writers: staggered slightly so both hold stale empty maps without a lock.
  const [a, b] = await Promise.all([
    runWorker('key-a', 'a.docx', 0),
    runWorker('key-b', 'b.docx', 15),
  ])
  ok('worker a finished', a.includes('worker-ok key-a'))
  ok('worker b finished', b.includes('worker-ok key-b'))
  const disk = JSON.parse(readFileSync(path.join(docs, 'keys.json'), 'utf8')) as Record<string, string>
  ok('disk keeps key-a', disk['key-a'] === 'a.docx', JSON.stringify(disk))
  ok('disk keeps key-b', disk['key-b'] === 'b.docx', JSON.stringify(disk))
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failed) {
  console.error(failed + ' failed')
  process.exit(1)
}
console.log('all keys-store checks passed')
