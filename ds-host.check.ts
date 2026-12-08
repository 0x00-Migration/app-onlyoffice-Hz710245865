/**
 * Focused checks for DocService listen-timeout parsing.
 * Run: bun app/ds-host.check.ts
 */
import {
  DEFAULT_DOCSERVICE_LISTEN_TIMEOUT_MS,
  docServiceListenTimeoutMs,
} from './ds-host'

let failed = 0

function eq(name: string, got: number, want: number) {
  if (got === want) {
    console.log('ok  ' + name)
    return
  }
  failed++
  console.error('FAIL ' + name + '\n  got  ' + got + '\n  want ' + want)
}

eq('default is 180s', DEFAULT_DOCSERVICE_LISTEN_TIMEOUT_MS, 180_000)
eq('empty env uses default', docServiceListenTimeoutMs({}), 180_000)
eq(
  'ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS overrides',
  docServiceListenTimeoutMs({ ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS: '120000' }),
  120_000,
)
eq(
  'trims whitespace',
  docServiceListenTimeoutMs({ ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS: ' 90000 ' }),
  90_000,
)
eq(
  'invalid value falls back',
  docServiceListenTimeoutMs({ ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS: 'nope' }),
  180_000,
)
eq(
  'zero falls back',
  docServiceListenTimeoutMs({ ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS: '0' }),
  180_000,
)
eq(
  'negative falls back',
  docServiceListenTimeoutMs({ ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS: '-1' }),
  180_000,
)

if (failed) {
  console.error(failed + ' failed')
  process.exit(1)
}
console.log('all ok')
