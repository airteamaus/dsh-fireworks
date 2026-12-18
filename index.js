/**
 * Fireworks bundle Host half.
 *
 * Registers the bundled keyless web-search MCP server with the profile's MCP
 * manager. The server needs `curl_cffi` (DuckDuckGo challenges a plain TLS
 * client), so this plugin provisions a private Python virtual environment under
 * the harness home on first use and reuses it on later starts. The environment
 * is keyed by the requirements file, so changing a pin creates a fresh one
 * instead of reusing stale packages.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_FILE = join(HERE, 'mcp', 'server.py')
const REQUIREMENTS_FILE = join(HERE, 'mcp', 'requirements.txt')
const MINIMUM_PYTHON = [3, 10]
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const CACHE_ENTRY = 'dsh-fireworks'
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000
const VENV_TIMEOUT_MS = 2 * 60 * 1000
const PROBE_TIMEOUT_MS = 20 * 1000
const STAMP_FILE = '.dsh-fireworks-ready'

/** @type {Map<string, Promise<string | null>>} */
const pendingByVenv = new Map()

/**
 * Resolve `$DSH_HOME` the same way the harness does, without importing it: the
 * environment value wins, then the conventional home directory.
 */
function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * Run one child process to completion and resolve its trimmed stdout.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number, signal?: AbortSignal, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<string>}
 */
function run(command, args, options = {}) {
  const { timeoutMs = PROBE_TIMEOUT_MS, signal, env } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('cancelled'))
      return
    }
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(new Error('cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      // Keep only the tail: pip is chatty and the message is for a log line.
      stderr = (stderr + chunk).slice(-4000)
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (code === 0) finish(undefined, stdout.trim())
      else finish(new Error(`${command} exited with ${code}${stderr ? `: ${stderr.trim()}` : ''}`))
    })
  })
}

/**
 * Candidate interpreters in preference order. The Desktop payload also ships a
 * Python, but the app's signed runtime refuses to load pip-installed native
 * extensions (macOS library validation), so this plugin deliberately looks for
 * a user-installed interpreter instead.
 *
 * @param {string} configured Python path from the plugin configuration.
 * @returns {Array<{ command: string, args: string[] }>}
 */
function pythonCandidates(configured) {
  const candidates = []
  const add = (command, args = []) => {
    if (command && !candidates.some((item) => item.command === command && item.args.join(' ') === args.join(' '))) {
      candidates.push({ command, args })
    }
  }
  add(configured)
  add(process.env.FIREWORKS_PYTHON)
  add(process.env.DSH_PYTHON)
  for (const prefix of ['/opt/homebrew/bin', '/usr/local/bin']) {
    add(`${prefix}/python3`)
  }
  const home = homedir()
  add(join(home, '.local/bin/python3'))
  add(join(home, '.pyenv/shims/python3'))
  add(join(home, '.asdf/shims/python3'))
  for (const prefix of ['/opt/homebrew/opt', '/usr/local/opt']) {
    for (const version of ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10']) {
      add(`${prefix}/python@${version}/bin/python${version}`)
    }
  }
  for (const version of ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10']) {
    add(`/Library/Frameworks/Python.framework/Versions/${version}/bin/python${version}`)
  }
  if (process.platform === 'win32') {
    add('py', ['-3'])
    add('python')
    add('python3')
  } else {
    add('python3')
    add('python')
  }
  return candidates
}

/**
 * Pick the first candidate that starts and reports Python 3.10 or newer.
 *
 * @param {string} configured
 * @returns {Promise<{ command: string, args: string[] } | null>}
 */
