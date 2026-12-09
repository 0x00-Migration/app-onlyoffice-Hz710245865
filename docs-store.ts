import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { copyFile, mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveDataRoot } from './paths'

const TEMPLATES: Record<string, string> = {
  docx: 'new.docx',
  xlsx: 'new.xlsx',
  pptx: 'new.pptx',
}

/** Types the app can create, import and list. */
export const DOC_TYPES = ['docx', 'xlsx', 'pptx'] as const

export type DocInfo = {
  id: string
  fileType: string
  fileName: string
  abs: string
  mtimeMs: number
  key: string
  title: string
}

export type DocListEntry = {
  id: string
  fileType: string
  fileName: string
  title: string
  mtimeMs: number
}

let workRoot = ''
let docsRoot = ''
let cacheData = ''
let keysFile = ''
let titlesFile = ''
let lastDocFile = ''
let saveLog = ''
const keyToFile = new Map<string, string>()

export function initDocsStore(root: string) {
  workRoot = resolveDataRoot(path.resolve(root))
  docsRoot = path.join(workRoot, 'ds-data', 'docs')
  cacheData = path.join(workRoot, 'ds-data', 'cache', 'files', 'data')
  keysFile = path.join(docsRoot, 'keys.json')
  titlesFile = path.join(docsRoot, 'titles.json')
  lastDocFile = path.join(docsRoot, 'last-doc.json')
  saveLog = path.join(docsRoot, 'saves.log')
  mkdirSync(docsRoot, { recursive: true })
  mkdirSync(cacheData, { recursive: true })
  loadKeys()
  // No cache-dir output watcher: Download As writes <key>_<n>/output.pdf in the
  // same layout as saves, and the watcher copied that PDF over the .docx.
  // ds-hook.cjs (inside DocService) is the only committer; it drops a callback
  // into the inbox only when it could not commit, and one backend takes it.
  startCallbackInboxWatcher()
}

export function getDocsRoot(): string {
  return docsRoot
}

function sanitizeId(id: string): string {
  const s = (id || 'work').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
  return s || 'work'
}

export function normalizeStoredType(fileType: string): string {
  const t = (fileType || 'docx').toLowerCase()
  if (/^(xls|xlsx|ods|csv|tsv|xlsm|xlt|xltx|xlsb)$/.test(t)) return 'xlsx'
  if (/^(pps|ppsx|ppt|pptx|odp|pot|potx|pptm|ppsm)$/.test(t)) return 'pptx'
  if (/^(pdf|djvu|xps|oxps)$/.test(t)) return 'pdf'
  return 'docx'
}

function sleepSyncMs(ms: number) {
  if (typeof Bun !== 'undefined' && typeof Bun.sleepSync === 'function') {
    Bun.sleepSync(ms)
    return
  }
  const end = Date.now() + ms
  while (Date.now() < end) {
    // busy wait fallback for non-Bun runners
  }
}

function withKeysLock<T>(fn: () => T): T {
  mkdirSync(docsRoot, { recursive: true })
  const lockPath = keysFile + '.lock'
  const started = Date.now()
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        return fn()
      } finally {
        try {
          closeSync(fd)
        } catch {
          // ignore
        }
        try {
          unlinkSync(lockPath)
        } catch {
          // ignore
        }
      }
    } catch (err) {
      // The critical section is a small JSON read/write. A lock file older
      // than a few seconds was left by a window that was killed (each window
      // is its own sandbox; a pid in the file would mean nothing here).
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 3000) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        // gone already; retry
        continue
      }
      if (Date.now() - started > 5000) throw err
      sleepSyncMs(5)
    }
  }
}

function readJsonMap(file: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
    if (!raw || typeof raw !== 'object') return {}
    return raw
  } catch {
    return {}
  }
}

function writeJsonAtomic(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, file)
}

function readKeysFile(): Record<string, string> {
  return readJsonMap(keysFile)
}

