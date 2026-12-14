import { expect, mock, test } from 'claude-code/testing'

import type { On, SessionMessage } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { pickModel, chunkParts, parseRetro, retroKey, retroPrompt, evidence, recent, renderWindow, stripIds, failures, parseVerdict, prRepo, initialClaims, redact, sectionCount, secretValues, untagged, sections, withSections } from './lib'

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const SHA256 = 'a'.repeat(32) + '0123456789abcdef'.repeat(2)
const COMMIT = '2b15580c0ffee1234567890abcdef1234567890a'.slice(0, 40)

test('redaction hides secrets and keeps hashes, SHAs and ids', () => {
  const hidden = secretValues(['  s3cr3t-Origin-Value-XYZ \n'])
  const text = [
    'header value s3cr3t-Origin-Value-XYZ sent',
    'token ghp_abcdefghijklmnopqrstuvwxyz0123',
    'PASSWORD=hunter2hunter2',
    '"client_secret": "Zx9-abc_DEF"',
    'Authorization: Bearer abc.def.ghi-jkl-mno-pqr',
    'https://user:pa55word@example.com/x',
    'random Q2lQMFl6STNZek14T1MweU1EVnRaRFEz',
    `secret_sha256=${SHA256}`,
    `commit ${COMMIT}, page 123e4567-e89b-12d3-a456-426614174000`,
    'max_tokens: 2500, /Users/me/src/my-app',
  ].join('\n')
  const out = redact(text, hidden)
  for (const leak of ['s3cr3t-Origin', 'ghp_abc', 'hunter2', 'Zx9-abc', 'abc.def.ghi', 'pa55word', 'Q2lQMFl6'])
    expect(out.includes(leak)).toBe(false)
  for (const keep of [SHA256, COMMIT, '123e4567-e89b-12d3-a456-426614174000', 'max_tokens: 2500', '/Users/me/src/my-app'])
    expect(out.includes(keep)).toBe(true)
})

test('chunks keep the start and the newest parts within the cap', () => {
  const parts = Array.from({ length: 20 }, (_, i) => `p${i} ${'x'.repeat(100)}`)
  const { chunks, skipped } = chunkParts(parts, 250, 4) // two parts per chunk: 10 chunks
  expect(skipped).toBe(6)
  expect(chunks.length).toBe(4)
  expect(chunks[0]!.startsWith('p0 ')).toBe(true)
  expect(chunks[3]!.includes('p19 ')).toBe(true)
})

// The engine beneath the mod: a session whose summary call answers `summarise(n)` and whose
// checker answers `verify(prompt)`.
const SUMMARY = (n: number) => `## Recently
**PR #7**
- Run ${n}: PR #7 {{c1|was merged}}.
Earlier: setup.

## Open
- review X
- decide Y

## Fact check
- [c1] PR 7 was merged (run ${n}).
- [c2] The tests passed (run ${n}).

## Retro
- **Pass -R to gh pr view**: PR lookup failed twice in another repo; where: ~/.claude/CLAUDE.md; draft: For a PR in another repo, pass -R owner/repo to gh pr view.

## Glossary
- **PKCE**: a sign-in safeguard.`

type World = {
  summaries: string[]
  checks: number
  verify?: (prompt: string) => Promise<string> | string
  messages?: SessionMessage[]
  summary?: (n: number) => string
  models?: string[]
}

function engine(on: On, world: World) {
  const clock = mock.clock(on)
  mock.env(on, { HOME: '/home/t' })
  on('fs.exists', () => ({ value: false }))
  on('session.messages', () => ({ value: world.messages ?? [{ role: 'user', text: 'hi: the tests passed, PR 7 was merged', toolUses: [] }] }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"number":7,"state":"OPEN"}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: {} }))
  on('model.complete', async (_, e) => {
    world.models?.push(e.model)
    let text: string
    if (e.system?.startsWith('You keep')) {
      world.summaries.push(e.prompt)
      text = (world.summary ?? SUMMARY)(world.summaries.length)
    } else {
      world.checks += 1
      text = await (world.verify ?? (() => 'confirmed\nevidence: the tests passed'))(e.prompt)
    }
    return { value: { isAnswered: true, text, usage: USAGE } }
  })
  return clock
}

const PANE = {
  plugin: 'session-summary',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'session-summary',
  props: { title: 'Session summary', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

type Engine = Parameters<TestBody>[0]
const turn = ($: Engine, id: string) =>
  $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: id, reason: 'answer' })