async function findPython(configured) {
  for (const candidate of pythonCandidates(configured)) {
    if (candidate.command.includes('/') && !existsSync(candidate.command)) continue
    try {
      const printed = await run(
        candidate.command,
        [...candidate.args, '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'],
      )
      const [major, minor] = printed.split('.').map(Number)
      if (major > MINIMUM_PYTHON[0] || (major === MINIMUM_PYTHON[0] && minor >= MINIMUM_PYTHON[1])) {
        return candidate
      }
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

function venvPython(venvDirectory) {
  return join(venvDirectory, process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python')
}

/**
 * Create the private environment when it is missing or invalid. The venv path
 * is content-addressed by the requirements pins so a changed pin cannot reuse
 * stale packages.
 *
 * @param {string} venvDirectory
 * @param {string} configuredPython
 * @param {AbortSignal} signal
 * @param {{ info: (message: string) => void, warn: (message: string) => void }} log
 * @returns {Promise<string>}
 */
async function provision(venvDirectory, configuredPython, signal, log) {
  const stamp = join(venvDirectory, STAMP_FILE)
  const executable = venvPython(venvDirectory)
  if (existsSync(stamp) && existsSync(executable)) {
    try {
      await run(executable, ['-c', 'import curl_cffi, bs4, mcp.server.mcpserver'], { timeoutMs: PROBE_TIMEOUT_MS, signal })
      return executable
    } catch {
      log.info('the existing Python environment is unusable; rebuilding it')
    }
  }

  const base = await findPython(configuredPython)
  if (!base) {
    throw new Error(
      `no Python ${MINIMUM_PYTHON.join('.')}+ interpreter was found; install Python or set the bundle's pythonPath configuration`,
    )
  }
  log.info(`preparing the Python environment with ${base.command} (first run only; this can take a minute)`)

  await rm(venvDirectory, { recursive: true, force: true })
  await mkdir(dirname(venvDirectory), { recursive: true })
  await run(base.command, [...base.args, '-m', 'venv', venvDirectory], {
    timeoutMs: VENV_TIMEOUT_MS,
    signal,
  })
  await run(executable, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-q', '-r', REQUIREMENTS_FILE], {
    timeoutMs: INSTALL_TIMEOUT_MS,
    signal,
    env: { PIP_DISABLE_PIP_VERSION_CHECK: '1' },
  })
  await run(executable, ['-c', 'import curl_cffi, bs4, mcp.server.mcpserver'], { timeoutMs: PROBE_TIMEOUT_MS, signal })
  await writeFile(stamp, `${new Date().toISOString()}\n`)
  return executable
}

/**
 * Resolve the interpreter for the bundled server, provisioning it once per
 * requirements revision even when several plugin instances start together.
 *
 * @param {string} configuredPython
 * @param {AbortSignal} signal
 * @param {{ info: (message: string) => void, warn: (message: string) => void }} log
 * @returns {Promise<string | null>}
 */
async function ensureRuntime(configuredPython, signal, log) {
  const pins = await readFile(REQUIREMENTS_FILE, 'utf8')
  const digest = createHash('sha256')
    .update(pins)
    .update(`${process.platform}-${process.arch}`)
    .digest('hex')
    .slice(0, 12)
  const venvDirectory = join(dshHome(), 'cache', CACHE_ENTRY, `websearch-${digest}`)
  const existing = pendingByVenv.get(venvDirectory)
  if (existing) return existing

  const task = provision(venvDirectory, configuredPython, signal, log)
    .catch((error) => {
      if (String(error?.message) !== 'cancelled') {
        log.warn(
          `web tools stay unavailable: the Python environment could not be prepared (${error?.message ?? error}). ` +
            `Install Python ${MINIMUM_PYTHON.join('.')}+ or set pythonPath, then restart the harness.`,
        )
      }
      return null
    })
    .finally(() => pendingByVenv.delete(venvDirectory))
  pendingByVenv.set(venvDirectory, task)
  return task
}

function normalizeConfig(config) {
  const value = config && typeof config === 'object' ? config : {}
  const serverName =
    typeof value.serverName === 'string' && SERVER_NAME_PATTERN.test(value.serverName) ? value.serverName : 'websearch'
  const region = typeof value.region === 'string' && value.region.trim() ? value.region.trim() : 'au-en'
  const pythonPath = typeof value.pythonPath === 'string' ? value.pythonPath.trim() : ''
  return { serverName, region, pythonPath }
}

export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const logger = ctx.logger('dsh-fireworks')
  const log = {
    info: (message) => logger.info(`[fireworks] ${message}`),
    warn: (message) => logger.warn(`[fireworks] ${message}`),
  }
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort())

  ctx.inject(['mcpManager', 'systemPrompt'], (mcpCtx) => {
    mcpCtx.effect(() => {
      let stopped = false
      let disposeRegistration

      // A configured server with this name already owns the namespace. Do not
      // spend time or disk provisioning a second one: the profile's server is
      // the user's own setup, and the MCP manager refuses a duplicate name.
      if (mcpCtx.mcpManager.list().some((server) => server.name === settings.serverName && server.configured)) {
        log.warn(
          `the profile already configures an MCP server named "${settings.serverName}", so this bundle did not ` +
            'prepare or register its own server. Remove that entry from the profile configuration to let the bundle provide the tools.',
        )
        return () => {}
      }

      const runtime = ensureRuntime(settings.pythonPath, controller.signal, log).catch((error) => {
        log.warn(`web tools stay unavailable: ${error?.message ?? error}`)
        return null
      })

      runtime
        .then((python) => {
          if (stopped || controller.signal.aborted || !python) return
          try {
            disposeRegistration = mcpCtx.mcpManager.register(settings.serverName, {
              transport: 'stdio',
              command: python,
              args: [SERVER_FILE],
              env: { WEBSEARCH_REGION: settings.region, PYTHONUNBUFFERED: '1' },
              startupTimeoutMs: 60_000,
              toolCallTimeoutMs: 120_000,
            })
          } catch (error) {
            log.warn(`could not register the web search server: ${error?.message ?? error}`)
            return
          }
          log.info(`registered MCP server "${settings.serverName}" (search, fetch_page)`)
          try {
            const prefix = `mcp__${settings.serverName}__`
            mcpCtx.effect(() =>
              mcpCtx.systemPrompt.section({
                name: 'fireworks:web-tools',
                order: 3150,
                text:
                  `For current web information, prefer the ${prefix}search tool; to read a page, prefer ` +
                  `${prefix}fetch_page, which follows redirects and pages long text. The built-in web_search ` +
                  `needs a DeepSeek credential and may be unavailable; web_fetch is the basic fallback.`,
              }),
            )
          } catch (error) {
            log.warn(`prompt guidance was not registered: ${error?.message ?? error}`)
          }
        })
        .catch((error) => {
          log.warn(`web search server was not registered: ${error?.message ?? error}`)
        })

      return () => {
        stopped = true
        controller.abort()
        disposeRegistration?.()
      }
    })
  })
}
