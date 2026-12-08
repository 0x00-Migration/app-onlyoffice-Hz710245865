import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Relative Document Server tree under the repo root. */
export const DS_TREE =
  'vendor/documentserver-v10.0.0/var/www/onlyoffice/documentserver'

/** DocService binary, relative to the Document Server root. */
export const DS_BIN = path.join('server', 'DocService', 'docservice')

export type ResolveOpts = {
  /** Directory of the running backend file (app/ or app/.acde/backend). */
  fromDir?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Candidate order (DS_ROOT / WORK_ROOT):
 * 1. ONLYOFFICE_DS_ROOT / ONLYOFFICE_WORK_ROOT, if they point at an existing
 *    tree (DS_ROOT must contain server/DocService/docservice).
 * 2. Path named by ds-root.txt / work-root.txt found next to the running
 *    file, in the app dir (acde.config.jsonc), or at the repo root — ignored
 *    when the named path does not exist (or is not a DS tree for ds-root.txt).
 * 3. Walk upward from the running file until the real
 *    vendor/documentserver-v10.0.0 tree or acde.config.jsonc is found.
 *    WORK_ROOT is that repo root; DS_ROOT is <repo>/<DS_TREE>.
 *
 * Env vars and the txt files are not required. acdev 0.1.3 does not copy
 * those txt files into app/.acde/backend and may not pass ONLYOFFICE_*
 * into the backend child, so walk-up must work on its own.
 */
function defaultFromDir(): string {
  return path.dirname(fileURLToPath(import.meta.url))
}

export function ancestorDirs(start: string): string[] {
  const out: string[] = []
  let dir = path.resolve(start)
  for (;;) {
    out.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

export function isExistingDir(p: string): boolean {
  if (!p) return false
  try {
    return existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function isDocServiceRoot(p: string): boolean {
  if (!p) return false
  try {
    return existsSync(path.join(p, DS_BIN))
  } catch {
    return false
  }
}

function firstTxtPath(
  fromDir: string,
  name: string,
  ok: (resolved: string) => boolean,
): string | null {
  for (const dir of ancestorDirs(fromDir)) {
    const file = path.join(dir, name)
    if (!existsSync(file)) continue
    try {
      const raw = readFileSync(file, 'utf8').trim()
      if (!raw) continue
      const resolved = path.resolve(dir, raw)
      if (ok(resolved)) return resolved
    } catch {
      // unreadable or invalid; try the next ancestor
    }
  }
  return null
}

export function findAppRoot(fromDir: string): string | null {
  for (const dir of ancestorDirs(fromDir)) {
    if (existsSync(path.join(dir, 'acde.config.jsonc'))) return dir
  }
  return null
}

export function findRepoRoot(fromDir: string): string | null {
  let viaApp: string | null = null
  for (const dir of ancestorDirs(fromDir)) {
    if (isDocServiceRoot(path.join(dir, DS_TREE))) return dir
    if (!viaApp && existsSync(path.join(dir, 'app', 'acde.config.jsonc'))) {
      viaApp = dir
    }
  }
  return viaApp
}

export function resolveDsRoot(opts: ResolveOpts = {}): string {
  const fromDir = path.resolve(opts.fromDir ?? defaultFromDir())
  const env = opts.env ?? process.env

  const fromEnv = env.ONLYOFFICE_DS_ROOT?.trim()
  if (fromEnv) {
    const resolved = path.resolve(fromEnv)
    if (isDocServiceRoot(resolved)) return resolved
  }

  const fromTxt = firstTxtPath(fromDir, 'ds-root.txt', isDocServiceRoot)
  if (fromTxt) return fromTxt

  const repo = findRepoRoot(fromDir)
  if (repo) return path.resolve(repo, DS_TREE)

  const app = findAppRoot(fromDir)
  if (app) {
    // Nested layout (working project): app files in <repo>/app, vendor/ in <repo>.
    if (existsSync(path.join(app, 'app', 'acde.config.jsonc'))) return path.resolve(app, '..', DS_TREE)
    // Flat layout (submission repo): app files at the repo root, vendor/ next to them.
    return path.resolve(app, DS_TREE)
  }

  throw new Error(
    `Document Server tree not found (looked for ${DS_TREE} / ${DS_BIN} upward from ${fromDir})`,
  )
}

/**
 * Writable state (ds-data, ds-logs). The installed package directory is
 * read-only, so use the app data directory (ACDE_APP_DATA) when the platform
 * provides one; otherwise keep writing next to the work root as before.
 */
export function resolveDataRoot(workRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.ACDE_APP_DATA?.trim()
  return fromEnv ? path.resolve(fromEnv) : workRoot
}

export function resolveWorkRoot(opts: ResolveOpts = {}): string {
  const fromDir = path.resolve(opts.fromDir ?? defaultFromDir())
  const env = opts.env ?? process.env

  const fromEnv = env.ONLYOFFICE_WORK_ROOT?.trim()
  if (fromEnv) {
    const resolved = path.resolve(fromEnv)
    if (isExistingDir(resolved)) return resolved
  }

  const fromTxt = firstTxtPath(fromDir, 'work-root.txt', isExistingDir)
  if (fromTxt) return fromTxt

  const repo = findRepoRoot(fromDir)
  if (repo) return repo

  const app = findAppRoot(fromDir)
  if (app) {
    // Nested layout: repo is the parent of app/. Flat layout: the app dir is the repo root.
    if (existsSync(path.join(app, 'app', 'acde.config.jsonc'))) return path.resolve(app, '..')
    return app
  }

  throw new Error(`Work root not found upward from ${fromDir}`)
}

/** Find a sidecar file (ds-hook.cjs, ds-preload.so, …) next to the running file, in app/, or in extraDirs. */
export function resolveSidecar(
  name: string,
  opts: ResolveOpts & { extraDirs?: string[] } = {},
): string | null {
  const fromDir = path.resolve(opts.fromDir ?? defaultFromDir())
  const dirs = ancestorDirs(fromDir)
  for (const extra of opts.extraDirs ?? []) {
    if (extra) dirs.push(path.resolve(extra))
  }
  for (const dir of dirs) {
    const p = path.join(dir, name)
    if (existsSync(p)) return p
  }
  return null
}
