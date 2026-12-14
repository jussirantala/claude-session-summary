export type Claim = {
  /** `c1`...: ties the Fact check line to its marked words in the summary body. */
  id: string
  text: string
  status: 'checking' | 'confirmed' | 'corrected' | 'could not check' | 'not checked'
  /** The checked fact (corrected) or the reason (could not check). */
  note: string
  /** Words that replace the claim's marked words in the body, when corrected. */
  replace: string
}

export type Summary = {
  /** The summary with `<!--claims-->` where the Fact check list goes. */
  markdown: string
  claims: Claim[]
  status: 'idle' | 'running' | 'error'
  note: string
  updatedAt: number
  /** The run that wrote it: a check updates claims only while this is still its run. */
  gen: number
  /** Retro proposals handed to the session: never offered again. Absent in a summary stored before 0.3.0. */
  sent?: RetroSent[]
}

export type RetroSent = { key: string; what: string; where: string }

declare module 'claude-code' {
  interface PluginState {
    'session-summary': { summary: Shaped<Summary>; sections: Shaped<Record<string, boolean>> }
  }
}
