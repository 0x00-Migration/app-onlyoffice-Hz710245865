/**
 * Save path checks (no DocService needed).
 * Run: bun save-path.check.ts
 *
 * - Download As PDF output (<key>_<n>/output.pdf) is never committed over the .docx
 * - the newest output is chosen by mtime, not by the random <n> suffix
 * - a stale keys.json.lock (killed window) does not block saves
 * - import keeps a non-ASCII name as the title and never reuses "work"
 * - ds-hook.cjs commits in DocService and writes the inbox only on failure
 * - the DocService start lock is a lease: a stale one is broken
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  handleCallbackBody,
  importDocument,
  initDocsStore,
  listDocs,
  readLastDoc,
  rememberKey,
  rememberLastDoc,
} from './docs-store'
import { acquireStartLock } from './ds-host'

let failed = 0
function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log('ok  ' + name)
  else {
    failed++
    console.error('FAIL ' + name + (extra !== undefined ? '\n  ' + JSON.stringify(extra) : ''))
  }
}

const appDir = path.dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(path.join(tmpdir(), 'oo-save-'))
delete process.env.ACDE_APP_DATA
initDocsStore(root)
const docs = path.join(root, 'ds-data', 'docs')
const data = path.join(root, 'ds-data', 'cache', 'files', 'data')

const DOCX_V1 = Buffer.concat([Buffer.from('PK'), Buffer.alloc(60, 1)])
const DOCX_V2 = Buffer.concat([Buffer.from('PK'), Buffer.alloc(80, 2)])
const DOCX_V3 = Buffer.concat([Buffer.from('PK'), Buffer.alloc(90, 3)])
const PDF = Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(500, 9)])

const key = 'd-work-docx-1796796052433'
writeFileSync(path.join(docs, 'work.docx'), DOCX_V1)
const old = Date.now() / 1000 - 600
utimesSync(path.join(docs, 'work.docx'), old, old)
rememberKey(key, 'work.docx')

function put(dir: string, name: string, buf: Buffer, ageSec: number) {
  const d = path.join(data, dir)
  mkdirSync(d, { recursive: true })
  const f = path.join(d, name)
  writeFileSync(f, buf)
  const t = Date.now() / 1000 - ageSec
  utimesSync(f, t, t)
  return f
}

// 1. Download As PDF: newest file in a <key>_<n> dir, but another format.
const pdf = put(key + '_4821', 'output.pdf', PDF, 1)
await handleCallbackBody({ status: 6, key, url: 'http://acde.local/cache/files/data/' + key + '_4821/output.pdf/output.pdf' })
ok('pdf via callback url is not committed', readFileSync(path.join(docs, 'work.docx')).subarray(0, 4).toString() === 'PK')
await handleCallbackBody({ status: 6, key })
ok('pdf is not picked as latest output', readFileSync(path.join(docs, 'work.docx')).equals(DOCX_V1))
void pdf

// 2. Newest output by mtime: _9999 is older than _1111.
put(key + '_9999', 'output.docx', DOCX_V2, 120)
put(key + '_1111', 'output.docx', DOCX_V3, 30)
await handleCallbackBody({ status: 2, key })
ok('newest output chosen by mtime, not by suffix', readFileSync(path.join(docs, 'work.docx')).equals(DOCX_V3))

// 3. Stale keys lock left by a killed window.
writeFileSync(path.join(docs, 'keys.json.lock'), '')
const t0 = old
utimesSync(path.join(docs, 'keys.json.lock'), t0, t0)
const started = Date.now()
rememberKey('d-other-docx-1', 'other.docx')
ok('stale keys.json.lock is broken quickly', Date.now() - started < 1000, Date.now() - started)

// 4. Import.
const imp = await importDocument('季度报告.docx', new Uint8Array(DOCX_V2))
ok('import id is not work', imp.id !== 'work' && /^imp-\d{8}-\d{6}-[a-z0-9]+$/.test(imp.id), imp)
ok('import keeps the original title', imp.title === '季度报告.docx', imp)
ok('work.docx untouched by import', readFileSync(path.join(docs, 'work.docx')).equals(DOCX_V3))
let rejected = false
try {
  await importDocument('x.docx', new Uint8Array(Buffer.from('not a zip file at all, definitely not')))
} catch {
  rejected = true
}
ok('non-zip import rejected', rejected)
rejected = false
try {
  await importDocument('x.exe', new Uint8Array(DOCX_V2))
} catch {
  rejected = true
}
ok('other extension rejected', rejected)
const list = await listDocs()
ok('listDocs shows imported title', list.some((d) => d.id === imp.id && d.title === '季度报告.docx'), list)

// 5. Last document.
rememberLastDoc(imp.id, 'docx')
ok('last doc round-trips', readLastDoc()?.id === imp.id)
rememberLastDoc('gone', 'xlsx')
ok('last doc ignored when file is missing', readLastDoc() === null)

// 6. ds-hook.cjs inside a Node process: PDF skipped, docx committed, inbox
//    only on failure.
const hookRoot = mkdtempSync(path.join(tmpdir(), 'oo-hook-'))
const hDocs = path.join(hookRoot, 'ds-data', 'docs')
const hData = path.join(hookRoot, 'ds-data', 'cache', 'files', 'data')
const hInbox = path.join(hookRoot, 'ds-data', 'callback-inbox')
mkdirSync(hDocs, { recursive: true })
mkdirSync(path.join(hookRoot, 'ds-logs'), { recursive: true })
writeFileSync(path.join(hDocs, 'work.docx'), DOCX_V1)
utimesSync(path.join(hDocs, 'work.docx'), old, old)
writeFileSync(path.join(hDocs, 'keys.json'), JSON.stringify({ [key]: 'work.docx' }))
mkdirSync(path.join(hData, key + '_7'), { recursive: true })
writeFileSync(path.join(hData, key + '_7', 'output.pdf'), PDF)
mkdirSync(path.join(hData, key + '_8'), { recursive: true })
const hookScript = `
const http = require('http')
function post(body) {
  return new Promise((resolve) => {
    const req = http.request('http://127.0.0.1:18081/callback', { method: 'POST' }, (res) => { res.resume(); res.on('end', resolve) })
    req.end(JSON.stringify(body))
  })
}
;(async () => {
  const fs = require('fs'), path = require('path')
  const H = process.env.HOOK_ROOT, key = process.env.KEY
  await post({ status: 6, key, url: 'http://acde.local/cache/files/data/' + key + '_7/output.pdf/output.pdf' })
  console.log('after-pdf', fs.readFileSync(path.join(H, 'ds-data/docs/work.docx')).subarray(0, 4).toString('latin1'))
  fs.writeFileSync(path.join(H, 'ds-data/cache/files/data', key + '_8', 'output.docx'), Buffer.concat([Buffer.from('PK'), Buffer.alloc(70, 5)]))
  await post({ status: 2, key })
  console.log('after-docx', fs.readFileSync(path.join(H, 'ds-data/docs/work.docx')).length)
  console.log('inbox-after-success', fs.existsSync(path.join(H, 'ds-data/callback-inbox')) ? fs.readdirSync(path.join(H, 'ds-data/callback-inbox')).length : 0)
  await post({ status: 2, key: 'd-unknown-docx-1' })
  console.log('inbox-after-failure', fs.readdirSync(path.join(H, 'ds-data/callback-inbox')).length)
})()
`
const hookRun = spawnSync('node', ['-r', path.join(appDir, 'ds-hook.cjs'), '-e', hookScript], {
  encoding: 'utf8',
  env: {
    ...process.env,
    HOOK_ROOT: hookRoot,
    KEY: key,
    ONLYOFFICE_WORK_ROOT: hookRoot,
    ONLYOFFICE_DATA_ROOT: hookRoot,
    ONLYOFFICE_DOCS_ROOT: hDocs,
    ONLYOFFICE_CACHE_ROOT: path.join(hookRoot, 'ds-data', 'cache', 'files'),
    ONLYOFFICE_CALLBACK_INBOX: hInbox,
  },
})
const out = hookRun.stdout || ''
ok('hook: pdf not committed', out.includes('after-pdf PK'), out + hookRun.stderr)
ok('hook: docx committed', out.includes('after-docx 72'), out)
ok('hook: no inbox file after a commit', out.includes('inbox-after-success 0'), out)
ok('hook: inbox file when it cannot commit', out.includes('inbox-after-failure 1'), out)
void existsSync
void readdirSync

// 7. Start lock lease: a lock whose holder stopped renewing is broken.
const rt = mkdtempSync(path.join(tmpdir(), 'oo-lock-'))
mkdirSync(path.join(rt, 'docservice.start.lock.d'))
writeFileSync(
  path.join(rt, 'docservice.start.lock.d', 'holder.json'),
  JSON.stringify({ id: 'dead-window', pid: 18, ts: Date.now() - 60_000 }),
)
const lockStart = Date.now()
const lock = await acquireStartLock(rt, 5_000)
ok('stale start lock (pid 18 from another sandbox) is broken', Date.now() - lockStart < 2_000)
let second = false
const pending = acquireStartLock(rt, 600).then(
  () => (second = true),
  () => (second = false),
)
await pending
ok('a live start lock is respected', second === false)
lock.release()

if (failed) {
  console.error(failed + ' failed')
  process.exit(1)
}
console.log('all save-path checks passed')
process.exit(0)