const start = ($: Engine) => $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

test('debounce: 10 s of quiet runs once, no turns run nothing', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  await clock.advance(120_000)
  expect(world.summaries.length).toBe(0) // nothing new, no call
  await turn($, 't1')
  await clock.advance(9_999)
  expect(world.summaries.length).toBe(0)
  await clock.advance(1)
  expect(world.summaries.length).toBe(1)
})

test('max wait: a turn every 5 s runs once at 60 s, not per turn', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  for (let t = 0; t < 55_000; t += 5_000) {
    await turn($, `t${t}`)
    await clock.advance(5_000)
  }
  expect(world.summaries.length).toBe(0) // t = 55 s
  await turn($, 't55')
  await clock.advance(5_000) // t = 60 s
  expect(world.summaries.length).toBe(1)
  await turn($, 't60')
  await clock.advance(5_000)
  await turn($, 't65')
  await clock.advance(5_000) // t = 70 s
  expect(world.summaries.length).toBe(1)
})

test('first run covers the whole session in chunks, oldest first', async ($, on) => {
  const big: SessionMessage[] = Array.from({ length: 15 }, (_, i) => ({ role: 'user' as const, text: `prompt ${i} ${'word '.repeat(700)}`, toolUses: [] }))
  const world: World = { summaries: [], checks: 0, messages: big }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  expect(world.summaries.length).toBe(2)
  expect(world.summaries[0]!.includes('(none yet)') && world.summaries[0]!.includes('part 1 of 2')).toBe(true)
  expect(world.summaries[0]!.includes('prompt 0 ')).toBe(true)
  expect(world.summaries[1]!.includes('Run 1:') && world.summaries[1]!.includes('part 2 of 2')).toBe(true)
  await turn($, 't2')
  await clock.advance(10_000) // later runs fold in the newest window only
  expect(world.summaries.length).toBe(3)
  expect(world.summaries[2]!.includes('newest part')).toBe(true)
})

test('claims are checked after 30 s idle, out of sight; a correction rewrites the body', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  world.verify = async prompt =>
    prompt.includes('The tests passed')
      ? 'confirmed\nevidence: the tests passed'
      : 'corrected: PR 7 is still open.\nreplace: is still open\nevidence: PR #7: {"number":7,"state":"OPEN"'
  await start($)
  await turn($, 't1')
  await clock.advance(10_000) // summary written 10 s after the turn
  const ui = await $.ui.mount(PANE)
  const body = async () => (await ui.find({ type: 'Markdown', text: /Run 1:/ }))?.text
  expect(await body()).toContain('was merged.')
  expect(JSON.stringify(await ui.find({ type: 'Text', text: /Fact check/ }))).toBe(undefined)
  await clock.advance(19_999)
  expect(world.checks).toBe(0) // not idle 30 s yet
  await clock.advance(1)
  expect(world.checks).toBe(2)
  expect(await body()).toContain('PR #7 is still open (corrected).')
  await ui.unmount()
})

test('activity before 30 s idle postpones the checks to the next summary', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(10_000) // run 1 written
  await clock.advance(15_000)
  await turn($, 't2') // 25 s idle: run 1's checks never start
  await clock.advance(10_000) // run 2 written
  expect(world.checks).toBe(0)
  await clock.advance(20_000) // 30 s after t2
  expect(world.checks).toBe(2)
})

test('a newer summary ignores the older one\'s late check', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  world.verify = async prompt => {
    if (!prompt.includes('(run 1)')) return 'confirmed\nevidence: the tests passed'
    await clock.sleep(30_000)
    return 'corrected: OLD\nreplace: OLD\nevidence: PR 7 was merged'
  }
  await start($)
  await turn($, 't1')
  await clock.advance(30_000) // run 1 written, and after 30 s idle its first check waits
  await turn($, 't2')
  await clock.advance(10_000) // run 2 written
  await clock.advance(30_000) // run 1's answer has landed; run 2 checked
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Markdown', text: /Run 2:/ })).toBeDefined()
  expect(JSON.stringify(await ui.find({ type: 'Markdown', text: /OLD/ }))).toBe(undefined)
  await ui.unmount()
})

