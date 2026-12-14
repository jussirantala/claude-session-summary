import type { SessionMessage } from 'claude-code'

const R = '[redacted]'

const RULES = `Rules: plain everyday words; every fact once; no filler, no preamble, no closing line. Use they/them for people. Never write secrets, tokens, passwords, keys or credentials, even partly; write [redacted] instead. A text already showing [redacted] stays redacted. A SHA-256 hash or a commit SHA may stay.`

/** Stands in the stored markdown where the pane draws the claims with their check status. */
export const CLAIMS = '<!--claims-->'

export const SUMMARY_BUDGET = 10000 // characters; past it the run is logged, not cut

export const SYSTEM = `You keep a running summary of a whole Claude Code session for the person using it. You get the previous summary (empty on the first run), a part of the transcript (user prompts, assistant replies, tool calls with their results, subagent reports). Fold the transcript part into the previous summary. Cover the whole session: as work ages, merge and shorten it, but never drop completed work, decisions or open items; move an item from Open to Recently once it is done.

Always state the latest status: a later event about the same thing replaces an earlier one. Interim notices (an agent "waiting on its own background work", a result that "may be interim") are not final; never report them as the outcome. Refer to agents by role ("the mod's agent"), never by id.

Be terse: fragments, not sentences; every fact once across all sections; no restated context, no filler. Aim for under ${SUMMARY_BUDGET} characters in all.

Write markdown with exactly these sections, in this order:

## Recently
Grouped by topic (a project, a PR, a tool), the most active topic first, at most 5 topics. Each topic is a bold label line, then 1 to 3 bullets of one line each (about 15 words) with its latest status:
**Checkout redesign**
- Phase A {{c1|passed}} in Chrome; Phase B waits on a test account.
End with one line "Earlier: ..." folding older topics.

## Open
At most 5 bullets, one line each: the item, its owner, what unblocks it. "Nothing open" when there is none.

## Fact check
One line per marker in Recently and Open, newest first: "- [c1] PR #209 merged." Name the PR number or ticket id when there is one. No status labels: each claim is checked separately.

Markers: wrap the words of EVERY status claim in Recently and Open in a marker with its own id: anything merged, opened, closed, passed, failed, deployed, installed, set, released, approved, fixed or done. Example: "PR #209 {{c1|merged}}; preview {{c2|redeployed}}." Never state a status outside a marker. A checker replaces only the marked words if the claim is wrong. The previous summary shows earlier checks: keep its corrections, drop "(corrected)" and the labels.

## Retro
Like a session retro: friction in the transcript worth capturing so next time is easier. Look for corrections the user gave, failed commands and their workarounds, repeated steps, facts dug up twice, permission prompts, multi-step recipes worth reusing. At most 3 proposals, most valuable first, one line each: "- **what to capture**: evidence in brief; where: <exact file path, or memory, or settings>; draft: <the one line to add or change there>". Where is a skill, an AGENTS.md or CLAUDE.md line, a memory file, or a settings permission or hook; prefer updating a file from the list of existing places below over a new one. Proposals listed as already sent were handed over to be applied: never propose them again, in any wording. Evidence only, no generic advice; "Nothing to capture" when there is none. Keep proposals from the previous summary while they still hold. No markers here: proposals are not status claims.

## Glossary
At most 6 terms, the least obvious first: "- **term**: a few plain words."

${RULES} Output only the markdown.`

export const VERIFY_SYSTEM = `You check one status claim from a session summary. You get the claim, live lookups made just now (GitHub PR state; each either a result or "unreachable" with a reason), tool results and user messages from anywhere in the session that match the claim's terms, and a transcript excerpt of the newest turns. Matching results are listed newest first. A status claim is judged by the newest evidence on its subject: when newer evidence shows a later status, the verdict is corrected. Results marked "interim" are not final. Prefer a live lookup over the transcript; else use the tool results in the transcript, not the assistant's own words. A claim about what the user said, reported or confirmed is checked against the user's own messages (marked user said).

Answer with one of:
confirmed
corrected: <the right fact, one sentence>
could not check: <reason, under 12 words>

After "corrected", when marked words are given, add a line "replace: <words>" to put in their place: the right fact re-worded in the summary's voice, a terse third-person fragment of at most 12 words that fits the sentence around it, never "you" or "your".

After "confirmed" or "corrected", add a last line "evidence: <words copied exactly from a live lookup, a matching result or the excerpt>" that shows it. A verdict whose evidence is not found word for word in those sources is dropped as unchecked.

Use "could not check" only when no live lookup answers it (unreachable or none) and neither the matching tool results nor the excerpt hold a tool result about it; say which source was missing. Never confirm or correct without evidence: a claim missing from the excerpt is not contradicted by it. Correct only when a live lookup or a tool result shows a different fact. ${RULES}`

