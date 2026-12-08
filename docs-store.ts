import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { copyFile, mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { resolveDataRoot } from './paths'

const TEMPLATES: Record<string, string> = {
  docx: 'new.docx',
  xlsx: 'new.xlsx',
  pptx: 'new.pptx',
}

export type DocInfo = {
  id: string
  fileType: string
  fileName: string
  abs: string
  mtimeMs: number
  key: string
}

let workRoot = ''
let docsRoot = ''
let cacheData = ''
let keysFile = ''
let saveLog = ''
const keyToFile = new Map<string, string>()
let watching = false

export function initDocsStore(root: string) {
  workRoot = resolveDataRoot(path.resolve(root))
  docsRoot = path.join(workRoot, 'ds-data', 'docs')
  cacheData = path.join(workRoot, 'ds-data', 'cache', 'files', 'data')
  keysFile = path.join(docsRoot, 'keys.json')
  saveLog = path.join(docsRoot, 'saves.log')
  mkdirSync(docsRoot, { recursive: true })
  mkdirSync(cacheData, { recursive: true })
  loadKeys()
  startOutputWatcher()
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

function loadKeys() {
  keyToFile.clear()
  try {
    const raw = JSON.parse(readFileSync(keysFile, 'utf8')) as Record<string, string>
    for (const [k, v] of Object.entries(raw)) keyToFile.set(k, v)
  } catch {
    // first run
  }
}

function persistKeys() {
  const obj: Record<string, string> = {}
  for (const [k, v] of keyToFile) obj[k] = v
  mkdirSync(docsRoot, { recursive: true })
  writeFileSync(keysFile, JSON.stringify(obj, null, 2) + '\n')
}

function logSave(line: string) {
  mkdirSync(docsRoot, { recursive: true })
  writeFileSync(saveLog, line + '\n', { flag: 'a' })
}

export function rememberKey(key: string, fileName: string) {
  keyToFile.set(key, fileName)
  persistKeys()
}

export function fileNameForKey(key: string): string | null {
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
  const obj: Record<string, string> = {}
  for (const [k, v] of keyToFile) obj[k] = v
  return obj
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
    await copyFile(tmpl, abs)
  }
  const st = await stat(abs)
  // Prefer the live editing key from another window. forcesave/status:6 must
  // keep that key; only a later cold open (no preferred key) uses new mtime.
  if (preferredKey && keyBelongsToDocument(preferredKey, id, fileType)) {
    rememberKey(preferredKey, fileName)
    return { id, fileType, fileName, abs, mtimeMs: st.mtimeMs, key: preferredKey }
  }
  const key = docKey(id, fileType, st.mtimeMs)
  rememberKey(key, fileName)
  return { id, fileType, fileName, abs, mtimeMs: st.mtimeMs, key }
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

export async function ingestOutput(key: string, outputPath: string): Promise<string | null> {
  const fileName = fileNameForKey(key)
  if (!fileName) {
    logSave(`${new Date().toISOString()} skip unknown key=${key} path=${outputPath}`)
    return null
  }
  const dest = path.join(docsRoot, fileName)
  await mkdir(docsRoot, { recursive: true })
  const tmp = dest + '.tmp'
  await copyFile(outputPath, tmp)
  try {
    const st = await stat(tmp)
    if (st.size < 32) {
      logSave(`${new Date().toISOString()} skip tiny output ${tmp} size=${st.size}`)
      return null
    }
  } catch {
    return null
  }
  await copyFile(tmp, dest)
  try {
    unlinkSync(tmp)
  } catch {
    // ignore
  }
  const st = await stat(dest)
  logSave(`${new Date().toISOString()} saved ${fileName} from ${outputPath} key=${key} bytes=${st.size}`)
  return dest
}

export async function handleCallbackBody(body: unknown): Promise<{ error: number; saved?: string }> {
  const data = typeof body === 'string' ? JSON.parse(body) : body
  if (!data || typeof data !== 'object') return { error: 0 }
  const rec = data as { status?: number; key?: string; url?: string }
  if ((rec.status === 2 || rec.status === 6) && rec.key) {
    let src: string | null = rec.url ? resolveCacheUrlToPath(rec.url) : null
    if (!src || !existsSync(src)) src = findLatestOutput(rec.key)
    if (src && existsSync(src)) {
      const saved = await ingestOutput(rec.key, src)
      return { error: 0, saved: saved || undefined }
    }
    logSave(`${new Date().toISOString()} callback status=${rec.status} key=${rec.key} missing output url=${rec.url}`)
  }
  return { error: 0 }
}

function findLatestOutput(key: string): string | null {
  if (!existsSync(cacheData)) return null
  const names = readdirSync(cacheData)
  const prefix = key + '_'
  const dirs = names.filter((n) => n === key || n.startsWith(prefix)).sort()
  const wanted = ['output.docx', 'output.xlsx', 'output.pptx', 'output.pdf']
  for (let i = dirs.length - 1; i >= 0; i--) {
    const dir = path.join(cacheData, dirs[i])
    for (const name of wanted) {
      const p = path.join(dir, name)
      if (existsSync(p)) return p
    }
  }
  return null
}

export function startOutputWatcher() {
  if (watching) return
  watching = true
  mkdirSync(cacheData, { recursive: true })
  const pending = new Set<string>()
  watch(cacheData, { recursive: true }, (_event, filename) => {
    if (!filename) return
    const base = path.basename(filename)
    if (!/^output\.(docx|xlsx|pptx|pdf)$/i.test(base)) return
    const full = path.join(cacheData, filename)
    if (pending.has(full)) return
    pending.add(full)
    setTimeout(() => {
      pending.delete(full)
      void (async () => {
        try {
          if (!existsSync(full)) return
          const dir = path.basename(path.dirname(full))
          const key = dir.replace(/_\d+$/, '')
          await ingestOutput(key, full)
        } catch (err) {
          logSave(`${new Date().toISOString()} watch error ${String(err)}`)
        }
      })()
    }, 400)
  })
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
        try {
          if (!existsSync(full)) return
          const raw = readFileSync(full, 'utf8')
          await handleCallbackBody(raw)
          try {
            unlinkSync(full)
          } catch {
            // ignore
          }
        } catch (err) {
          logSave(`${new Date().toISOString()} inbox error ${String(err)}`)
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
    if (filename) consume(filename)
  })
}