let stored: unknown
test('open sections survive a new summary, and are written to state', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  on('state.set', (_, e, next) => {
    if (e.key === 'sections') stored = e.value
    return next(e)
  })
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Markdown', text: /review X/ })).toBe(undefined) // Open starts closed
  expect(await ui.find({ type: 'Markdown', text: /Run 1:/ })).toBeDefined() // Recently starts open
  await ui.press({ key: 'toggle-Open' })
  await ui.press({ key: 'toggle-Recently' })
  await turn($, 't2')
  await clock.advance(10_000)
  expect(world.summaries.length).toBe(2)
  expect(await ui.find({ type: 'Markdown', text: /review X/ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: /Run 2:/ })).toBe(undefined)
  await ui.unmount()
  expect(stored).toBeDefined()
})

test('stored section state is read back on a fresh load', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  on('state.get', (_, e, next) => (e.key === 'sections' ? { value: { value: stored, version: 1 } } : next(e)))
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Markdown', text: /review X/ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: /Run 1:/ })).toBe(undefined)
  await ui.unmount()
})

test('summary and check calls use haiku by default', async ($, on) => {
  const world: World = { summaries: [], checks: 0, models: [] }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(40_000) // summary at 10 s, checks after 30 s idle
  expect(world.summaries.length > 0 && world.checks > 0).toBe(true)
  expect([...new Set(world.models)]).toEqual(['haiku'])
})

test('the model option picks the model for summary and check calls', { options: { model: 'sonnet' } }, async ($, on) => {
  const world: World = { summaries: [], checks: 0, models: [] }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(40_000)
  expect(world.checks > 0).toBe(true)
  expect([...new Set(world.models)]).toEqual(['sonnet'])
})

test('pickModel falls back to haiku for an empty or malformed option', () => {
  expect([pickModel(undefined), pickModel(''), pickModel('  '), pickModel('bad model; rm'), pickModel(3)]).toEqual(['haiku', 'haiku', 'haiku', 'haiku', 'haiku'])
  expect([pickModel(' opus '), pickModel('claude-haiku-5-5'), pickModel('us.anthropic.claude-sonnet-5-5[1m]')]).toEqual(['opus', 'claude-haiku-5-5', 'us.anthropic.claude-sonnet-5-5[1m]'])
})

test('off: no summary and no check calls', { options: { enabled: false } }, async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(120_000)
  const r = await $.command.run({
    command: 'summary-check',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(JSON.stringify(r)).toContain('off')
  expect(world.summaries.length + world.checks).toBe(0)
})

test('status words outside a marker are counted and shown on Fact check', () => {
  const md = `## Recently
PR #7 {{c1|was merged}}; the preview was redeployed and the secret set.

## Open
- PR #9 failed its checks.

## Fact check
- [c1] PR 7 was merged.

## Glossary
- **Closed**: not counted here.`
  expect(untagged(md)).toBe(3) // redeployed, set, failed; the marked 'merged' and Glossary don't count
  const fact = { title: 'Fact check', body: '' }
  expect(sectionCount(fact, [{ id: 'c1', text: 'x', status: 'confirmed', note: '' }], untagged(md))).toBe(
    '1 confirmed; 3 claims not tagged',
  )
})

test('claims past the cap are shown as not checked, never dropped', () => {
  const claims = initialClaims(Array.from({ length: 12 }, (_, i) => ({ id: `c${i + 1}`, text: `claim ${i + 1}` })))
  expect(claims.filter(c => c.status === 'checking').length).toBe(10)
  expect(claims.slice(10).map(c => [c.status, c.note])).toEqual([
    ['not checked', 'over the 10-check cap'],
    ['not checked', 'over the 10-check cap'],
  ])
})

// An old tool result, then eight newer prompts: outside the newest 6-prompt window.
const OLD: SessionMessage[] = [
  { role: 'user', text: 'run the Phase A check', toolUses: [] },
  {
    role: 'assistant',
    text: '',
    toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: { command: 'npx playwright test phase-a' }, text: 'Phase A in Chrome on the gamedev preview: guest answer ok, 3 passed' }],
  },
  ...Array.from({ length: 8 }, (_, i): SessionMessage => ({ role: 'user', text: `next ${i}`, toolUses: [] })),
]

test('evidence finds a matching tool result anywhere in the session', () => {
  expect(evidence(OLD, 'Phase A of the PoC passed in Chrome on the gamedev preview.')[0]).toContain('guest answer ok')
  expect(evidence(OLD, 'The quarterly budget was approved.')).toEqual([])
})