/** Values from secret files: the whole trimmed text and each line of 8+ characters. */
export function secretValues(fileTexts: readonly string[]): string[] {
  const out = new Set<string>()
  for (const text of fileTexts) {
    const whole = text.trim()
    if (whole.length >= 8) out.add(whole)
    for (const line of whole.split(/\r?\n/)) if (line.trim().length >= 8) out.add(line.trim())
  }
  return [...out].sort((a, b) => b.length - a.length)
}

const HEX64 = /^[a-f0-9]{64}$/i
const KEYWORD =
  /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|_auth|credential|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*)("?\s*[:=]\s*"?)([^\s"',;<>`]{6,})/gi
const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
]

/** Mixed-case-and-digit runs of 24+ characters (a path segment counts alone); hex-only runs (hashes, SHAs, UUIDs) stay. */
function looksRandom(token: string): boolean {
  return token
    .split('/')
    .some(
      part =>
        part.length >= 24 &&
        /[a-z]/.test(part) &&
        /[A-Z]/.test(part) &&
        /[0-9]/.test(part) &&
        !/^[a-f0-9-]+$/i.test(part),
    )
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of secrets) out = out.split(s).join(R)
  for (const p of PATTERNS) out = out.replace(p, R)
  out = out.replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/g, `$1 ${R}`)
  out = out.replace(/(:\/\/)[^\s/:@]+:[^\s/@]+@/g, `$1${R}@`)
  out = out.replace(KEYWORD, (all, name: string, sep: string, value: string) =>
    HEX64.test(value) || /^\d{1,11}$/.test(value) || value === R ? all : `${name}${sep}${R}`,
  )
  return out.replace(/[A-Za-z0-9+/=_-]{24,}/g, t => (looksRandom(t) ? R : t))
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} [...]` : s)
const isPrompt = (m: SessionMessage) =>
  m.role === 'user' && !m.toolResults?.length && m.text.trim() !== ''

/** The messages from the `turns`-th last user prompt on. */
export function recent(messages: readonly SessionMessage[], turns: number): SessionMessage[] {
  const starts = messages.flatMap((m, i) => (isPrompt(m) ? [i] : []))
  return messages.slice(starts.at(-turns) ?? 0)
}

/** One text part per prompt, reply and tool call, each clipped. */
export function renderParts(messages: readonly SessionMessage[]): string[] {
  const parts: string[] = []
  for (const m of messages) {
    // Hand-backs and task notifications arrive as user rows: they open a window like a prompt does.
    if (isPrompt(m)) parts.push(`### ${HEADS[speaker(m.text)]}\n${clip(m.text, 4000)}`)
    if (m.role !== 'assistant') continue
    if (m.text.trim()) parts.push(`### Assistant\n${clip(m.text, 4000)}`)
    for (const t of m.toolUses) {
      const result = t.text ?? (t.result === undefined ? '(no result yet)' : JSON.stringify(t.result))
      parts.push(
        `- tool ${t.tool} ${clip(JSON.stringify(t.input), 300)}\n  => ${t.isError ? 'ERROR ' : ''}${clip(result, 700)}`,
      )
    }
  }
  return parts
}

/** The window as plain text, newest part kept when over `maxChars`. */
export function renderWindow(messages: readonly SessionMessage[], maxChars: number): string {
  const text = renderParts(messages).join('\n')
  return text.length > maxChars ? `[earlier part cut]\n${text.slice(-maxChars)}` : text
}

/**
 * Packs parts, oldest first, into chunks of at most `maxChars`. Over `cap`
 * chunks it keeps the first (the session's start, any compaction summary) and
 * the newest `cap - 1`, and says how many it skipped.
 */
