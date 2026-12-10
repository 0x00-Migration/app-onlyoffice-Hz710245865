import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, chmodSync, createReadStream, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { handleCallbackBody, getDocsRoot } from './docs-store'
import { open as fsOpen } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { resolveDataRoot, resolveSidecar } from './paths'

export type DocServiceTarget = {
  mode: 'unix' | 'tcp'
  origin: string
  socket?: string
  pid?: number
  /** True when this backend process spawned DocService. */
  owned?: boolean
  /** True when we reused an already-healthy DocService instead of spawning. */
  reused?: boolean
}

export type SocketMeta = {
  path: string
  inode: number | null
  exists: boolean
}

export type DocServiceDiagnostics = {
  backendPid: number
  reused: boolean
  ownedDocService: boolean
  ownedCallbackGateway: boolean
  target: DocServiceTarget
  docServiceSocket: SocketMeta | null
  callbackSocket: SocketMeta | null
  pidFilePid: number | null
  pidFileAlive: boolean
  socketListeners: number[]
  runtimeRoot: string
  workRoot: string | null
}

let target: DocServiceTarget = {
  mode: 'tcp',
  origin: 'http://127.0.0.1:18000',
}
let child: ChildProcess | null = null
let started = false
let startPromise: Promise<DocServiceTarget> | null = null
let lastReused = false
let ownedDocService = false
let ownedCallbackGateway = false
let lastWorkRoot: string | null = null
let lastRuntimeRoot: string | null = null

/** Default listen wait for DocService after spawn. 20s is too short when the
 *  ~252MB binary starts off 9p under QEMU TCG (official Dopame OS). waitForUnix /
 *  waitForTcp still return as soon as the socket accepts, so fast hosts are not
 *  delayed. Official acdev 0.1.3 may not pass env into the backend, so the
 *  default itself must be long enough. Override with ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS. */
export const DEFAULT_DOCSERVICE_LISTEN_TIMEOUT_MS = 180_000

export function docServiceListenTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS?.trim()
  if (!raw) return DEFAULT_DOCSERVICE_LISTEN_TIMEOUT_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DOCSERVICE_LISTEN_TIMEOUT_MS
  return n
}

/** Runtime files (socks, pid, lock, generated config). Prefer shared ACDE_APP_DATA when present. */
export function resolveRuntimeRoot(workRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ACDE_APP_DATA?.trim() || env.ONLYOFFICE_RUNTIME_ROOT?.trim()
  if (fromEnv) {
    try {
      mkdirSync(fromEnv, { recursive: true })
      return path.resolve(fromEnv)
    } catch {
      // fall through
    }
  }
  const root = path.join(workRoot, 'ds-data')
  mkdirSync(root, { recursive: true })
  return root
}

function callbackSockPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'callback.sock')
}

function docServiceSockPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'docservice.sock')
}

function docServicePidPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'docservice.pid')
}

function startLockPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'docservice.start.lock')
}

function ownerPath(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'docservice.owner.json')
}

let fileGatewayUnix = false
let fileGatewayTcp = false

function handleFileGateway(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pth = url.pathname
  if (pth === '/callback' || pth === '/ds-callback') {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on('end', () => {
      void (async () => {
        try {
          await handleCallbackBody(Buffer.concat(chunks).toString('utf8'))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{"error":0}')
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 1, message: String(err) }))
        }
      })()
    })
    return
  }
  if (pth.startsWith('/doc-store/')) {
    const name = decodeURIComponent(pth.slice('/doc-store/'.length))
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
      res.writeHead(400)
      res.end('bad name')
      return
    }
    const file = path.join(getDocsRoot(), name)
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    createReadStream(file).pipe(res)
    return
  }
  res.writeHead(404)
  res.end('not found')
}