test('an old claim is confirmed from a snippet; one with no match could not be checked', async ($, on) => {
  const world: World = {
    summaries: [],
    checks: 0,
    messages: OLD,
    summary: () => `## Recently
Phase A {{c1|passed}}; the budget {{c2|was approved}}.

## Fact check
- [c1] Phase A of the PoC passed in Chrome on the gamedev preview.
- [c2] The quarterly budget was approved.`,
  }
  world.verify = prompt =>
    prompt.includes('guest answer ok')
      ? 'confirmed\nevidence: guest answer ok'
      : prompt.includes('(none matched)')
        ? 'could not check: no live source and no matching tool result'
        : 'corrected: wrong'
  engine(on, world)
  // Headless: checks run at once and the printed summary lists them.
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  const r = await $.command.run({
    command: 'session-summary',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  const facts = JSON.stringify(r)
  expect(facts).toContain('**confirmed**: Phase A of the PoC passed')
  expect(facts).toContain('**could not check**: The quarterly budget was approved. (no live source and no matching tool result)')
})

test('a verdict stands only on evidence found in its sources', () => {
  const sources = '- tool Bash {"command":"gh pr view 7"}\n  => {"state":"OPEN"}'
  expect(parseVerdict('corrected: PR 7 is open.\nevidence: "state":"OPEN"', sources).status).toBe('corrected')
  // A correction from absence ("nothing shows it") quotes nothing that is there: unchecked.
  expect(parseVerdict('corrected: No update appears.\nevidence: no update appears in the session', sources)).toEqual({
    status: 'could not check',
    note: 'the checker cited no evidence found in its sources',
    replace: '',
  })
  expect(parseVerdict('confirmed', sources).status).toBe('could not check')
})

test('a subagent hand-back is evidence, labelled as such', () => {
  const rows: SessionMessage[] = [
    { role: 'user', text: '<agent-message from="a1">\nBuilt the session-summary mod; claude plugin test: 3 of 3 pass.', toolUses: [] },
    ...Array.from({ length: 8 }, (_, i): SessionMessage => ({ role: 'user', text: `next ${i}`, toolUses: [] })),
  ]
  const [hit] = evidence(rows, 'The session-summary mod was built and its 3 tests passed.')
  expect(hit).toContain('subagent reported')
  expect(hit).toContain('3 of 3 pass')
})

test('a correction stands only on evidence about the same subject', () => {
  const claim = 'The session-summary mod was built and its tests passed.'
  const sources = 'task a58 stopped without a completion record\nsession-summary: claude plugin test failed'
  expect(parseVerdict('corrected: Not built.\nevidence: stopped without a completion record', sources, claim).status).toBe(
    'could not check',
  )
  expect(parseVerdict('corrected: Its tests failed.\nevidence: session-summary: claude plugin test failed', sources, claim).status).toBe(
    'corrected',
  )
})

test('a failed lookup never corrects, and the PR repo comes from a linked URL', () => {
  const live = ['- PR #6577: unreachable (gh: no pull requests found)']
  expect(failures(live)).toEqual(['gh: no pull requests found'])
  const v = parseVerdict('corrected: PR #6577 does not exist.\nevidence: PR #6577: unreachable', live[0]!, 'PR #6577 passed.', failures(live))
  expect(v).toEqual({ status: 'could not check', note: 'lookup failed: gh: no pull requests found', replace: '' })
  const rows: SessionMessage[] = [{ role: 'user', text: 'see https://git.example.com/acme/web/pull/6577 ok', toolUses: [] }]
  expect(prRepo(rows, '6577')).toBe('git.example.com/acme/web')
  expect(prRepo(rows, '657')).toBe(undefined)
})

test('a window that ends with a subagent report includes it, labelled', () => {
  const rows: SessionMessage[] = [
    ...Array.from({ length: 6 }, (_, i): SessionMessage => ({ role: 'user', text: `prompt ${i}`, toolUses: [] })),
    { role: 'assistant', text: 'delegated', toolUses: [] },
    { role: 'user', text: '<agent-message from="a1">\nDone: 20 of 20 tests pass.', toolUses: [] },
    { role: 'user', text: '<task-notification>\n<task-id>w1</task-id> workflow finished', toolUses: [] },
  ]
  const window = recent(rows, 6)
  expect(window.at(-2)?.text).toContain('20 of 20 tests pass')
  expect(window[0]?.text).toBe('prompt 2') // the two reports count as window starts
  const text = renderWindow(window, 48_000)
  expect(text).toContain('### Subagent report\n<agent-message')
  expect(text).toContain('### Subagent report\n<task-notification')
})

test('newer evidence on the same subject comes first; interim notices are marked', () => {
  const rows: SessionMessage[] = [
    { role: 'user', text: '<task-notification>\nThe session-summary agent is waiting on its own background work.', toolUses: [] },
    { role: 'user', text: 'thanks', toolUses: [] },
    { role: 'user', text: '<agent-message from="a1">\nsession-summary changes landed; 21 of 21 tests pass.', toolUses: [] },
  ]
  const found = evidence(rows, 'The session-summary agent stopped before its changes landed.')
  expect(found[0]).toContain('changes landed; 21 of 21')
  expect(found[1]).toContain('(interim, not final)')
})

test('no bare agent ids outside links; commits stay', () => {
  const md = [
    'Agent a58bc91 finished; a58bc918e130080f7 reported.',
    'Commit a1b2c3d stays.',
    '- [Agent run](https://ci.example/runs/a58bc918e130080f7)',
  ].join('\n')
  const out = stripIds(md)
  expect(out).toContain('Agent finished; the agent reported.')
  expect(out).toContain('Commit a1b2c3d stays.')
  expect(out).toContain('(https://ci.example/runs/a58bc918e130080f7)')
})

test('Retro parses, starts collapsed with a count, and its open state is remembered', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /> Retro \(1\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: /PR lookup failed twice/ })).toBe(undefined)
  await ui.press({ key: 'toggle-Retro' })
  expect(await ui.find({ type: 'Markdown', text: /PR lookup failed twice/ })).toBeDefined()
  await turn($, 't2')
  await clock.advance(10_000) // a new summary keeps it open
  expect(world.summaries.length).toBe(2)
  expect(await ui.find({ type: 'Text', text: /v Retro \(1\)/ })).toBeDefined()
  await ui.unmount()
})