function loadKeys() {
  keyToFile.clear()
  for (const [k, v] of Object.entries(readKeysFile())) keyToFile.set(k, v)
}

function persistKeysUnlocked() {
  const obj: Record<string, string> = {}
  for (const [k, v] of keyToFile) obj[k] = v
  writeJsonAtomic(keysFile, obj)
}

function logSave(line: string) {
  mkdirSync(docsRoot, { recursive: true })
  writeFileSync(saveLog, line + '\n', { flag: 'a' })
}

export function rememberKey(key: string, fileName: string) {
  withKeysLock(() => {
    // Re-read + merge so another window's keys survive multi-process backends.
    const disk = readKeysFile()
    keyToFile.clear()
    for (const [k, v] of Object.entries(disk)) keyToFile.set(k, v)
    keyToFile.set(key, fileName)
    persistKeysUnlocked()
  })
}

export function fileNameForKey(key: string): string | null {
  // Save paths need the latest map; refresh from disk under the same lock protocol.
  withKeysLock(() => {
    const disk = readKeysFile()
    for (const [k, v] of Object.entries(disk)) keyToFile.set(k, v)
  })
  if (keyToFile.has(key)) return keyToFile.get(key) || null
  const stripped = key.replace(/_\d+$/, '')
  if (stripped !== key && keyToFile.has(stripped)) return keyToFile.get(stripped) || null
  return null
}

export function docKey(id: string, fileType: string, mtimeMs: number): string {
  return `d-${sanitizeId(id)}-${normalizeStoredType(fileType)}-${Math.round(mtimeMs)}`
}

/** True when key maps to or matches the pattern for this document id/type. */
export function keyBelongsToDocument(key: string, idRaw: string, fileTypeRaw: string): boolean {
  const keyStr = String(key || '').trim()
  if (!keyStr || keyStr.length > 200) return false
  if (!/^d-[A-Za-z0-9_-]+-(docx|xlsx|pptx|pdf)-\d+$/.test(keyStr)) return false
  const id = sanitizeId(idRaw)
  const fileType = normalizeStoredType(fileTypeRaw)
  const fileName = `${id}.${fileType}`
  const mapped = fileNameForKey(keyStr)
  if (mapped === fileName) return true
  const prefix = `d-${id}-${fileType}-`
  return keyStr.startsWith(prefix)
}

export function listRememberedKeys(): Record<string, string> {
  withKeysLock(() => {
    const disk = readKeysFile()
    for (const [k, v] of Object.entries(disk)) keyToFile.set(k, v)
  })
  const obj: Record<string, string> = {}
  for (const [k, v] of keyToFile) obj[k] = v
  return obj
}

// ------------------------------------------------------------ titles ---
// Stored file names are ASCII ids; the name the user sees (an imported
// "报告.docx") is kept here.

export function titleFor(fileName: string): string {
  return readJsonMap(titlesFile)[fileName] || fileName
}

function rememberTitle(fileName: string, title: string) {
  withKeysLock(() => {
    const map = readJsonMap(titlesFile)
    map[fileName] = title
    writeJsonAtomic(titlesFile, map)
  })
}

// ---------------------------------------------------------- last doc ---

export function rememberLastDoc(id: string, fileType: string) {
  try {
    writeJsonAtomic(lastDocFile, { id: sanitizeId(id), fileType: normalizeStoredType(fileType), at: new Date().toISOString() })
  } catch {
    // best effort
  }
}

/** The document opened last, if its file still exists. */
export function readLastDoc(): { id: string; fileType: string } | null {
  try {
    const raw = JSON.parse(readFileSync(lastDocFile, 'utf8')) as { id?: string; fileType?: string }
    if (!raw || !raw.id || !raw.fileType) return null
    const id = sanitizeId(raw.id)
    const fileType = normalizeStoredType(raw.fileType)
    if (!(DOC_TYPES as readonly string[]).includes(fileType)) return null
    if (!existsSync(path.join(docsRoot, `${id}.${fileType}`))) return null
    return { id, fileType }
  } catch {
    return null
  }
}

