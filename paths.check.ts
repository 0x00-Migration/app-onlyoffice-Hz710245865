/**
 * Focused checks for paths.ts candidate order.
 * Run: bun app/paths.check.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DS_BIN,
  DS_TREE,
  isDocServiceRoot,
  resolveDataRoot,
  resolveDsRoot,
  resolveSidecar,
  resolveWorkRoot,
} from './paths'

const appDir = path.dirname(fileURLToPath(import.meta.url))
// Nested layout (working project): this file is in <repo>/app. Flat layout (submission repo):
// this file is at the repo root.
// Nested working tree: this file lives in <repo>/app (vendor may be a symlink).
// Flat claim repo: this file lives at the repo root next to vendor/.
const realRepo =
  path.basename(appDir) === 'app' && existsSync(path.join(appDir, 'acde.config.jsonc'))
    ? path.resolve(appDir, '..')
    : appDir
const realBackend = path.join(appDir, '.acde', 'backend')

let failed = 0

function eq(name: string, got: string | null, want: string | null) {
  const g = got && path.resolve(got)
  const w = want && path.resolve(want)
  if (g === w) {
    console.log('ok  ' + name)
    return
  }
  failed++
  console.error('FAIL ' + name + '\n  got  ' + got + '\n  want ' + want)
}

function throws(name: string, fn: () => void) {
  try {
    fn()
    failed++
    console.error('FAIL ' + name + ' (expected throw)')
  } catch {
    console.log('ok  ' + name)
  }
}

function makeTree(opts: {
  withVendor?: boolean
  dsTxt?: string
  workTxt?: string
  hook?: boolean
}): { repo: string; backend: string; ds: string; cleanup: () => void } {
  const repo = mkdtempSync(path.join(tmpdir(), 'oo-paths-'))
  const backend = path.join(repo, 'app', '.acde', 'backend')
  mkdirSync(backend, { recursive: true })
  writeFileSync(path.join(repo, 'app', 'acde.config.jsonc'), '{}\n')
  const ds = path.join(repo, DS_TREE)
  if (opts.withVendor) {
    mkdirSync(path.join(ds, 'server', 'DocService'), { recursive: true })
    writeFileSync(path.join(ds, DS_BIN), '')
  }
  if (opts.dsTxt !== undefined) {
    writeFileSync(path.join(repo, 'app', 'ds-root.txt'), opts.dsTxt + '\n')
  }
  if (opts.workTxt !== undefined) {
    writeFileSync(path.join(repo, 'app', 'work-root.txt'), opts.workTxt + '\n')
  }
  if (opts.hook) {
    writeFileSync(path.join(repo, 'app', 'ds-hook.cjs'), '/* hook */\n')
  }
  return {
    repo,
    backend,
    ds,
    cleanup() {
      rmSync(repo, { recursive: true, force: true })
    },
  }
}

const emptyEnv = {}

// 1. Walk-up from app/.acde/backend finds vendor; no env, no txt.
{
  const t = makeTree({ withVendor: true })
  try {
    eq(
      'walk-up ds from .acde/backend (no env, no txt)',
      resolveDsRoot({ fromDir: t.backend, env: emptyEnv }),
      t.ds,
    )
    eq(
      'walk-up work from .acde/backend (no env, no txt)',
      resolveWorkRoot({ fromDir: t.backend, env: emptyEnv }),
      t.repo,
    )
  } finally {
    t.cleanup()
  }
}

// 2. Env wins when it points at an existing DS tree.
{
  const t = makeTree({ withVendor: true })
  const other = mkdtempSync(path.join(tmpdir(), 'oo-ds-env-'))
  try {
    const envDs = path.join(other, 'documentserver')
    mkdirSync(path.join(envDs, 'server', 'DocService'), { recursive: true })
    writeFileSync(path.join(envDs, DS_BIN), '')
    eq(
      'env ONLYOFFICE_DS_ROOT wins when tree exists',
      resolveDsRoot({
        fromDir: t.backend,
        env: { ONLYOFFICE_DS_ROOT: envDs },
      }),
      envDs,
    )
    eq(
      'env ONLYOFFICE_WORK_ROOT wins when dir exists',
      resolveWorkRoot({
        fromDir: t.backend,
        env: { ONLYOFFICE_WORK_ROOT: other },
      }),
      other,
    )
  } finally {
    t.cleanup()
    rmSync(other, { recursive: true, force: true })
  }
}

// 3. Missing env path is ignored; walk-up is used.
{
  const t = makeTree({ withVendor: true })
  try {
    eq(
      'missing ONLYOFFICE_DS_ROOT is ignored',
      resolveDsRoot({
        fromDir: t.backend,
        env: { ONLYOFFICE_DS_ROOT: path.join(t.repo, 'no-such-ds') },
      }),
      t.ds,
    )
    eq(
      'missing ONLYOFFICE_WORK_ROOT is ignored',
      resolveWorkRoot({
        fromDir: t.backend,
        env: { ONLYOFFICE_WORK_ROOT: path.join(t.repo, 'no-such-work') },
      }),
      t.repo,
    )
  } finally {
    t.cleanup()
  }
}

