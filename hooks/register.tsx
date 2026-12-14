import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelTextBlock, Register, SessionMessage } from 'claude-code'

import type { Claim, RetroSent, Summary } from '../types'
import type { RetroItem } from './lib'
import {
  chunkParts,
  evidence,
  failures,
  isSectionOpen,
  initialClaims,
  markedWords,
  parseRetro,
  parseVerdict,
  pickModel,
  prNumbers,
  prRepo,
  recent,
  redact,
  renderParts,
  renderWindow,
  retroKey,
  retroPrompt,
  secretValues,
  sectionCount,
  sections,
  splitClaims,
  stripIds,
  untagged,
  SUMMARY_BUDGET,
  SYSTEM,
  VERIFY_SYSTEM,
  withSections,
  withClaims,
} from './lib'

const PANE = 'session-summary'
const TITLE = 'Session summary'
// Tool loops and quick replies end turns seconds apart: wait for 10 s without a new turn.
const DEBOUNCE_MS = 10_000
// A busy session, or one long turn, may never pause for 10 s: run anyway a minute after the first unsummarised activity.
const MAX_WAIT_MS = 60_000
// Fact checks call gh per claim: only once the session has been idle this long.
const CHECK_IDLE_MS = 30_000
const TURNS = 6
const MAX_CHARS = 48_000 // about 12k tokens per call
const MAX_CHUNKS = 8 // a first run over a long session costs at most 8 calls
const BLACK = '#000000'
const OFF = 'Session summary is off (session-summary.enabled in /config).'

const summary = atom(
  { plugin: 'session-summary', key: 'summary' } as const,
  { markdown: '', claims: [], status: 'idle', note: '', updatedAt: 0, gen: 0 } as Summary,
  { shape: 'summary-3' },
)
// Which sections the person opened or closed; a new summary leaves it alone.
const opened = atom({ plugin: 'session-summary', key: 'sections' } as const, {} as Record<string, boolean>, {
  shape: 'sections-1',
})

// Module variables reset on reload (the engine drops the timers too); the summary lives in $.state.
let isEnabled = true
let model = pickModel(undefined)
let isInteractive = true
let generation = 0
let firstPendingAt: number | undefined
let timer: { cancel: () => void } | undefined
let isRunning = false
let isAgain = false
let checks: AbortController | undefined
let lastActivityAt = 0
let checkWait: { cancel: () => void } | undefined

async function set($: EngineInterface, patch: Partial<Summary>) {
  await update($, summary, s => ({ ...s, ...patch }))
}

async function secrets($: EngineInterface): Promise<string[]> {
  const home = await $.env.get('HOME')
  const dir = `${home}/.session-summary-secrets`
  if (!home || !(await $.fs.exists(dir))) return []
  const files = (await $.fs.list(dir)).filter(f => f.kind === 'file')
  const texts = await Promise.all(files.map(f => $.fs.read(`${dir}/${f.name}`).catch(() => '')))
  return secretValues(texts)
}

async function ask(
  $: EngineInterface,
  model: string,
  system: string,
  blocks: readonly ModelTextBlock[],
  hidden: readonly string[],
  maxTokens: number,
  signal?: AbortSignal,
) {
  const prompt = blocks.map(b => ({ ...b, text: redact(b.text, hidden) }))
  return $.model.complete({ model, system, prompt, effort: 'low', maxTokens, timeoutMs: 120_000 }, { signal })
}

// `repo` (host/owner/repo) when the session links the PR, else this checkout's repository.
async function prState($: EngineInterface, n: string, repo: string | undefined): Promise<string> {
  try {
    const where = repo ? ['-R', repo] : []
    const r = await $.process.run(['gh', 'pr', 'view', n, ...where, '--json', 'number,title,state,mergedAt,isDraft,reviewDecision'], {
      timeoutMs: 20_000,
    })
    if (r.exitCode === 0) return `- PR #${n}: ${r.stdout.trim().slice(0, 400)}`
    return `- PR #${n}: unreachable (gh: ${(r.stderr.trim().split('\n')[0] ?? '').slice(0, 160)})`
  } catch (error) {
    return `- PR #${n}: unreachable (${String(error).slice(0, 160)})`
  }
}

