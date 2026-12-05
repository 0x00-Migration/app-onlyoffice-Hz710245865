import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { handleCallbackBody, getDocsRoot } from './docs-store'
import { open as fsOpen } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type DocServiceTarget = {
  mode: 'unix' | 'tcp'
  origin: string
  socket?: string
  pid?: number
}

let target: DocServiceTarget = {
  mode: 'tcp',
  origin: 'http://127.0.0.1:18000',
}
let child: ChildProcess | null = null
let started = false
let startPromise: Promise<DocServiceTarget> | null = null

const here = path.dirname(fileURLToPath(import.meta.url))

function callbackSockPath(workRoot: string): string {
  return path.join(workRoot, 'ds-data', 'callback.sock')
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

export function startFileGateway(workRoot: string, alsoTcp: boolean) {
  if (!fileGatewayUnix) {
    const sock = callbackSockPath(workRoot)
    mkdirSync(path.dirname(sock), { recursive: true })
    try {
      unlinkSync(sock)
    } catch {
      // ignore
    }
    http.createServer(handleFileGateway).listen(sock)
    fileGatewayUnix = true
  }
  if (alsoTcp && !fileGatewayTcp) {
    http.createServer(handleFileGateway).listen(18081, '127.0.0.1')
    fileGatewayTcp = true
  }
}

function ensurePreloadSo(workRoot: string): string | null {
  const candidates = [path.join(here, 'ds-preload.so'), path.join(workRoot, 'ds-data', 'ds-preload.so')]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  const src = path.join(here, 'ds-preload.c')
  const out = path.join(workRoot, 'ds-data', 'ds-preload.so')
  if (!existsSync(src)) return null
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

async function waitForUnix(sock: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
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

async function waitForTcp(origin: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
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

function writeLocalConfig(workRoot: string, dsRoot: string, configDir: string) {
  mkdirSync(configDir, { recursive: true })
  mkdirSync(path.join(configDir, 'log4js'), { recursive: true })
  const srcDir = path.join(workRoot, 'ds-config')
  for (const name of ['default.json', 'production-linux.json']) {
    const src = path.join(srcDir, name)
    if (existsSync(src)) writeFileSync(path.join(configDir, name), readFileSync(src))
  }
  const logSrc = path.join(srcDir, 'log4js', 'production.json')
  if (existsSync(logSrc)) writeFileSync(path.join(configDir, 'log4js', 'production.json'), readFileSync(logSrc))

  const local = {
    log: { filePath: path.join(configDir, 'log4js', 'production.json') },
    runtimeConfig: { filePath: path.join(workRoot, 'ds-data', 'runtime.json') },
    storage: { fs: { folderPath: path.join(workRoot, 'ds-data', 'cache', 'files') } },
    license: {
      license_file: path.join(workRoot, 'ds-data', 'license.lic'),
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
              path: path.join(workRoot, 'ds-data/docs'),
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
        x2tPath: path.join(dsRoot, 'server/FileConverter/bin/x2t'),
        docbuilderPath: path.join(dsRoot, 'server/FileConverter/bin/docbuilder'),
      },
    },
  }
  writeFileSync(path.join(configDir, 'local.json'), JSON.stringify(local, null, 2) + '\n')
}

async function spawnDocService(opts: {
  workRoot: string
  dsRoot: string
  useUnix: boolean
}): Promise<DocServiceTarget> {
  const { workRoot, dsRoot, useUnix } = opts
  const bin = path.join(dsRoot, 'server/DocService/docservice')
  if (!existsSync(bin)) throw new Error('DocService binary missing: ' + bin)

  const sock = path.join(workRoot, 'ds-data', 'docservice.sock')
  const pidFile = path.join(workRoot, 'ds-data', 'docservice.pid')
  const hook = path.join(here, 'ds-hook.cjs')
  const configDir = path.join(workRoot, 'ds-data', 'runtime-config')
  const logFile = path.join(workRoot, 'ds-logs', 'docservice.out')
  mkdirSync(path.join(workRoot, 'ds-logs'), { recursive: true })
  mkdirSync(path.join(workRoot, 'ds-data', 'callback-inbox'), { recursive: true })
  writeLocalConfig(workRoot, dsRoot, configDir)

  if (useUnix && existsSync(sock)) {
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
    PKG_NATIVE_CACHE_PATH: path.join(workRoot, 'ds-data/pkg-cache'),
    LD_LIBRARY_PATH: `${path.join(dsRoot, 'server/FileConverter/bin')}${process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : ''}`,
    SUPPRESS_NO_CONFIG_WARNING: '1',
    ONLYOFFICE_WORK_ROOT: workRoot,
    ONLYOFFICE_DOCS_ROOT: path.join(workRoot, 'ds-data/docs'),
    ONLYOFFICE_CACHE_ROOT: path.join(workRoot, 'ds-data/cache/files'),
    ONLYOFFICE_CALLBACK_INBOX: path.join(workRoot, 'ds-data/callback-inbox'),
    ONLYOFFICE_LISTEN_PORT: '18000',
    ONLYOFFICE_CALLBACK_SOCK: callbackSockPath(workRoot),
    ONLYOFFICE_CALLBACK_PORT: '18081',
    NODE_OPTIONS: `--require ${hook}`,
  }
  if (useUnix) {
    env.ONLYOFFICE_LISTEN_SOCK = sock
    const so = ensurePreloadSo(workRoot)
    if (so) {
      env.LD_PRELOAD = so + (env.LD_PRELOAD ? ':' + env.LD_PRELOAD : '')
    }
  }

  const logFd = await fsOpen(logFile, 'a')
  child = spawn(bin, [], {
    cwd: path.join(dsRoot, 'server/DocService'),
    env,
    stdio: ['ignore', logFd.fd, logFd.fd],
  })
  await logFd.close()
  const pid = child.pid
  if (pid) writeFileSync(pidFile, String(pid))
  child.on('exit', (code, signal) => {
    started = false
    child = null
    const line = `${new Date().toISOString()} docservice exit code=${code} signal=${signal}\n`
    try {
      writeFileSync(logFile, line, { flag: 'a' })
    } catch {
      // ignore
    }
  })

  if (useUnix) {
    const ok = await waitForUnix(sock, 20000)
    if (ok) {
      target = { mode: 'unix', origin: 'http://127.0.0.1:18000', socket: sock, pid }
      return target
    }
    try {
      if (pid && pidAlive(pid)) process.kill(pid, 'SIGTERM')
    } catch {
      // ignore
    }
    child = null
    throw new Error('DocService did not listen on unix socket in time')
  }

  const ok = await waitForTcp('http://127.0.0.1:18000', 20000)
  if (!ok) throw new Error('DocService did not listen on 127.0.0.1:18000 in time')
  target = { mode: 'tcp', origin: 'http://127.0.0.1:18000', pid }
  return target
}

export function ensureDocService(opts: { workRoot: string; dsRoot: string }): Promise<DocServiceTarget> {
  if (startPromise) return startPromise
  startPromise = (async () => {
    const { workRoot, dsRoot } = opts
    const pidFile = path.join(workRoot, 'ds-data', 'docservice.pid')
    const sock = path.join(workRoot, 'ds-data', 'docservice.sock')

    startFileGateway(workRoot, false)
    stopLegacyFileServer()

    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (pid && pidAlive(pid) && isOurDocservice(pid, dsRoot)) {
        if (existsSync(sock) && (await waitForUnix(sock, 1500))) {
          target = { mode: 'unix', origin: 'http://127.0.0.1:18000', socket: sock, pid }
          started = true
          return target
        }
        // A leftover TCP listener is the old manual/unhooked sidecar; replace it.
      }
    }

    // Drop leftover DocService processes so the preloaded one can bind.
    try {
      const raw = existsSync('/proc')
        ? readdirSync('/proc').filter((n) => /^\d+$/.test(n))
        : []
      for (const n of raw) {
        const pid = Number(n)
        if (!isOurDocservice(pid, dsRoot)) continue
        if (pid === process.pid) continue
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore scan errors
    }
    await new Promise((r) => setTimeout(r, 500))

    try {
      const t = await spawnDocService({ workRoot, dsRoot, useUnix: true })
      started = true
      return t
    } catch (err) {
      try {
        writeFileSync(
          path.join(workRoot, 'ds-logs', 'docservice.out'),
          `${new Date().toISOString()} unix listen failed: ${err}; falling back to 127.0.0.1:18000\n`,
          { flag: 'a' },
        )
      } catch {
        // ignore
      }
      startFileGateway(workRoot, true)
      const t = await spawnDocService({ workRoot, dsRoot, useUnix: false })
      started = true
      return t
    }
  })()
  return startPromise
}

void started

// preload-setsockopt: fake TCP opts on unix fds