// 4. txt in app/ is honored when the named path exists; skipped when not.
{
  const named = mkdtempSync(path.join(tmpdir(), 'oo-named-ds-'))
  const t = makeTree({
    withVendor: true,
    dsTxt: path.join(named, 'documentserver'),
    workTxt: named,
  })
  try {
    mkdirSync(path.join(named, 'documentserver', 'server', 'DocService'), {
      recursive: true,
    })
    writeFileSync(path.join(named, 'documentserver', DS_BIN), '')
    eq(
      'app/ds-root.txt honored when path exists',
      resolveDsRoot({ fromDir: t.backend, env: emptyEnv }),
      path.join(named, 'documentserver'),
    )
    eq(
      'app/work-root.txt honored when path exists',
      resolveWorkRoot({ fromDir: t.backend, env: emptyEnv }),
      named,
    )
  } finally {
    t.cleanup()
    rmSync(named, { recursive: true, force: true })
  }
}

{
  const t = makeTree({
    withVendor: true,
    dsTxt: '/no/such/documentserver',
    workTxt: '/no/such/work-root',
  })
  try {
    eq(
      'missing ds-root.txt path is ignored; walk-up used',
      resolveDsRoot({ fromDir: t.backend, env: emptyEnv }),
      t.ds,
    )
    eq(
      'missing work-root.txt path is ignored; walk-up used',
      resolveWorkRoot({ fromDir: t.backend, env: emptyEnv }),
      t.repo,
    )
  } finally {
    t.cleanup()
  }
}

// 5. Sidecar next to source in app/, not only in .acde/backend.
{
  const t = makeTree({ withVendor: true, hook: true })
  try {
    eq(
      'ds-hook.cjs found in app/ from .acde/backend',
      resolveSidecar('ds-hook.cjs', { fromDir: t.backend }),
      path.join(t.repo, 'app', 'ds-hook.cjs'),
    )
    eq(
      'missing sidecar is null',
      resolveSidecar('ds-preload.so', { fromDir: t.backend }),
      null,
    )
  } finally {
    t.cleanup()
  }
}

// 6. App dir found but vendor missing: return the expected repo tree path
// (not app/.acde/vendor). Completely unknown fromDir still throws.
{
  const t = makeTree({ withVendor: false })
  try {
    const ds = resolveDsRoot({ fromDir: t.backend, env: emptyEnv })
    eq(
      'missing vendor still names repo/DS_TREE, not .acde/vendor',
      ds,
      path.join(t.repo, DS_TREE),
    )
    if (ds.includes(path.join('.acde', 'vendor'))) {
      failed++
      console.error('FAIL missing-vendor path leaked into .acde: ' + ds)
    }
    eq(
      'missing vendor still resolves work root to repo',
      resolveWorkRoot({ fromDir: t.backend, env: emptyEnv }),
      t.repo,
    )
  } finally {
    t.cleanup()
  }
}

{
  const orphan = mkdtempSync(path.join(tmpdir(), 'oo-orphan-'))
  const fromDir = path.join(orphan, 'deep', 'backend')
  mkdirSync(fromDir, { recursive: true })
  try {
    throws('ds throw when no app/vendor/env/txt', () =>
      resolveDsRoot({ fromDir, env: emptyEnv }),
    )
    throws('work throw when no app/vendor/env/txt', () =>
      resolveWorkRoot({ fromDir, env: emptyEnv }),
    )
  } finally {
    rmSync(orphan, { recursive: true, force: true })
  }
}

// 6b. Flat layout (submission repo): app files and vendor/ at the repo root, backend in
// .acde/backend. Without vendor and without txt, roots must still be the repo root.
{
  const repo = mkdtempSync(path.join(tmpdir(), 'oo-flat-'))
  const backend = path.join(repo, '.acde', 'backend')
  mkdirSync(backend, { recursive: true })
  writeFileSync(path.join(repo, 'acde.config.jsonc'), '{}\n')
  try {
    eq('flat: work root is repo root (no vendor, no txt)', resolveWorkRoot({ fromDir: backend, env: emptyEnv }), repo)
    eq('flat: ds root is repo/DS_TREE (no vendor, no txt)', resolveDsRoot({ fromDir: backend, env: emptyEnv }), path.join(repo, DS_TREE))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

// 7. Real repo: running from the built backend must not resolve to .acde/vendor.
{
  const ds = resolveDsRoot({ fromDir: realBackend, env: emptyEnv })
  const work = resolveWorkRoot({ fromDir: realBackend, env: emptyEnv })
  eq('real repo work root', work, realRepo)
  if (ds.includes(path.join('.acde', 'vendor'))) {
    failed++
    console.error('FAIL real repo ds root leaked into .acde: ' + ds)
  } else if (!existsSync(path.join(realRepo, 'vendor'))) {
    // Official package is fetched separately (scripts/fetch-documentserver.sh), not in git.
    eq('real repo ds root (vendor not fetched yet) is repo/DS_TREE', ds, path.join(realRepo, DS_TREE))
  } else if (!isDocServiceRoot(ds)) {
    failed++
    console.error('FAIL real repo ds root has no DocService binary: ' + ds)
  } else if (ds.includes(path.join('.acde', 'vendor'))) {
    failed++
    console.error('FAIL real repo ds root leaked into .acde: ' + ds)
  } else {
    console.log('ok  real repo ds root is a DocService tree: ' + ds)
  }
}

// Writable state follows ACDE_APP_DATA (the installed package dir is read-only).
eq('data root uses ACDE_APP_DATA', resolveDataRoot('/pkg/app', { ACDE_APP_DATA: '/data/app' }), '/data/app')
eq('data root falls back to work root', resolveDataRoot('/pkg/app', {}), '/pkg/app')

if (failed) {
  console.error(failed + ' failed')
  process.exit(1)
}
console.log('all path checks passed')