test('Recently renders topic groups with their markers resolved', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  const ui = await $.ui.mount(PANE)
  const recently = (await ui.find({ type: 'Markdown', text: /Run 1:/ }))?.text ?? ''
  expect(recently).toBe('**PR #7**\n- Run 1: PR #7 was merged.\nEarlier: setup.')
  await ui.unmount()
})

test('a summary missing sections gets exactly the required ones, in order', () => {
  expect(sections(withSections('## Recently\n- x')).map(p => p.title)).toEqual(['Recently', 'Open', 'Fact check', 'Retro', 'Glossary'])
})

test('a correction keeps the third person', () => {
  const v = parseVerdict(
    'corrected: PR #217 waits on your choice.\nreplace: waits on your choice of fix\nevidence: PR #217 waits',
    'PR #217 waits on a thread',
    'PR #217 is blocked.',
  )
  expect(v).toEqual({ status: 'corrected', note: "PR #217 waits on the user's choice.", replace: "waits on the user's choice of fix" })
})

test('an update whose previous summary has no Retro still renders Retro', async ($, on) => {
  const noRetro = (n: number) => SUMMARY(n).replace(/## Retro\n[^#]*/, '')
  const world: World = { summaries: [], checks: 0, summary: noRetro }
  const clock = engine(on, world)
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  await turn($, 't2')
  await clock.advance(10_000) // an update run: previous summary and new answer both lack Retro
  expect(world.summaries.length).toBe(2)
  expect(world.summaries[1]!.includes('## Retro')).toBe(true) // the stored summary carries it forward
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /> Retro \(0\)/ })).toBeDefined()
  await ui.press({ key: 'toggle-Retro' })
  expect((await ui.find({ type: 'Markdown', text: /Nothing to capture/ }))?.text).toBe('Nothing to capture')
  await ui.unmount()
})

test('Retro items parse into what, evidence, where and draft', () => {
  const items = parseRetro(
    [
      '- **Pass -R to gh pr view**: lookup failed twice; other repo; where: `~/.claude/CLAUDE.md`; draft: Pass `-R owner/repo`; never guess.',
      '- **No draft given**: seen once; where: memory',
      '- **No place**: just a remark',
      'Nothing to capture',
    ].join('\n'),
  )
  expect(items).toEqual([
    { what: 'Pass -R to gh pr view', evidence: 'lookup failed twice; other repo', where: '~/.claude/CLAUDE.md', draft: 'Pass `-R owner/repo`; never guess.' },
    { what: 'No draft given', evidence: 'seen once', where: 'memory', draft: '' },
  ])
  expect(parseRetro('Nothing to capture')).toEqual([])
  expect(retroKey({ what: 'Pass  -R to gh PR view.', where: '~/.claude/CLAUDE.md' })).toBe(retroKey(items[0]!))
})

