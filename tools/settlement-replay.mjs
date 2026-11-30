#!/usr/bin/env node
/**
 * settlement-replay — a dsh-settlement-guard VISELKEDÉSÉNEK újrajátszása egy
 * valódi DSH session-naplón (nem elmélet: a tényleges eseményekkel).
 *
 * MIÉRT: a javítás helyessége nem abból látszik, hogy „van egy plugin”, hanem
 * abból, hogy a MÉRT hibás körben (2026-11-30 05:30Z, session-527f92d1) a plugin
 * pont azt a lépést nyeli el, amelyik a meta-választ adta, és pont azt NEM,
 * amelyikben a valódi válasz született.
 *
 * Hogyan működik: a naplót időrendben végigolvassa, és a DSH-val azonos
 * sorrendben adja át a pluginnek a `session/event` eseményeket (tool/call,
 * assistant/message), majd minden lépés belépő üzenet-kötegére lefuttatja az
 * `agent/pre-step` döntést.
 *
 * Használat:
 *   node tools\settlement-replay.mjs <session.v3.jsonl.zstd | session.jsonl>
 *   node tools\settlement-replay.mjs <session> --plugin C:\Users\info\.dsh\profiles\node_modules\dsh-settlement-guard
 *
 * Kilépés: 0 = a viselkedés a várt (a lezárt kör közlése elnyelve, a dolgozó
 * köré megtartva), 1 = eltérés, 2 = használati hiba.
 */
import { readFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const args = process.argv.slice(2)
const file = args.find((arg) => !arg.startsWith('--'))
const pluginIdx = args.indexOf('--plugin')
const pluginDir =
  pluginIdx >= 0 && args[pluginIdx + 1] !== undefined
    ? resolve(args[pluginIdx + 1])
    : resolve(process.cwd(), 'plugins', 'dsh-settlement-guard')

if (file === undefined) {
  console.log('Használat: node tools\\settlement-replay.mjs <session.v3.jsonl.zstd|session.jsonl> [--plugin <mappa>]')
  process.exit(2)
}

/** Több zstd-frame-ből álló napló kicsomagolása (a DSH framenként fűz hozzá). */
function readSession(path) {
  const buffer = readFileSync(path)
  if (!path.endsWith('.zstd')) return buffer.toString('utf8')
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const starts = []
  let from = 0
  for (;;) {
    const index = buffer.indexOf(MAGIC, from)
    if (index < 0) break
    starts.push(index)
    from = index + 4
  }
  if (starts.length === 0) starts.push(0)
  const parts = []
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : buffer.length
    try {
      parts.push(zstdDecompressSync(buffer.subarray(starts[k], end)).toString('utf8'))
    } catch {
      /* sérült frame: kihagyjuk */
    }
  }
  return parts.join('')
}

const records = readSession(file)
  .split(/\r?\n/)
  .filter((line) => line.trim() !== '')
  .map((line) => JSON.parse(line))

const sessionId = records.find((record) => record.type === 'session')?.id ?? 'unknown'
const SESSION = { id: sessionId }

const plugin = await import(pathToFileURL(join(pluginDir, 'lib', 'index.js')).href)
const logPath = join(mkdtempSync(join(tmpdir(), 'settlement-replay-')), 'settlement-guard.log')
const handlers = new Map()
plugin.apply(
  {
    on(event, fn) {
      handlers.set(event, fn)
      return () => handlers.delete(event)
    },
    logger: { info() {}, warn() {} }
  },
  { logPath }
)

// --- a lépések belépő üzenet-kötegei --------------------------------------
const steps = []
for (let index = 0; index < records.length; index++) {
  const record = records[index]
  if (record.type === 'step/start') {
    steps.push({ startIndex: index, turn: record.data?.turn, step: record.data?.step, messages: [], answer: undefined })
    continue
  }
  const current = steps.at(-1)
  if (current === undefined) continue
  if (record.type === 'user/message') current.messages.push(record.data)
  if (record.type === 'assistant/message' && current.answer === undefined) {
    current.answer = (record.data?.message?.content ?? [])
      .filter((part) => part?.type === 'text')
      .map((part) => String(part.text ?? ''))
      .join(' ')
      .replace(/\s+/gu, ' ')
      .slice(0, 90)
  }
}

// --- a DSH-val azonos sorrendben adjuk át az eseményeket ------------------
const feedable = records
  .map((record, index) => ({ record, index }))
  .filter(({ record }) => record.type === 'tool/call' || record.type === 'assistant/message')
let fed = 0
function feedUntil(index) {
  while (fed < feedable.length && feedable[fed].index < index) {
    handlers.get('session/event')(SESSION, feedable[fed].record)
    fed += 1
  }
}

const results = []
for (const group of steps) {
  feedUntil(group.startIndex)
  if (group.messages.length === 0) continue
  const noticeOnly = group.messages.every((message) => message?.source?.kind === 'subagent-settled')
  if (!noticeOnly) {
    results.push({ ...group, verdict: 'untouched' })
    continue
  }
  const claimed = { kind: 'enter', messages: group.messages }
  const decision = await handlers.get('agent/pre-step')(
    {
      agent: { session: SESSION },
      messages: claimed.messages,
      turn: group.turn,
      step: group.step,
      signal: new AbortController().signal
    },
    () => claimed
  )
  const suppressed = Array.isArray(decision.messages) && decision.messages.length === 0
  results.push({ ...group, verdict: suppressed ? 'suppressed' : 'passed-through' })
}

console.log(`SESSION=${sessionId}`)
console.log(`PLUGIN=${plugin.name} (${pluginDir})`)
for (const result of results) {
  if (result.verdict === 'untouched') continue
  const children = result.messages.map((message) => message?.source?.senderSessionId ?? '?')
  console.log(`STEP ${result.turn}/${result.step}: notice-only (${children.join(',')}) → ${result.verdict.toUpperCase()}`)
  console.log(`   az adott lépés válasz-szövege: ${JSON.stringify(result.answer ?? '')}`)
}

// --- kontroll: a NEM leállított gyerek közlése mindig átmegy --------------
const foreign = {
  kind: 'enter',
  messages: [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Background subagent 99999999-0000-4000-8000-000000000000 finished and will do no further work unless you send it more.'
        }
      ],
      source: { kind: 'subagent-settled', form: 'notice', senderSessionId: '99999999-0000-4000-8000-000000000000' }
    }
  ]
}
const control = await handlers.get('agent/pre-step')(
  { agent: { session: SESSION }, messages: foreign.messages, turn: 1, step: 999, signal: new AbortController().signal },
  () => foreign
)
const controlOk = control === foreign
console.log(`CONTROL_PASSTHROUGH=${controlOk}`)

const suppressions = readFileSync(logPath, 'utf8')
  .trim()
  .split(/\r?\n/)
  .filter((line) => line !== '')
  .map((line) => JSON.parse(line))
  .filter((entry) => entry.kind === 'suppress')
console.log(`SUPPRESSIONS=${suppressions.length}`)
for (const entry of suppressions) console.log(`  turn ${entry.turn} step ${entry.step}: ${entry.children.join(',')}`)

const ok = controlOk && suppressions.every((entry) => entry.children.length > 0)
console.log(ok ? 'VERDICT=OK' : 'VERDICT=FAIL')
process.exit(ok ? 0 : 1)