async function unixSockAccepts(sock: string, timeoutMs = 800): Promise<boolean> {
  if (!sock || !existsSync(sock)) return false
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch('http://127.0.0.1/info', { unix: sock } as RequestInit & { unix: string })
      if (res.status < 500) return true
    } catch {
      try {
        const res = await fetch('http://127.0.0.1/', { unix: sock } as RequestInit & { unix: string })
        void res
        return true
      } catch {
        // not ready
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

function socketMeta(sock: string | null | undefined): SocketMeta | null {
  if (!sock) return null
  try {
    if (!existsSync(sock)) return { path: sock, inode: null, exists: false }
    const st = statSync(sock)
    return { path: sock, inode: Number(st.ino), exists: true }
  } catch {
    return { path: sock, inode: null, exists: false }
  }
}

function findUnixSocketListeners(sockPath: string): number[] {
  if (!sockPath || !existsSync('/proc')) return []
  const found = new Set<number>()
  let names: string[] = []
  try {
    names = readdirSync('/proc').filter((n) => /^\d+$/.test(n))
  } catch {
    return []
  }
  for (const n of names) {
    const pid = Number(n)
    try {
      for (const fd of readdirSync(`/proc/${n}/fd`)) {
        try {
          const link = readlinkSync(`/proc/${n}/fd/${fd}`)
          if (link === sockPath || link.endsWith(sockPath)) found.add(pid)
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return [...found]
}

function readPidFile(pidFile: string): number | null {
  try {
    if (!existsSync(pidFile)) return null
    const n = Number(readFileSync(pidFile, 'utf8').trim())
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

/**
 * This window sandbox's network namespace. A page load restarts the backend
 * but keeps the sandbox (and the DocService running in it), so ownership is
 * recorded per sandbox, not per backend process.
 */
const SELF_NETNS = (() => {
  try {
    return readlinkSync('/proc/self/ns/net')
  } catch {
    return ''
  }
})()

function writeOwner(runtimeRoot: string, info: Record<string, unknown>) {
  try {
    writeFileSync(ownerPath(runtimeRoot), JSON.stringify({ ...info, netNs: SELF_NETNS, at: new Date().toISOString() }, null, 2) + '\n')
  } catch {
    // ignore
  }
}

type LockHandle = { release: () => void }

/** Random id of this backend; pids mean nothing across window sandboxes. */
const SELF_ID = randomBytes(8).toString('hex')
/** A start lock not renewed for this long was left by a killed window. */
const START_LOCK_LEASE_MS = 20_000

type LockHolder = { id: string; pid: number; ts: number }

function readHolder(dir: string): LockHolder | null {
  try {
    const h = JSON.parse(readFileSync(path.join(dir, 'holder.json'), 'utf8')) as LockHolder
    return h && typeof h.id === 'string' && typeof h.ts === 'number' ? h : null
  } catch {
    return null
  }
}

function writeHolder(dir: string) {
  const file = path.join(dir, 'holder.json')
  const tmp = `${file}.${SELF_ID}.tmp`
  writeFileSync(tmp, JSON.stringify({ id: SELF_ID, pid: process.pid, ts: Date.now() }))
  renameSync(tmp, file)
}

/**
 * Directory lock with a lease (each window is its own PID namespace, so the
 * old "pid in a file" lock was never judged stale, and a window killed during
 * the slow DocService start blocked every later start). The holder renews the
 * lease while it waits for DocService to listen.
 */
export async function acquireStartLock(runtimeRoot: string, timeoutMs = docServiceListenTimeoutMs() + 60_000): Promise<LockHandle> {
  const dir = startLockPath(runtimeRoot) + '.d'
  mkdirSync(runtimeRoot, { recursive: true })
  // Lock file of older builds: a plain file with a pid; always stale now.
  try {
    if (existsSync(startLockPath(runtimeRoot))) unlinkSync(startLockPath(runtimeRoot))
  } catch {
    // ignore
  }
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      mkdirSync(dir)
      writeHolder(dir)
      const renew = setInterval(() => {
        const h = readHolder(dir)
        if (h && h.id === SELF_ID) {
          try {
            writeHolder(dir)
          } catch {
            // ignore
          }
        }
      }, START_LOCK_LEASE_MS / 4)
      return {
        release: () => {
          clearInterval(renew)
          const h = readHolder(dir)
          if (h && h.id !== SELF_ID) return
          try {
            rmSync(dir, { recursive: true, force: true })
          } catch {
            // ignore
          }
        },
      }
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : ''
      if (code !== 'EEXIST') throw err
      const h = readHolder(dir)
      let stale = false
      if (!h) {
        try {
          stale = Date.now() - statSync(dir).mtimeMs > 3_000
        } catch {
          stale = true
        }
      } else {
        stale = Date.now() - h.ts > START_LOCK_LEASE_MS
      }
      if (stale) {
        const again = readHolder(dir)
        if ((again?.id ?? null) === (h?.id ?? null) && (again?.ts ?? 0) === (h?.ts ?? 0)) {
          const trash = `${dir}.stale-${SELF_ID}-${Date.now()}`
          try {
            renameSync(dir, trash)
            rmSync(trash, { recursive: true, force: true })
          } catch {
            // someone else broke it first
          }
        }
        continue
      }
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error('timeout acquiring DocService start lock')
}

/**
 * Start the callback/doc-store unix gateway only when needed.
 * Never unlink a healthy socket another backend may own.
 */
export async function startFileGateway(
  runtimeRoot: string,
  alsoTcp: boolean,
  opts: { forceReplace?: boolean } = {},
): Promise<{ owned: boolean }> {
  let owned = ownedCallbackGateway
  if (!fileGatewayUnix) {
    const sock = callbackSockPath(runtimeRoot)
    mkdirSync(path.dirname(sock), { recursive: true })
    const healthy = !opts.forceReplace && (await unixSockAccepts(sock, 600))
    if (healthy) {
      // Another backend already serves callback.sock; reuse it.
      fileGatewayUnix = true
      owned = false
      ownedCallbackGateway = false
    } else {
      if (existsSync(sock)) {
        try {
          unlinkSync(sock)
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve, reject) => {
        const server = http.createServer(handleFileGateway)
        server.once('error', reject)
        server.listen(sock, () => resolve())
      })
      fileGatewayUnix = true
      owned = true
      ownedCallbackGateway = true
    }
  }
  if (alsoTcp && !fileGatewayTcp) {
    await new Promise<void>((resolve, reject) => {
      const server = http.createServer(handleFileGateway)
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err && err.code === 'EADDRINUSE') resolve()
        else reject(err)
      })
      server.listen(18081, '127.0.0.1', () => resolve())
    })
    fileGatewayTcp = true
  }
  return { owned }
}

function ensurePreloadSo(workRoot: string, runtimeRoot?: string): string | null {
  const extra = [path.join(workRoot, 'ds-data')]
  if (runtimeRoot) extra.unshift(runtimeRoot)
  const found = resolveSidecar('ds-preload.so', {
    extraDirs: extra,
  })
  if (found) return found
  const src = resolveSidecar('ds-preload.c')
  const out = path.join(runtimeRoot || path.join(workRoot, 'ds-data'), 'ds-preload.so')
  if (!src) return null
  try {
    mkdirSync(path.dirname(out), { recursive: true })
    const r = spawnSync('gcc', ['-shared', '-fPIC', '-O2', '-o', out, src, '-ldl'], { encoding: 'utf8' })
    if (r.status === 0 && existsSync(out)) return out
  } catch {
    // ignore
  }
  return null
}

function stopLegacyFileServer() {
  try {
    for (const n of readdirSync('/proc')) {
      if (!/^\d+$/.test(n)) continue
      try {
        const cmd = readFileSync(`/proc/${n}/cmdline`, 'utf8')
        if (cmd.includes('start-fileserver.py')) process.kill(Number(n), 'SIGTERM')
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}


export function getDocServiceTarget(): DocServiceTarget {
  return target
}

export function docServiceFetch(pathAndQuery: string, init?: RequestInit): Promise<Response> {
  const t = getDocServiceTarget()
  const url = (t.mode === 'tcp' ? t.origin : 'http://127.0.0.1') + pathAndQuery
  const opts: RequestInit & { unix?: string } = { ...init }
  if (t.mode === 'unix' && t.socket) opts.unix = t.socket
  return fetch(url, opts)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isOurDocservice(pid: number, dsRoot: string): boolean {
  try {
    const exe = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return exe.includes('DocService/docservice') || exe.includes(dsRoot)
  } catch {
    return false
  }
}

async function waitForUnix(sock: string, timeoutMs: number, gaveUp: () => boolean = () => false): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs && !gaveUp()) {
    if (existsSync(sock)) {
      try {
        const res = await fetch('http://127.0.0.1/info', { unix: sock } as RequestInit & { unix: string })
        if (res.status < 500) return true
      } catch {
        try {
          const res = await fetch('http://127.0.0.1/', { unix: sock } as RequestInit & { unix: string })
          void res
          return true
        } catch {
          // not ready
        }
      }
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

async function waitForTcp(origin: string, timeoutMs: number, gaveUp: () => boolean = () => false): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs && !gaveUp()) {
    try {
      const res = await fetch(origin + '/info')
      if (res.status < 500) return true
    } catch {
      try {
        await new Promise<void>((resolve, reject) => {
          const req = http.get(origin + '/', (res) => {
            res.resume()
            resolve()
          })
          req.on('error', reject)
          req.setTimeout(500, () => {
            req.destroy()
            reject(new Error('timeout'))
          })
        })
        return true
      } catch {
        // not ready
      }
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

/**
 * The converter (x2t) reads AllFonts.js, font_selection.bin and
 * DoctRenderer.config from the directory of its own executable. The packaged
 * AllFonts.js / font_selection.bin are generated at build time and name font
 * files by the build machine's absolute paths (/root/oo-build/..., or the CI
 * runner's), which do not exist where the app is installed. Text measuring in
 * the spreadsheet engine then read a null font file, and assembling every
 * xlsx save failed ("TypeError: Cannot read property 'length' of null",
 * DoctRenderer error "open"): spreadsheet edits never reached the file
 * (CES 2026-12-10).
 *
 * So, once per install location, build a converter directory in the app data:
 * x2t itself (hard link, else copy) so its own directory is this one, the
 * other packaged files linked in, and AllFonts.js / font_selection.bin
 * generated by the packaged allfontsgen from the fonts where they really are.
 * Returns the x2t path to use, or the packaged one if anything fails.
 */
async function prepareConverter(dsRoot: string, dataRoot: string): Promise<string> {
  const pkgBin = path.join(dsRoot, 'server/FileConverter/bin')
  const pkgX2t = path.join(pkgBin, 'x2t')
  const dir = path.join(dataRoot, 'x2t-bin')
  const marker = path.join(dir, 'prepared.json')
  let stamp = ''
  try {
    stamp = JSON.stringify({ dsRoot, x2t: statSync(pkgX2t).size, mtime: Math.round(statSync(pkgX2t).mtimeMs), v: 1 })
  } catch {
    return pkgX2t
  }
  try {
    if (existsSync(marker) && readFileSync(marker, 'utf8') === stamp && existsSync(path.join(dir, 'x2t'))) {
      return path.join(dir, 'x2t')
    }
  } catch {
    // rebuild below
  }
  try {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    for (const name of readdirSync(pkgBin)) {
      if (name === 'x2t' || name === 'AllFonts.js' || name === 'font_selection.bin' || name === 'DoctRenderer.config' || name === 'fonts.log') continue
      symlinkSync(path.join(pkgBin, name), path.join(dir, name))
    }
    const x2t = path.join(dir, 'x2t')
    try {
      linkSync(pkgX2t, x2t)
    } catch {
      copyFileSync(pkgX2t, x2t)
      chmodSync(x2t, 0o755)
    }
    const fontsArgs = [
      `--input=${path.join(dsRoot, 'core-fonts')}`,
      `--allfonts=${path.join(dir, 'AllFonts.js')}`,
      `--selection=${path.join(dir, 'font_selection.bin')}`,
      '--use-system=true',
      '--use-system-user-fonts=false',
    ]
    const custom = path.join(dsRoot, '..', 'Data', 'custom-fonts')
    if (existsSync(custom)) fontsArgs.splice(1, 0, `--input=${custom}`)
    const code = await new Promise<number | null>((resolve) => {
      const p = spawn(path.join(dsRoot, 'server/tools/allfontsgen'), fontsArgs, {
        cwd: dir,
        stdio: 'ignore',
        env: { ...process.env, LD_LIBRARY_PATH: `${pkgBin}${process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : ''}` },
      })
      const t = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, 120000)
      p.once('error', () => { clearTimeout(t); resolve(null) })
      p.once('close', (c) => { clearTimeout(t); resolve(c) })
    })
    if (code !== 0 || !existsSync(path.join(dir, 'AllFonts.js')) || !existsSync(path.join(dir, 'font_selection.bin'))) {
      throw new Error('allfontsgen exit ' + code)
    }
    const sdk = path.join(dsRoot, 'sdkjs')
    writeFileSync(path.join(dir, 'DoctRenderer.config'), [
      '<Settings>',
      `<file>${path.join(sdk, 'common/Native/native.js')}</file>`,
      `<file>${path.join(sdk, 'common/Native/jquery_native.js')}</file>`,
      `<allfonts>${path.join(dir, 'AllFonts.js')}</allfonts>`,
      `<file>${path.join(dsRoot, 'web-apps/vendor/xregexp/xregexp-all-min.js')}</file>`,
      `<sdkjs>${sdk}</sdkjs>`,
      `<dictionaries>${path.join(dsRoot, 'dictionaries')}</dictionaries>`,
      '</Settings>',
      '',
    ].join(String.fromCharCode(10)))
    writeFileSync(marker, stamp)
    console.log('[oo] converter prepared in ' + dir + ' (fonts indexed where installed)')
    return x2t
  } catch (e) {
    console.error('[oo] converter preparation failed, using the packaged x2t: ' + (e && (e as Error).message))
    return pkgX2t
  }
}

function writeLocalConfig(workRoot: string, dsRoot: string, configDir: string, dataRoot: string, x2tPath?: string) {
  mkdirSync(configDir, { recursive: true })
  mkdirSync(path.join(configDir, 'log4js'), { recursive: true })
  // ds-config/ is not in the repo; the official package ships the same files under etc/ in the extracted deb.
  const srcDir = [
    path.join(workRoot, 'ds-config'),
    path.resolve(dsRoot, '../../../../etc/onlyoffice/documentserver'),
  ].find((dir) => existsSync(path.join(dir, 'default.json'))) ?? path.join(workRoot, 'ds-config')
  for (const name of ['default.json', 'production-linux.json']) {
    const src = path.join(srcDir, name)
    if (existsSync(src)) writeFileSync(path.join(configDir, name), readFileSync(src))
  }
  const logSrc = path.join(srcDir, 'log4js', 'production.json')
  if (existsSync(logSrc)) writeFileSync(path.join(configDir, 'log4js', 'production.json'), readFileSync(logSrc))

  const local = {
    log: { filePath: path.join(configDir, 'log4js', 'production.json') },
    runtimeConfig: { filePath: path.join(dataRoot, 'ds-data', 'runtime.json') },
    storage: { fs: { folderPath: path.join(dataRoot, 'ds-data', 'cache', 'files') } },
    license: {
      license_file: path.join(dataRoot, 'ds-data', 'license.lic'),
      packageType: 0,
    },
    queue: { type: 'memory' },
    wopi: { htmlTemplate: path.join(dsRoot, 'web-apps/apps/api/wopi') },
    services: {
      CoAuthoring: {
        server: {
          host: '127.0.0.1',
          port: 18000,
          newFileTemplate: path.join(dsRoot, 'document-templates/new'),
          documentFormatsFile: path.join(dsRoot, 'document-formats/onlyoffice-docs-formats.json'),
          editorDataStorage: 'editorDataMemory',
          static_content: {
            '/fonts': { path: path.join(dsRoot, 'fonts'), options: { maxAge: '7d' } },
            '/sdkjs': { path: path.join(dsRoot, 'sdkjs'), options: { maxAge: '7d' } },
            '/web-apps': { path: path.join(dsRoot, 'web-apps'), options: { maxAge: '7d' } },
            '/welcome': { path: path.join(dsRoot, 'server/welcome'), options: { maxAge: '7d' } },
            '/info': { path: path.join(dsRoot, 'server/info'), options: { maxAge: 0 } },
            '/sdkjs-plugins': { path: path.join(dsRoot, 'sdkjs-plugins'), options: { maxAge: '7d' } },
            '/dictionaries': { path: path.join(dsRoot, 'dictionaries'), options: { maxAge: '7d' } },
            '/doc-store': {
              path: path.join(dataRoot, 'ds-data/docs'),
              options: { maxAge: 0, cacheControl: 'no-cache' },
            },
          },
        },
        utils: { utils_common_fontdir: '/usr/share/fonts' },
        sql: { type: 'memory' },
        autoAssembly: { enable: true, interval: '15s', step: '5s' },
        token: { enable: { browser: false, request: { inbox: false, outbox: false } } },
        'request-filtering-agent': { allowPrivateIPAddress: true, allowMetaIPAddress: true },
        ipfilter: { rules: [{ address: '*', allowed: true }] },
        requestDefaults: { rejectUnauthorized: false, checksumVerification: false },
        sockjs: { sockjs_url: '/web-apps/vendor/sockjs/sockjs.min.js', websocket: false },
        socketio: {
          connection: {
            path: '/doc/',
            serveClient: false,
            pingTimeout: 20000,
            pingInterval: 4000,
            maxHttpBufferSize: 100000000,
          },
        },
      },
    },
    FileConverter: {
      converter: {
        fontDir: '/usr/share/fonts',
        presentationThemesDir: path.join(dsRoot, 'sdkjs/slide/themes'),
        x2tPath: x2tPath || path.join(dsRoot, 'server/FileConverter/bin/x2t'),
        docbuilderPath: path.join(dsRoot, 'server/FileConverter/bin/docbuilder'),
      },
    },
  }
  writeFileSync(path.join(configDir, 'local.json'), JSON.stringify(local, null, 2) + '\n')
}

async function spawnDocService(opts: {
  workRoot: string
  dsRoot: string
  runtimeRoot: string
  useUnix: boolean
  replaceSock?: boolean
}): Promise<DocServiceTarget> {
  const { workRoot, dsRoot, runtimeRoot, useUnix } = opts
  const dataRoot = resolveDataRoot(workRoot)
  const bin = path.join(dsRoot, 'server/DocService/docservice')
  if (!existsSync(bin)) throw new Error('DocService binary missing: ' + bin)

  const sock = docServiceSockPath(runtimeRoot)
  const pidFile = docServicePidPath(runtimeRoot)
  const hook = resolveSidecar('ds-hook.cjs')
  if (!hook) throw new Error('ds-hook.cjs missing (looked upward from backend / app)')
  const configDir = path.join(runtimeRoot, 'runtime-config')
  const logFile = path.join(dataRoot, 'ds-logs', 'docservice.out')
  mkdirSync(path.join(dataRoot, 'ds-logs'), { recursive: true })
  mkdirSync(path.join(dataRoot, 'ds-data', 'callback-inbox'), { recursive: true })
  mkdirSync(runtimeRoot, { recursive: true })
  writeLocalConfig(workRoot, dsRoot, configDir, dataRoot, await prepareConverter(dsRoot, dataRoot))

  // Only the lock holder that decided to spawn may replace a stale socket.
  if (useUnix && opts.replaceSock && existsSync(sock)) {
    try {
      unlinkSync(sock)
    } catch {
      // ignore
    }
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production-linux',
    NODE_CONFIG_DIR: configDir,
    NODE_DISABLE_COLORS: '1',
    APPLICATION_NAME: 'ONLYOFFICE',
    PKG_NATIVE_CACHE_PATH: path.join(runtimeRoot, 'pkg-cache'),
    LD_LIBRARY_PATH: `${path.join(dsRoot, 'server/FileConverter/bin')}${process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : ''}`,
    SUPPRESS_NO_CONFIG_WARNING: '1',
    ONLYOFFICE_WORK_ROOT: workRoot,
    ONLYOFFICE_DATA_ROOT: dataRoot,
    ONLYOFFICE_DOCS_ROOT: path.join(dataRoot, 'ds-data/docs'),
    ONLYOFFICE_CACHE_ROOT: path.join(dataRoot, 'ds-data/cache/files'),
    ONLYOFFICE_CALLBACK_INBOX: path.join(dataRoot, 'ds-data/callback-inbox'),
    ONLYOFFICE_LISTEN_PORT: '18000',
    ONLYOFFICE_CALLBACK_SOCK: callbackSockPath(runtimeRoot),
    ONLYOFFICE_CALLBACK_PORT: '18081',
    ONLYOFFICE_RUNTIME_ROOT: runtimeRoot,
    // Our hook replaces the runtime's listen hook (acde-listen.js). Two V8
    // platform threads and two libuv threads: each window may hold at most
    // 256 tasks (processes + threads) and x2t runs beside DocService.
    NODE_OPTIONS: `--require ${hook} --v8-pool-size=2`,
    UV_THREADPOOL_SIZE: '2',
    NO_PROXY: '127.0.0.1,localhost,::1,acde.local',
    no_proxy: '127.0.0.1,localhost,::1,acde.local',
  }
  // The sandbox sets HTTP(S)_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY and that
  // proxy refuses loopback; DocService only talks to itself and our hook.
  delete env.BUN_OPTIONS
  for (const k of Object.keys(env)) {
    const upper = k.toUpperCase()
    if (upper === 'HTTP_PROXY' || upper === 'HTTPS_PROXY' || upper === 'ALL_PROXY' || upper === 'NODE_USE_ENV_PROXY') {
      delete env[k]
    }
  }
  if (useUnix) {
    env.ONLYOFFICE_LISTEN_SOCK = sock
    const so = ensurePreloadSo(workRoot, runtimeRoot)
    if (so) {
      env.LD_PRELOAD = so + (env.LD_PRELOAD ? ':' + env.LD_PRELOAD : '')
    }
  }

  const logFd = await fsOpen(logFile, 'a')
  // Keep a local handle. The previous child's 'exit' may still fire after a
  // listen-timeout SIGTERM and would otherwise null the module-level `child`
  // between spawn and `child.pid` (TypeError: null is not an object).
  // Detach so a second window's backend can keep using DocService if this
  // backend process exits first (acdev 0.1.3 starts one backend per window).
  const proc = spawn(bin, [], {
    cwd: path.join(dsRoot, 'server/DocService'),
    env,
    stdio: ['ignore', logFd.fd, logFd.fd],
    detached: true,
  })
  child = proc
  let exited = false
  proc.once('exit', () => {
    exited = true
  })
  // Without a listener a failed spawn (missing / non-executable binary) is
  // an uncaught 'error' event and takes the whole backend down. Log it; the
  // listen wait below then fails and the editor shows the error banner.
  proc.on('error', (err) => {
    try {
      writeFileSync(logFile, `${new Date().toISOString()} docservice spawn error: ${err}\n`, { flag: 'a' })
    } catch {
      // ignore
    }
    console.error('[oo] DocService spawn error:', err)
    exited = true
  })
  try {
    proc.unref()
  } catch {
    // ignore
  }
  await logFd.close()
  const pid = proc.pid
  if (pid) writeFileSync(pidFile, String(pid))
  writeOwner(runtimeRoot, {
    backendPid: process.pid,
    docservicePid: pid || null,
    socket: useUnix ? sock : null,
    mode: useUnix ? 'unix' : 'tcp',
  })
  proc.on('exit', (code, signal) => {
    started = false
    if (child === proc) child = null
    const line = `${new Date().toISOString()} docservice exit code=${code} signal=${signal}\n`
    try {
      writeFileSync(logFile, line, { flag: 'a' })
    } catch {
      // ignore
    }
  })

  const listenTimeoutMs = docServiceListenTimeoutMs()
  if (useUnix) {
    // Stop waiting as soon as the process is gone (spawn error, crash).
    const ok = await waitForUnix(sock, listenTimeoutMs, () => exited)
    if (ok) {
      target = {
        mode: 'unix',
        origin: 'http://127.0.0.1:18000',
        socket: sock,
        pid,
        owned: true,
        reused: false,
      }
      ownedDocService = true
      return target
    }
    try {
      if (pid && pidAlive(pid)) process.kill(pid, 'SIGTERM')
    } catch {
      // ignore
    }
    if (child === proc) child = null
    throw new Error('DocService did not listen on unix socket in time')
  }

  const ok = await waitForTcp('http://127.0.0.1:18000', listenTimeoutMs, () => exited)
  if (!ok) {
    try {
      if (pid && pidAlive(pid)) process.kill(pid, 'SIGTERM')
    } catch {
      // ignore
    }
    if (child === proc) child = null
    throw new Error('DocService did not listen on 127.0.0.1:18000 in time')
  }
  target = { mode: 'tcp', origin: 'http://127.0.0.1:18000', pid, owned: true, reused: false }
  ownedDocService = true
  return target
}

/**
 * Is a DocService already serving the shared socket? Decided by the socket
 * alone: pids in docservice.pid come from another window's PID namespace and
 * may name an unrelated process here.
 */
async function probeExistingDocService(
  runtimeRoot: string,
  _dsRoot: string,
): Promise<DocServiceTarget | null> {
  const sock = docServiceSockPath(runtimeRoot)
  if (existsSync(sock) && (await waitForUnix(sock, 2000))) {
    return {
      mode: 'unix',
      origin: 'http://127.0.0.1:18000',
      socket: sock,
      pid: readPidFile(docServicePidPath(runtimeRoot)) || undefined,
      owned: false,
      reused: true,
    }
  }
  // TCP fallback probe (manual/dev only; the port is per window netns).
  if (await waitForTcp('http://127.0.0.1:18000', 800)) {
    return { mode: 'tcp', origin: 'http://127.0.0.1:18000', owned: false, reused: true }
  }
  return null
}

/**
 * Ensure one shared DocService for every backend window.
 * Uses a work/runtime-dir lock because acdev 0.1.3 starts one backend per window
 * and schema has no backend.lifetime=app.
 */
let lastOpts: { workRoot: string; dsRoot: string } | null = null
let lastStartError: { err: unknown; at: number } | null = null
const START_RETRY_MS = 30_000

export function ensureDocService(opts: { workRoot: string; dsRoot: string }): Promise<DocServiceTarget> {
  lastOpts = opts
  if (startPromise) return startPromise
  // After a failed start, do not respawn (and wait again) on every request.
  if (lastStartError && Date.now() - lastStartError.at < START_RETRY_MS) return Promise.reject(lastStartError.err)
  startPromise = (async () => {
    const { workRoot, dsRoot } = opts
    const runtimeRoot = resolveRuntimeRoot(workRoot)
    lastWorkRoot = workRoot
    lastRuntimeRoot = runtimeRoot
    const dataRoot = resolveDataRoot(workRoot)
    mkdirSync(runtimeRoot, { recursive: true })
    mkdirSync(path.join(dataRoot, 'ds-logs'), { recursive: true })

    const lock = await acquireStartLock(runtimeRoot)
    try {
      stopLegacyFileServer()

      // Probe BEFORE touching sockets. Never unlink a healthy shared instance.
      const existing = await probeExistingDocService(runtimeRoot, dsRoot)
      if (existing) {
        await startFileGateway(runtimeRoot, existing.mode === 'tcp', { forceReplace: false })
        target = existing
        lastReused = true
        ownedDocService = false
        started = true
        try {
          writeFileSync(
            path.join(dataRoot, 'ds-logs', 'docservice.out'),
            `${new Date().toISOString()} reused DocService mode=${existing.mode} pid=${existing.pid || '?'} socket=${existing.socket || ''} backendPid=${process.pid}\n`,
            { flag: 'a' },
          )
        } catch {
          // ignore
        }
        return target
      }

      // No healthy instance: this lock holder may replace stale socks and spawn.
      await startFileGateway(runtimeRoot, false, { forceReplace: true })

      try {
        const t = await spawnDocService({
          workRoot,
          dsRoot,
          runtimeRoot,
          useUnix: true,
          replaceSock: true,
        })
        lastReused = false
        started = true
        return t
      } catch (err) {
        try {
          writeFileSync(
            path.join(dataRoot, 'ds-logs', 'docservice.out'),
            `${new Date().toISOString()} unix listen failed: ${err}; falling back to 127.0.0.1:18000\n`,
            { flag: 'a' },
          )
        } catch {
          // ignore
        }
        await startFileGateway(runtimeRoot, true, { forceReplace: false })
        const t = await spawnDocService({
          workRoot,
          dsRoot,
          runtimeRoot,
          useUnix: false,
          replaceSock: false,
        })
        lastReused = false
        started = true
        return t
      }
    } finally {
      lock.release()
    }
  })().catch((err) => {
    startPromise = null
    lastStartError = { err, at: Date.now() }
    throw err
  })
  return startPromise
}

let recovering: Promise<DocServiceTarget> | null = null

/**
 * DocService lives in the sandbox of the window that started it and dies with
 * that window. When the shared socket stops answering, start a new one here
 * (the start lock makes sure only one window does). Unsaved co-editing state
 * of the old instance is lost; the editor reloads from the last saved file.
 */
export function recoverDocService(): Promise<DocServiceTarget> {
  if (recovering) return recovering
  recovering = (async () => {
    try {
      const t = getDocServiceTarget()
      if (t.mode === 'unix' && t.socket && (await unixSockAccepts(t.socket, 800))) return t
      if (t.mode === 'tcp' && (await waitForTcp(t.origin, 800))) return t
      if (!lastOpts) throw new Error('DocService was never started')
      startPromise = null
      lastStartError = null
      started = false
      ownedDocService = false
      try {
        const dataRoot = resolveDataRoot(lastOpts.workRoot)
        writeFileSync(
          path.join(dataRoot, 'ds-logs', 'docservice.out'),
          `${new Date().toISOString()} DocService unreachable (socket ${t.socket || t.origin}); restarting from backendPid=${process.pid}
`,
          { flag: 'a' },
        )
      } catch {
        // ignore
      }
      return await ensureDocService(lastOpts)
    } finally {
      recovering = null
    }
  })()
  return recovering
}

/** Did this window's backend start the DocService that is serving now? */
export function ownsDocService(): boolean {
  if (ownedDocService) return true
  // Started by an earlier backend of this same window (before a page load).
  if (!SELF_NETNS || !lastRuntimeRoot) return false
  try {
    const owner = JSON.parse(readFileSync(ownerPath(lastRuntimeRoot), 'utf8')) as { netNs?: string }
    return owner.netNs === SELF_NETNS
  } catch {
    return false
  }
}

export function getDocServiceDiagnostics(opts: { deep?: boolean } = {}): DocServiceDiagnostics {
  const workRoot = lastWorkRoot
  const runtimeRoot = lastRuntimeRoot || (workRoot ? resolveRuntimeRoot(workRoot) : '')
  const ds = getDocServiceTarget()
  const sock = ds.socket || (runtimeRoot ? docServiceSockPath(runtimeRoot) : null)
  const cb = runtimeRoot ? callbackSockPath(runtimeRoot) : null
  const pidFile = runtimeRoot ? docServicePidPath(runtimeRoot) : ''
  const pidFilePid = pidFile ? readPidFile(pidFile) : null
  return {
    backendPid: process.pid,
    reused: lastReused || !!ds.reused,
    ownedDocService,
    ownedCallbackGateway,
    target: ds,
    docServiceSocket: socketMeta(sock),
    callbackSocket: socketMeta(cb),
    pidFilePid,
    pidFileAlive: !!(pidFilePid && pidAlive(pidFilePid)),
    // Scanning /proc is synchronous and slow; only on request (?deep=1).
    socketListeners: opts.deep && sock ? findUnixSocketListeners(sock) : [],
    runtimeRoot: runtimeRoot || '',
    workRoot,
  }
}

void started

// preload-setsockopt: fake TCP opts on unix fds