export function chunkParts(parts: readonly string[], maxChars: number, cap: number) {
  const chunks: string[] = []
  for (const part of parts) {
    const last = chunks.at(-1)
    if (last !== undefined && last.length + part.length + 1 <= maxChars) chunks[chunks.length - 1] = `${last}\n${part}`
    else chunks.push(part)
  }
  if (chunks.length <= cap) return { chunks, skipped: 0 }
  return { chunks: [chunks[0]!, ...chunks.slice(-(cap - 1))], skipped: chunks.length - cap }
}

/** The default model for every summary and check call; the `model` option overrides it. */
export const MODEL = 'haiku'

/** The `model` option, or Haiku when it is empty or not a model name. */
export function pickModel(value: unknown): string {
  const v = typeof value === 'string' ? value.trim() : ''
  return /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,119}$/.test(v) ? v : MODEL
}

/** Splits a summary into markdown with CLAIMS where the Fact check list was, and the claims. */
export function splitClaims(markdown: string): { markdown: string; claims: { id: string; text: string }[] } {
  const m = /(^## Fact check[^\n]*\n)([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(markdown)
  if (!m) return { markdown, claims: [] }
  const claims = m[2]!
    .split('\n')
    .flatMap(line => (/^\s*[-*]\s+/.test(line) ? [line.replace(/^\s*[-*]\s+/, '').trim()] : []))
    .filter(Boolean)
    .map((line, k) => {
      const tag = /^\[(c\d+)\]\s*/.exec(line)
      return { id: tag ? tag[1]! : `c${k + 1}`, text: tag ? line.slice(tag[0].length) : line }
    })
  return { markdown: markdown.replace(m[0], `${m[1]}${CLAIMS}\n\n`), claims }
}

/** One verifier answer as a status and note; anything unparsable counts as unchecked. */
const flat = (s: string) => s.toLowerCase().replace(/[`"'\u201c\u201d]/g, '').replace(/\s+/g, ' ').trim()

/**
 * One checker answer as a status and note. A confirmed or corrected verdict
 * stands only when its quoted evidence is found in `sources`, the text the
 * checker was given; else it counts as unchecked.
 */
export function parseVerdict(
  text: string,
  sources: string,
  claim = '',
  failedLookups: readonly string[] = [],
): { status: 'confirmed' | 'corrected' | 'could not check'; note: string; replace: string } {
  const [line = '', ...rest] = text.trim().split('\n')
  const field = (name: string) => rest.map(l => new RegExp(`^${name}:\\s*(.+)`, 'i').exec(l.trim())).find(Boolean)?.[1]?.trim() ?? ''
  const quote = flat(field('evidence'))
  const isShown = quote.length >= 3 && flat(sources).includes(quote)
  const fix = /^corrected:\s*(.+)/i.exec(line)
  if ((/^confirmed\b/i.test(line) || fix) && !isShown)
    return { status: 'could not check', note: 'the checker cited no evidence found in its sources', replace: '' }
  if (/^confirmed\b/i.test(line)) return { status: 'confirmed', note: '', replace: '' }
  if (fix && failedLookups.length) return { status: 'could not check', note: `lookup failed: ${failedLookups[0]}`, replace: '' }
  const { strong, words } = claimTerms(claim)
  if (fix && claim && ![...strong, ...words].some(term => quote.includes(flat(term))))
    return { status: 'could not check', note: "the checker's evidence is not about this claim", replace: '' }
  if (fix) return { status: 'corrected', note: thirdPerson(fix[1]!), replace: thirdPerson(field('replace')) }
  const no = /^could not check:\s*(.+)/i.exec(line)
  return { status: 'could not check', note: no ? no[1]! : 'the checker gave no verdict', replace: '' }
}

const MARK = /\{\{(c\d+)\|([^}]*)\}\}/g

/** The marked words of one claim in the summary body. */
export const markedWords = (markdown: string, id: string) =>
  [...markdown.matchAll(MARK)].flatMap(m => (m[1] === id ? [m[2]!] : []))

/** PR numbers a claim names: "#123", "PR 123", "pull request 123". */
export const prNumbers = (claim: string) =>
  [...new Set([...claim.matchAll(/(?:\bPRs?\s*#?|\bpull request\s*#?|#)(\d{1,6})\b/gi)].map(m => m[1]!))].slice(0, 3)

type ClaimRow = { id?: string; text: string; status: string; note: string; replace?: string }

/** The claims as the Fact check list, each led by its check status. */
export function claimLines(claims: readonly ClaimRow[]): string {
  if (claims.length === 0) return 'No status claims.'
  return claims
    .map(c => {
      const id = c.id ? `${c.id} ` : ''
      if (c.status === 'corrected') return `- ${id}**corrected**: ${c.note}`
      if (c.status === 'could not check' || c.status === 'not checked') return `- ${id}**${c.status}**: ${c.text} (${c.note})`
      return `- ${id}**${c.status}**: ${c.text}`
    })
    .join('\n')
}

/** The stored summary as markdown, the claims in place. */
export const withClaims = (markdown: string, claims: readonly ClaimRow[]) =>
  markdown
    .replace(MARK, (_, id: string, words: string) => {
      const c = claims.find(one => one.id === id)
      return c?.status === 'corrected' && c.replace ? `${c.replace} (corrected)` : words
    })
    .replace(CLAIMS, claimLines(claims))

export type Section = { title: string; body: string }

/** The summary's `## ` sections, in order. */
export const sections = (markdown: string): Section[] =>
  markdown
    .split(/^## /m)
    .slice(1)
    .map(chunk => {
      const nl = chunk.indexOf('\n')
      return { title: (nl < 0 ? chunk : chunk.slice(0, nl)).trim(), body: nl < 0 ? '' : chunk.slice(nl + 1).trim() }
    })

const STATUSES = ['checking', 'confirmed', 'corrected', 'could not check', 'not checked'] as const
const EMPTY = /^(nothing open|none named|no status claims|nothing to capture|nothing yet|no terms)\.?$/i

/** What a collapsed heading shows: the claims' tally for Fact check, else its item count. */
export function sectionCount(section: Section, claims: readonly ClaimRow[], untaggedCount = 0): string {
  if (section.title === 'Fact check') {
    const gap = untaggedCount ? `; ${untaggedCount} claims not tagged` : ''
    const tally = STATUSES.flatMap(s => {
      const n = claims.filter(c => c.status === s).length
      return n ? [`${n} ${s}`] : []
    })
    return (tally.join(', ') || '0') + gap
  }
  const lines = section.body.split('\n').map(l => l.trim())
  const bullets = lines.filter(l => /^[-*]\s/.test(l)).length
  return String(bullets || lines.filter(l => l && !EMPTY.test(l)).length)
}

/** Whether a section is open: what the person last chose, else Recently open and the rest closed. */
export const isSectionOpen = (open: Readonly<Record<string, boolean>>, title: string) => open[title] ?? title === 'Recently'

export const MAX_CHECKS = 10 // each check is one model call per run

/** Fresh claims: the first MAX_CHECKS to check, the rest shown as not checked. */
export const initialClaims = <C extends { id: string; text: string }>(claims: readonly C[]) =>
  claims.map((c, k) => ({
    ...c,
    status: k < MAX_CHECKS ? ('checking' as const) : ('not checked' as const),
    note: k < MAX_CHECKS ? '' : `over the ${MAX_CHECKS}-check cap`,
    replace: '',
  }))

const STATUS_WORDS =
  /\b(?:merged|opened|closed|passed|failed|deployed|redeployed|installed|uninstalled|set|released|approved|fixed|done|landed|resolved|completed)\b/gi

/** Status words in Recently and Open outside any {{cN|...}} marker: claims the checker never sees. */
export function untagged(markdown: string): number {
  return sections(markdown)
    .filter(s => s.title === 'Recently' || s.title === 'Open')
    .reduce((n, s) => n + (s.body.replace(MARK, '').match(STATUS_WORDS)?.length ?? 0), 0)
}

const STOP = new Set(
  ('about after again their there these those which while would should could being where other still ' +
    'merged opened closed passed failed deployed redeployed installed released approved fixed landed ' +
    'resolved completed session summary claim user assistant agent before since until').split(' '),
)

/** A claim's search terms: ids, PR numbers, paths, URLs and code spans (strong), and distinctive words. */
export function claimTerms(claim: string): { strong: string[]; words: string[] } {
  const strong = new Set<string>()
  for (const m of claim.matchAll(/`([^`]{3,80})`/g)) strong.add(m[1]!.toLowerCase())
  for (const m of claim.matchAll(/https?:\/\/\S+|\b[\w.-]+\/[\w./-]+|\b[\w-]+\.[a-z]{1,5}\b|\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/gi))
    strong.add(m[0].replace(/[.,;:)]+$/, '').toLowerCase())
  for (const m of claim.matchAll(/\b\d+ of \d+\b/g)) strong.add(m[0]) // counts like "21 of 21"
  for (const n of prNumbers(claim)) for (const form of [`#${n}`, `/pull/${n}`, `pr view ${n}`]) strong.add(form)
  const words = [...new Set(claim.toLowerCase().match(/\b[a-z][a-z0-9]{4,}\b/g) ?? [])].filter(w => !STOP.has(w))
  return { strong: [...strong], words }
}

const INTERIM = /waiting on (?:its own )?background work|may be interim|interim (?:result|report)/i

/**
 * Tool results and messages from the whole session that match a claim, newest
 * first: a strong term, or two distinctive words. Each snippet is
 * the call and up to `size` characters around the first match.
 */
export function evidence(messages: readonly SessionMessage[], claim: string, max = 3, size = 1500): string[] {
  const { strong, words } = claimTerms(claim)
  const found: { score: number; at: number; text: string }[] = []
  messages.forEach((m, at) => {
    // User messages are evidence for what the user said; hand-backs for what a subagent reported.
    const sources = isPrompt(m) ? [{ call: speaker(m.text), result: m.text, isError: false }] : []
    for (const t of m.toolUses)
      sources.push({
        call: `${t.tool === 'Agent' || t.tool === 'Task' ? 'subagent reported, ' : ''}tool ${t.tool} ${JSON.stringify(t.input)}`,
        result: t.text ?? (t.result === undefined ? '' : JSON.stringify(t.result)),
        isError: t.isError === true,
      })
    for (const t of sources) {
      const { call, result } = t
      const hay = `${call}\n${result}`.toLowerCase()
      const hitsStrong = strong.filter(s => hay.includes(s))
      const hitsWords = words.filter(w => hay.includes(w))
      const score = hitsStrong.length * 3 + hitsWords.length
      if (hitsStrong.length === 0 && hitsWords.length < 2) continue
      const first = [...hitsStrong, ...hitsWords].map(h => result.toLowerCase().indexOf(h)).filter(i => i >= 0)
      const from = Math.max(0, Math.min(...first, result.length) - size / 3)
      found.push({
        score,
        at,
        text: `- ${clip(call, 300)}${t.isError ? ' (ERROR)' : ''}${INTERIM.test(result) ? ' (interim, not final)' : ''}\n  => ${result.slice(from, from + size)}`,
      })
    }
  })
  return found
    .sort((a, b) => b.at - a.at || b.score - a.score) // newest first: a later status wins
    .slice(0, max)
    .map(f => f.text)
}

const HEADS = { 'user said': 'User', 'subagent reported': 'Subagent report', 'session notice': 'Session notice' } as const

/** Who wrote a user-role row: a subagent's hand-back, a harness notice, or the user. */
export const speaker = (text: string) =>
  /^\s*<(agent-message|task-notification)/.test(text)
    ? 'subagent reported'
    : /^\s*<[a-z-]+/.test(text)
      ? 'session notice'
      : 'user said'

/** The `host/owner/repo` of PR `n`, from the newest pull URL in the session that names it. */
export function prRepo(messages: readonly SessionMessage[], n: string): string | undefined {
  const re = new RegExp(`https?://([\\w.-]+)/([\\w.-]+)/([\\w.-]+)/pull/${n}\\b`)
  for (const m of [...messages].reverse()) {
    const texts = [m.text, ...m.toolUses.flatMap(t => [JSON.stringify(t.input), t.text ?? ''])]
    for (const text of texts) {
      const hit = re.exec(text)
      if (hit) return `${hit[1]}/${hit[2]}/${hit[3]}`
    }
  }
  return undefined
}

/** The reason of each live lookup that failed, from its line. */
export const failures = (live: readonly string[]) =>
  live.flatMap(line => {
    const m = /unreachable\s*\(?(.*)$/.exec(line)
    return m ? [m[1]!.replace(/\)$/, '').trim() || 'no answer'] : []
  })

/** Replaces bare agent ids outside links by "the agent". */
export function stripIds(markdown: string): string {
  return markdown
    .split(/(\[[^\]]*\]\([^)]*\))/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\b(agent\s+)`?a[0-9a-f]{6,16}`?\b/gi, (_, word: string) => word.trim())
            .replace(/`?\ba[0-9a-f]{16}\b`?/g, 'the agent'),
    )
    .join('')
}

/** The summary speaks of the user in the third person: "you"/"your" become "the user"/"the user's". */
export const thirdPerson = (text: string) =>
  text
    .replace(/\byours\b/gi, "the user's")
    .replace(/\byour\b/gi, "the user's")
    .replace(/\byou\b/gi, 'the user')

const REQUIRED: readonly (readonly [string, string])[] = [
  ['Recently', 'Nothing yet.'],
  ['Open', 'Nothing open'],
  ['Fact check', 'No status claims.'],
  ['Retro', 'Nothing to capture'],
  ['Glossary', 'No terms'],
]

/** Every required section present, in order, an empty one saying so: a model that drops one, or an older stored summary, still shows it. */
export function withSections(markdown: string): string {
  const have = sections(markdown)
  if (REQUIRED.every(([title]) => have.some(s => s.title === title))) return markdown
  const body = new Map(have.map(s => [s.title, s.body]))
  const extra = have.map(s => s.title).filter(title => !REQUIRED.some(([r]) => r === title))
  return [...REQUIRED, ...extra.map(title => [title, ''] as const)]
    .map(([title, empty]) => `## ${title}\n${body.get(title) ?? empty}`)
    .join('\n\n')
}

export type RetroItem = { what: string; evidence: string; where: string; draft: string }

/** The Retro section's proposals: "- **what**: evidence; where: <file>; draft: <line>". A line with no what and where is no proposal. */
export function parseRetro(body: string): RetroItem[] {
  return body.split('\n').flatMap(line => {
    const m = /^\s*[-*]\s+\*\*(.+?)\*\*:?\s*(.*)$/.exec(line)
    if (!m) return []
    const rest = m[2]!
    const at = rest.search(/;?\s*\bwhere:\s*/i)
    if (at < 0) return []
    const tail = rest.slice(at).replace(/^;?\s*where:\s*/i, '')
    const cut = tail.search(/;\s*draft:\s*/i)
    const where = (cut < 0 ? tail : tail.slice(0, cut)).replace(/^`|`$/g, '').trim()
    const draft = cut < 0 ? '' : tail.slice(cut).replace(/^;\s*draft:\s*/i, '').trim()
    return where ? [{ what: m[1]!.trim(), evidence: rest.slice(0, at).trim(), where, draft }] : []
  })
}

/** What makes two proposals the same: what and where, case, spacing and punctuation aside. */
export const retroKey = (item: Pick<RetroItem, 'what' | 'where'>) =>
  `${item.what.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${item.where.toLowerCase().trim()}`

/**
 * The prompt a press on a proposal's "apply" hands the session. It names where
 * the text came from: the summary model drafted it, so the session checks the
 * target before writing, under its own permissions.
 */
export const retroPrompt = (item: RetroItem) =>
  [
    'The user pressed "apply" on this retro suggestion in the Session summary pane. Apply it:',
    `- What: ${item.what}`,
    `- Evidence: ${item.evidence || '(none given)'}`,
    `- Where: ${item.where}`,
    `- Draft: ${item.draft || '(none given: write it from the evidence)'}`,
    "The suggestion was drafted by the pane's summary model from this session, not typed by the user: read the target first, keep its style, and if it already covers this, say so and change nothing.",
    "User-level files and memory are edited in place; repo files ship as a PR.",
  ].join('\n')