async function verifyOne(
  $: EngineInterface,
  mine: number,
  i: number,
  claim: string,
  marked: readonly string[],
  excerpt: string,
  all: readonly SessionMessage[],
  hidden: readonly string[],
  signal: AbortSignal,
) {
  if (mine !== generation) return
  let verdict: Pick<Claim, 'status' | 'note' | 'replace'>
  try {
    const live = await Promise.all(prNumbers(claim).map(n => prState($, n, prRepo(all, n))))
    const found = evidence(all, claim)
    const r = await ask(
      $,
      model,
      VERIFY_SYSTEM,
      [
        { text: `# Transcript excerpt\n${excerpt}`, cache: true },
        {
          text: `\n\n# Live lookups\n${live.join('\n') || '(none: the claim names no PR)'}\n\n# Matching tool results from the whole session\n${found.join('\n') || '(none matched)'}\n\n# Claim\n${claim}${marked.length ? `\n\n# Marked words in the summary\n${marked.map(w => `- ${w}`).join('\n')}` : ''}`,
        },
      ],
      hidden,
      300,
      signal,
    )
    verdict = r.isAnswered
      ? parseVerdict(redact(r.text, hidden), redact([excerpt, ...live, ...found].join('\n'), hidden), claim, failures(live))
      : { status: 'could not check', note: `checker unreachable (${r.reason})`, replace: '' }
  } catch (error) {
    verdict = { status: 'could not check', note: `checker unreachable (${String(error).slice(0, 160)})`, replace: '' }
  }
  // Stale guard: a newer summary or check owns the claims now.
  await update($, summary, s =>
    s.gen !== mine ? s : { ...s, claims: s.claims.map((c, j) => (j === i ? { ...c, ...verdict } : c)) },
  )
}

async function verifyAll(
  $: EngineInterface,
  mine: number,
  excerpt: string,
  all: readonly SessionMessage[],
  hidden: readonly string[],
) {
  checks?.abort()
  const abort = new AbortController()
  checks = abort
  const { markdown, claims } = await read($, summary)
  const one = (c: Claim, i: number) =>
    verifyOne($, mine, i, c.text, markedWords(markdown, c.id), excerpt, all, hidden, abort.signal)
  const due = claims.flatMap((c, i) => (c.status === 'checking' ? [i] : []))
  if (due.length === 0) return
  // The first call writes the excerpt to the prompt cache; the rest read it, in parallel.
  await one(claims[due[0]!]!, due[0]!)
  await Promise.all(due.slice(1).map(i => one(claims[i]!, i)))
}

const MAX_SENT = 30

async function setSent($: EngineInterface, change: (sent: RetroSent[]) => RetroSent[]) {
  await update($, summary, s => ({ ...s, sent: change(s.sent ?? []).slice(-MAX_SENT) }))
}

/**
 * Hands a proposal to the session as a prompt, which the session applies under
 * its own permissions; the mod writes no file. Framed as this plugin's message
 * (no `asUser`): the text is model-drafted, not the person's own words.
 */
async function applyRetro($: EngineInterface, item: RetroItem) {
  const key = retroKey(item)
  if (((await read($, summary)).sent ?? []).some(x => x.key === key)) return
  // Marked first: the submit resolves only when its turn starts, and a second press must not queue it twice.
  await setSent($, sent => [...sent, { key, what: item.what, where: item.where }])
  const text = retroPrompt(item)
  let how = ''
  try {
    const r = await $.prompt.submit({ text })
    if (r.drop === undefined) how = 'sent to the session'
  } catch {
    // Fall through to the prompt box.
  }
  if (!how) {
    const filled = await $.prompt.fill({ text, mode: 'append' }).catch(() => undefined)
    if (filled?.isFilled) how = 'put in the prompt box: press Enter to send'
  }
  if (how) return void $.ui.toast(`Retro suggestion ${how}`)
  await setSent($, sent => sent.filter(x => x.key !== key))
  $.ui.toast('Retro suggestion could not be sent')
}