test('the prompt for an item names what, where, the draft, its origin and how to apply it', () => {
  const text = retroPrompt({ what: 'Pass -R to gh pr view', evidence: 'lookup failed twice', where: '~/.claude/CLAUDE.md', draft: 'Pass -R owner/repo.' })
  expect(text.split('\n').slice(0, 5)).toEqual([
    'The user pressed "apply" on this retro suggestion in the Session summary pane. Apply it:',
    '- What: Pass -R to gh pr view',
    '- Evidence: lookup failed twice',
    '- Where: ~/.claude/CLAUDE.md',
    '- Draft: Pass -R owner/repo.',
  ])
  expect(text).toContain("drafted by the pane's summary model")
  expect(text).toContain("User-level files and memory are edited in place; repo files ship as a PR.")
})

test('apply submits the prompt once, marks the item sent, and a refresh does not offer it again', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  const submitted: { text: string; origin: unknown }[] = []
  on('prompt.submit', (_, e) => {
    submitted.push({ text: e.text, origin: e.origin })
    return { text: e.text }
  })
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'toggle-Retro' })
  await ui.press({ key: 'apply-retro-0' })
  expect(submitted.length).toBe(1)
  expect(submitted[0]!.text).toContain('- Where: ~/.claude/CLAUDE.md')
  expect(submitted[0]!.origin).toEqual({ kind: 'plugin', name: 'session-summary' }) // framed as the plugin's, not as the user's words
  expect(await ui.find({ type: 'Text', text: /\[sent\] Pass -R to gh pr view/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Retro \(1, 1 sent\)/ })).toBeDefined()

  await turn($, 't2')
  await clock.advance(10_000) // the model proposes the same what and where again
  expect(world.summaries.length).toBe(2)
  expect(world.summaries[1]!).toContain('# Retro proposals already sent\n- Pass -R to gh pr view -> ~/.claude/CLAUDE.md')
  expect(await ui.find({ type: 'Text', text: /\[sent\] Pass -R to gh pr view/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\[apply\]/ })).toBe(undefined)
  expect(submitted.length).toBe(1)
  await ui.unmount()
})

test('a dropped submit falls back to the prompt box; if that fails too the item stays offered', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  let box = true
  const filled: string[] = []
  on('prompt.submit', () => ({ drop: 'no' }))
  on('prompt.fill', (_, e) => {
    if (box) filled.push(e.text)
    return { isFilled: box }
  })
  await start($)
  await turn($, 't1')
  await clock.advance(10_000)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'toggle-Retro' })
  box = false
  await ui.press({ key: 'apply-retro-0' })
  expect(await ui.find({ type: 'Text', text: /\[apply\]/ })).toBeDefined() // nothing took it: still offered
  box = true
  await ui.press({ key: 'apply-retro-0' })
  expect(filled.length).toBe(1)
  expect(await ui.find({ type: 'Text', text: /\[sent\] Pass -R/ })).toBeDefined()
  await ui.unmount()
})

test('a long turn refreshes from its tool calls: no turn end, a run at about 60 s', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  for (let t = 0; t < 55_000; t += 5_000) {
    await $.tool.call({ tool: 'Bash', command: 'ls' }) // the turn is still running
    await clock.advance(5_000)
  }
  expect(world.summaries.length).toBe(0) // t = 55 s: calls 5 s apart never leave 10 s of quiet
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await clock.advance(5_000) // t = 60 s
  expect(world.summaries.length).toBe(1)
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await clock.advance(10_000) // then quiet: one more run, not one per call
  expect(world.summaries.length).toBe(2)
})

test("a subagent's tool calls schedule nothing", async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  await start($)
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' })
  await clock.advance(120_000)
  expect(world.summaries.length).toBe(0)
})

test('a prompt typed during a turn schedules a refresh; the mod\'s own apply prompt does not', async ($, on) => {
  const world: World = { summaries: [], checks: 0 }
  const clock = engine(on, world)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await start($)
  await $.prompt.submit({ text: 'also check the logs', turnId: 't1', wait: false, origin: { kind: 'composer' } })
  await clock.advance(10_000)
  expect(world.summaries.length).toBe(1)
  await $.prompt.submit({ text: 'a new prompt, no turn running', wait: false, origin: { kind: 'composer' } })
  await clock.advance(120_000)
  expect(world.summaries.length).toBe(1)
})