// --------------------------------------------------------- list/import ---

export async function listDocs(limit = 20): Promise<DocListEntry[]> {
  let names: string[] = []
  try {
    names = await readdir(docsRoot)
  } catch {
    return []
  }
  const titles = readJsonMap(titlesFile)
  const out: DocListEntry[] = []
  for (const name of names) {
    const m = /^([A-Za-z0-9_-]+)\.(docx|xlsx|pptx)$/.exec(name)
    if (!m) continue
    try {
      const st = await stat(path.join(docsRoot, name))
      if (!st.isFile() || st.size < 32) continue
      out.push({ id: m[1], fileType: m[2], fileName: name, title: titles[name] || name, mtimeMs: st.mtimeMs })
    } catch {
      // vanished
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out.slice(0, limit)
}

function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * Store a file the user picked on this machine as a new document. The id is
 * generated here: sanitizeId() turns a non-ASCII name into "" (→ "work"), so
 * the user's file name must never become the id directly.
 */
export async function importDocument(
  originalName: string,
  data: Uint8Array,
): Promise<{ id: string; fileType: string; title: string }> {
  const name = path.basename(String(originalName || '').replace(/\\/g, '/'))
  const ext = path.extname(name).slice(1).toLowerCase()
  if (!(DOC_TYPES as readonly string[]).includes(ext)) {
    throw new Error('只支持 docx、xlsx、pptx 文件')
  }
  // OOXML files are zip archives.
  if (data.length < 32 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new Error('文件不是有效的 ' + ext + '（不是 zip 格式）')
  }
  const base = path.basename(name, path.extname(name))
  const ascii = base.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  const id = sanitizeId(`imp-${ascii ? ascii + '-' : ''}${stamp()}-${Math.random().toString(36).slice(2, 5)}`)
  const fileName = `${id}.${ext}`
  await mkdir(docsRoot, { recursive: true })
  const dest = path.join(docsRoot, fileName)
  const tmp = dest + '.' + process.pid + '.' + Date.now() + '.import.tmp'
  await writeFile(tmp, data)
  await rename(tmp, dest)
  const title = `${base || 'import'}.${ext}`
  rememberTitle(fileName, title)
  logSave(`${new Date().toISOString()} imported ${fileName} title=${JSON.stringify(title)} bytes=${data.length}`)
  return { id, fileType: ext, title }
}

export async function ensureDocument(
  idRaw: string,
  fileTypeRaw: string,
  templateRoot: string,
  preferredKey?: string | null,
): Promise<DocInfo> {
  const id = sanitizeId(idRaw)
  const fileType = normalizeStoredType(fileTypeRaw)
  const fileName = `${id}.${fileType}`
  await mkdir(docsRoot, { recursive: true })
  const abs = path.join(docsRoot, fileName)
  if (!existsSync(abs)) {
    if (!TEMPLATES[fileType]) throw new Error('no blank template for ' + fileType)
    const tmpl = path.join(templateRoot, 'document-templates', 'new', 'default', TEMPLATES[fileType])
    const tmp = abs + '.' + process.pid + '.' + Date.now() + '.new.tmp'
    await copyFile(tmpl, tmp)
    await rename(tmp, abs)
  }
  const st = await stat(abs)
  const title = titleFor(fileName)
  // Prefer the live editing key from another window. forcesave/status:6 must
  // keep that key; only a later cold open (no preferred key) uses new mtime.
  if (preferredKey && keyBelongsToDocument(preferredKey, id, fileType)) {
    rememberKey(preferredKey, fileName)
    return { id, fileType, fileName, abs, mtimeMs: st.mtimeMs, key: preferredKey, title }
  }
  const key = docKey(id, fileType, st.mtimeMs)
  rememberKey(key, fileName)
  return { id, fileType, fileName, abs, mtimeMs: st.mtimeMs, key, title }
}

/** mtime of the file a key maps to (0 when unknown). */
export async function committedMtime(key: string): Promise<number> {
  const fileName = fileNameForKey(key)
  if (!fileName) return 0
  try {
    return (await stat(path.join(docsRoot, fileName))).mtimeMs
  } catch {
    return 0
  }
}

export function resolveCacheUrlToPath(urlStr: string): string | null {
  let pathname = urlStr
  try {
    pathname = new URL(urlStr).pathname
  } catch {
    // already a path
  }
  const marker = '/cache/files/'
  const idx = pathname.indexOf(marker)
  if (idx < 0) return null
  let rel = decodeURIComponent(pathname.slice(idx + marker.length))
  const parts = rel.split('/').filter(Boolean)
  if (parts.length >= 2 && parts[parts.length - 1] === parts[parts.length - 2]) {
    rel = parts.slice(0, -1).join('/')
  }
  const cacheRoot = path.resolve(path.dirname(cacheData))
  const full = path.resolve(cacheRoot, rel)
  const rootWithSep = cacheRoot.endsWith(path.sep) ? cacheRoot : cacheRoot + path.sep
  if (full !== cacheRoot && !full.startsWith(rootWithSep)) return null
  return full
}

const commitChains = new Map<string, Promise<unknown>>()
const lastCommitMeta = new Map<
  string,
  { key: string; status: number; size: number; srcMtimeMs: number; at: number }
>()

async function withDocCommitLock<T>(fileName: string, fn: () => Promise<T>): Promise<T> {
  const prev = commitChains.get(fileName) || Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tracked = prev.then(() => gate)
  commitChains.set(fileName, tracked)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (commitChains.get(fileName) === tracked) commitChains.delete(fileName)
  }
}

export async function ingestOutput(
  key: string,
  outputPath: string,
  opts: { status?: number } = {},
): Promise<string | null> {
  const fileName = fileNameForKey(key)
  if (!fileName) {
    logSave(`${new Date().toISOString()} skip unknown key=${key} path=${outputPath}`)
    return null
  }
  // Never commit an export of another format (Download As PDF) over the document.
  if (path.extname(outputPath).toLowerCase() !== path.extname(fileName).toLowerCase()) {
    logSave(`${new Date().toISOString()} skip other format file=${fileName} key=${key} path=${outputPath}`)
    return null
  }
  return withDocCommitLock(fileName, async () => {
    const dest = path.join(docsRoot, fileName)
    await mkdir(docsRoot, { recursive: true })
    if (!existsSync(outputPath)) {
      logSave(`${new Date().toISOString()} skip missing output key=${key} path=${outputPath}`)
      return null
    }
    const srcStat = await stat(outputPath)
    if (srcStat.size < 32) {
      logSave(`${new Date().toISOString()} skip tiny output ${outputPath} size=${srcStat.size}`)
      return null
    }
    const status = opts.status ?? 0
    const prev = lastCommitMeta.get(fileName)
    if (prev && prev.key === key && prev.status === 2 && status === 6 && prev.srcMtimeMs >= srcStat.mtimeMs) {
      logSave(
        `${new Date().toISOString()} skip stale status:6 after status:2 file=${fileName} key=${key}`,
      )
      return dest
    }
    if (existsSync(dest)) {
      const destStat = await stat(dest)
      // Never let an older snapshot clobber a newer committed file.
      if (destStat.mtimeMs > srcStat.mtimeMs && destStat.size >= 32) {
        logSave(
          `${new Date().toISOString()} skip older source file=${fileName} key=${key} destMtime=${destStat.mtimeMs} srcMtime=${srcStat.mtimeMs}`,
        )
        return dest
      }
    }
    const tmp =
      dest +
      '.' +
      process.pid +
      '.' +
      Date.now() +
      '.' +
      Math.random().toString(16).slice(2) +
      '.tmp'
    await copyFile(outputPath, tmp)
    try {
      await rename(tmp, dest)
    } catch (err) {
      try {
        unlinkSync(tmp)
      } catch {
        // ignore
      }
      throw err
    }
    const st = await stat(dest)
    lastCommitMeta.set(fileName, {
      key,
      status,
      size: st.size,
      srcMtimeMs: srcStat.mtimeMs,
      at: Date.now(),
    })
    logSave(
      `${new Date().toISOString()} saved ${fileName} from ${outputPath} key=${key} status=${status || '-'} bytes=${st.size}`,
    )
    return dest
  })
}

export async function handleCallbackBody(body: unknown): Promise<{ error: number; saved?: string }> {
  let data: unknown = body
  if (typeof body === 'string') {
    try {
      data = JSON.parse(body)
    } catch {
      return { error: 0 }
    }
  }
  if (!data || typeof data !== 'object') return { error: 0 }
  const rec = data as { status?: number; key?: string; url?: string }
  if ((rec.status === 2 || rec.status === 6) && rec.key) {
    const fileName = fileNameForKey(rec.key)
    const ext = fileName ? path.extname(fileName).slice(1).toLowerCase() : ''
    let src: string | null = rec.url ? resolveCacheUrlToPath(rec.url) : null
    if (!src || !existsSync(src)) src = findLatestOutput(rec.key, ext)
    if (src && existsSync(src)) {
      const saved = await ingestOutput(rec.key, src, { status: rec.status })
      return { error: 0, saved: saved || undefined }
    }
    logSave(`${new Date().toISOString()} callback status=${rec.status} key=${rec.key} missing output url=${rec.url}`)
  }
  return { error: 0 }
}

/**
 * Newest output.<ext> under <key> / <key>_<n>. The suffix is random, not a
 * counter, so the newest is found by mtime, never by name order.
 */
function findLatestOutput(key: string, ext: string): string | null {
  if (!existsSync(cacheData)) return null
  const prefix = key + '_'
  const wanted = ext ? ['output.' + ext] : ['output.docx', 'output.xlsx', 'output.pptx']
  let best: string | null = null
  let bestMtime = -1
  for (const dir of readdirSync(cacheData)) {
    if (dir !== key && !dir.startsWith(prefix)) continue
    for (const name of wanted) {
      const p = path.join(cacheData, dir, name)
      try {
        const m = statSync(p).mtimeMs
        if (m > bestMtime) {
          best = p
          bestMtime = m
        }
      } catch {
        // not there
      }
    }
  }
  return best
}

function startCallbackInboxWatcher() {
  const inbox = path.join(workRoot, 'ds-data', 'callback-inbox')
  mkdirSync(inbox, { recursive: true })
  const pending = new Set<string>()
  const consume = (filename: string) => {
    if (!filename.endsWith('.json')) return
    const full = path.join(inbox, filename)
    if (pending.has(full)) return
    pending.add(full)
    setTimeout(() => {
      pending.delete(full)
      void (async () => {
        // Every window's backend watches the inbox; renaming claims the file
        // so exactly one of them commits it.
        const claimed = full + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.claimed'
        try {
          renameSync(full, claimed)
        } catch {
          return
        }
        try {
          await handleCallbackBody(readFileSync(claimed, 'utf8'))
        } catch (err) {
          logSave(`${new Date().toISOString()} inbox error ${String(err)}`)
        } finally {
          try {
            unlinkSync(claimed)
          } catch {
            // ignore
          }
        }
      })()
    }, 50)
  }
  try {
    for (const name of readdirSync(inbox)) consume(name)
  } catch {
    // ignore
  }
  watch(inbox, (_event, filename) => {
    if (filename) consume(String(filename))
  })
}