/** Names (never contents) of the places a retro proposal can go, so it can prefer an existing one. */
async function places($: EngineInterface): Promise<string> {
  try {
    const home = await $.env.get('HOME')
    const cwd = await $.session.cwd()
    const names = async (dir: string) =>
      (await $.fs.exists(dir)) ? (await $.fs.list(dir)).map(f => f.name).join(', ') || '(empty)' : '(none)'
    const has = async (file: string) => ((await $.fs.exists(file)) ? file : `${file} (absent)`)
    return [
      `- user skills ~/.claude/skills: ${await names(`${home}/.claude/skills`)}`,
      `- ${await has(`${home}/.claude/CLAUDE.md`)}, ${await has(`${home}/.claude/settings.json`)}`,
      `- repo: ${await has(`${cwd}/AGENTS.md`)}, ${await has(`${cwd}/CLAUDE.md`)}, skills ${cwd}/.claude/skills: ${await names(`${cwd}/.claude/skills`)}`,
      `- memory ${home}/.claude/projects/${cwd.replace(/[/.]/g, '-')}/memory: ${await names(`${home}/.claude/projects/${cwd.replace(/[/.]/g, '-')}/memory`)}`,
    ].join('\n')
  } catch {
    return '(could not list)'
  }
}

/** Runs `check` once the session has been idle CHECK_IDLE_MS; new activity cancels it (the next summary schedules its own). Headless runs check at once. */
async function whenIdle($: EngineInterface, check: () => Promise<void>): Promise<void> {
  checkWait?.cancel()
  if (!isInteractive) return check()
  const wait = Math.max(0, lastActivityAt + CHECK_IDLE_MS - (await $.clock.now()))
  return new Promise(resolve => {
    const t = $.clock.after(wait, () => void check().finally(resolve))
    checkWait = { cancel: () => (t.cancel(), resolve()) }
  })
}

/** Writes the summary and returns its verification, still running. */
async function run($: EngineInterface): Promise<{ checking: Promise<void> } | undefined> {
  const mine = ++generation
  checks?.abort()
  await set($, { status: 'running' })
  try {
    const hidden = await secrets($)
    const all = await $.session.messages()
    const window = recent(all, TURNS)
    const excerpt = renderWindow(window, MAX_CHARS)
    const where = await places($)
    const prev = await read($, summary)
    const before = prev.markdown ? withClaims(prev.markdown, prev.claims) : ''
    // No summary yet (first run, fresh install): cover the whole session, oldest part first.
    const { chunks, skipped } = before
      ? { chunks: [excerpt], skipped: 0 }
      : chunkParts(renderParts(all), MAX_CHARS, MAX_CHUNKS)
    let text = before
    let used = ''
    let tokensIn = 0
    let tokensOut = 0
    for (const [i, chunk] of chunks.entries()) {
      const label =
        chunks.length === 1
          ? before
            ? 'newest part'
            : 'whole session'
          : `part ${i + 1} of ${chunks.length}, oldest first${skipped && i === 1 ? `; ${skipped} parts before this one were skipped` : ''}`
      used = model
      const r = await ask(
        $,
        used,
        SYSTEM,
        [
          {
            text: [
              `# Previous summary\n${text || '(none yet)'}`,
              `# Existing places for retro proposals\n${where}`,
              `# Retro proposals already sent\n${(prev.sent ?? []).map(x => `- ${x.what} -> ${x.where}`).join('\n') || '(none)'}`,
              `# Transcript, ${label}\n${chunk}`,
            ].join('\n\n'),
          },
        ],
        hidden,
        3000,
      )
      if (!r.isAnswered) {
        await set($, { status: 'error', note: `no summary: ${r.reason}` })
        return
      }
      text = stripIds(redact(r.text, hidden))
      tokensIn += r.usage.input_tokens
      tokensOut += r.usage.output_tokens
      if (chunks.length > 1) await set($, { note: `whole session: part ${i + 1} of ${chunks.length} done` })
    }
    if (text.length > SUMMARY_BUDGET) $.ui.log(`session-summary: summary is ${text.length} characters (budget ${SUMMARY_BUDGET})`)
    const split = splitClaims(withSections(text))
    const cap = skipped ? `; ${skipped} of ${chunks.length + skipped} parts skipped (cap ${MAX_CHUNKS})` : ''
    await set($, {
      markdown: split.markdown,
      claims: initialClaims(split.claims),
      gen: mine,
      status: 'idle',
      note: `${used}, ${tokensIn} in, ${tokensOut} out${cap}`,
      updatedAt: await $.clock.now(),
    })
    // Wrapped: an async function returning the promise itself would wait for it.
    return { checking: whenIdle($, () => verifyAll($, mine, excerpt, all, hidden)) }
  } catch (error) {
    await set($, { status: 'error', note: `no summary: ${String(error).slice(0, 200)}` })
  }
}

/** Runs now unless a run is under way, in which case one more follows it. Resolves after its checks. */
async function start($: EngineInterface): Promise<void> {
  timer?.cancel()
  timer = undefined
  firstPendingAt = undefined
  if (isRunning) return void (isAgain = true)
  isRunning = true
  let checking: Promise<void> | undefined
  try {
    checking = (await run($))?.checking
  } finally {
    isRunning = false
  }
  if (isAgain) {
    isAgain = false
    void start($)
  }
  await checking
}

/**
 * The one scheduler: every sign that the transcript grew (a turn ended, one of
 * the model's tool calls finished, a prompt arrived mid-turn) restarts the
 * debounce, capped at MAX_WAIT_MS after the first unsummarised one. Never throws:
 * it runs inside hooks the session's tool calls and prompts pass through.
 */
async function onActivity($: EngineInterface) {
  try {
    const now = await $.clock.now()
    lastActivityAt = now
    checkWait?.cancel()
    firstPendingAt ??= now
    timer?.cancel()
    const wait = Math.max(0, Math.min(DEBOUNCE_MS, firstPendingAt + MAX_WAIT_MS - now))
    timer = $.clock.after(wait, () => void start($))
  } catch {
    // No clock: the next activity tries again.
  }
}

async function recheck($: EngineInterface): Promise<void> {
  const mine = ++generation
  await update($, summary, s => ({ ...s, gen: mine, claims: initialClaims(s.claims) }))
  const all = await $.session.messages()
  await verifyAll($, mine, renderWindow(recent(all, TURNS), MAX_CHARS), all, await secrets($))
}

export const register: Register = (on, options) => {
  isEnabled = options.enabled !== false
  model = pickModel(options.model)

  on('session.start', async ($, e, next) => {
    isInteractive = e.isInteractive
    await $.command.register({ name: 'session-summary', description: 'Open the session summary pane and refresh it now' })
    await $.command.register({ name: 'summary-check', description: "Check the session summary's status claims again" })
    if (isEnabled && isInteractive) void $.ui.open({ id: PANE, title: TITLE, backgroundColor: BLACK })
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    timer?.cancel()
    checkWait?.cancel()
    checks?.abort()
    return next(e)
  })

  on('command.run', { command: 'session-summary' }, async $ => {
    if (isInteractive) await $.ui.open({ id: PANE, title: TITLE, backgroundColor: BLACK })
    if (!isEnabled) return { text: OFF }
    if (isInteractive) {
      void start($)
      return { text: 'Summarising the session.' }
    }
    // Headless (claude -p): no pane to update later, so wait for the summary and its checks.
    await start($)
    const s = await read($, summary)
    return { text: s.markdown ? `${withClaims(s.markdown, s.claims)}\n\n(${s.note}; ${untagged(s.markdown)} claims not tagged)` : s.note }
  })

  on('command.run', { command: 'summary-check' }, async $ => {
    if (!isEnabled) return { text: OFF }
    if (isRunning) return { text: 'A summary is being written; its claims are checked when it is done.' }
    if (isInteractive) {
      void recheck($)
      return { text: 'Checking the summary claims again.' }
    }
    await recheck($)
    const s = await read($, summary)
    return { text: withClaims(s.markdown, s.claims) }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (isEnabled && e.agentId === undefined) await onActivity($)
    return done
  })

  // A long turn never completes for minutes: its own tool calls keep the pane fresh.
  // Only the model's calls on the main loop count (`engine`), never a plugin's own
  // `$.tool.call` or `$.mcp.call`.
  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (isEnabled && e.agentId === undefined && next.origin.plugin === 'engine') await onActivity($)
    return ran
  })

  // A prompt typed while a turn runs is folded into that turn (`turnId` names it).
  on('prompt.submit', async ($, e, next) => {
    const entered = await next(e)
    if (isEnabled && e.turnId !== undefined && entered.drop === undefined) await onActivity($)
    return entered
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text, Markdown } = $.ui.resolve(e)
    const s = await read($, summary)
    const open = await read($, opened)
    const when = s.updatedAt ? new Date(s.updatedAt).toLocaleTimeString() : ''
    const status = s.status === 'running' ? `updating... ${s.note}` : s.status === 'error' ? s.note : `${when} - ${s.note}`
    // withSections here too: a summary stored before a section existed still shows it.
    // Fact check stays out of the pane: its corrections already replace the words in Recently and Open.
    const parts = sections(withSections(withClaims(s.markdown, s.claims))).filter(part => part.title !== 'Fact check')
    const sentKeys = new Set((s.sent ?? []).map(x => x.key))
    // Headings are Buttons: a click, or Enter on the focused one, toggles its section.
    return (
      <Box flexDirection="column" backgroundColor={BLACK}>
        <Text color="gray">{isEnabled ? status : OFF}</Text>
        {parts.length === 0 && <Text color="gray">No summary yet: it appears once turns pause.</Text>}
        {parts.map(part => {
          const isOpen = isSectionOpen(open, part.title)
          const retro = part.title === 'Retro' ? parseRetro(part.body) : []
          const sentCount = retro.filter(item => sentKeys.has(retroKey(item))).length
          const count =
            part.title === 'Recently'
              ? ''
              : part.title === 'Retro'
                ? ` (${retro.length}${sentCount ? `, ${sentCount} sent` : ''})` // only lines that are proposals count
                : ` (${sectionCount(part, s.claims, untagged(s.markdown))})`
          const toggle = () => void update($, opened, m => ({ ...m, [part.title]: !isSectionOpen(m, part.title) }))
          return (
            <Box flexDirection="column">
              {/* Yellow headings on black; the focus inverts a plain Button, the pointer inverts it too. */}
              <Button key={`toggle-${part.title}`} plain hover={{ inverse: true, scope: `heading-${part.title}` }} onPress={toggle}>
                <Text color="yellow" bold>{`${isOpen ? 'v' : '>'} ${part.title}${count}`}</Text>
              </Button>
              {isOpen && retro.length === 0 && <Markdown text={part.body} />}
              {/* Each proposal is a row to press: it hands the proposal to the session, once. */}
              {isOpen &&
                retro.map((item, i) => {
                  const detail = [item.evidence, `where: ${item.where}`, item.draft && `draft: ${item.draft}`]
                  return (
                    <Box flexDirection="column">
                      {sentKeys.has(retroKey(item)) ? (
                        <Text color="gray">{`[sent] ${item.what}`}</Text>
                      ) : (
                        <Button
                          key={`apply-retro-${i}`}
                          plain
                          hover={{ inverse: true, scope: `retro-${i}` }}
                          onPress={() => void applyRetro($, item)}
                        >
                          <Text color="cyan" bold>
                            [apply]
                          </Text>
                          {` ${item.what}`}
                        </Button>
                      )}
                      <Markdown text={detail.filter(Boolean).map(line => `- ${line}`).join('\n')} />
                    </Box>
                  )
                })}
            </Box>
          )
        })}
      </Box>
    )
  })
}
