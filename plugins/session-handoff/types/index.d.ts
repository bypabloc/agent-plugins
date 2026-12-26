/** Status lines of the bound work's PROGRESS.md. */
export type WorkStatus = {
  work: string
  status?: string
  reason?: string
  phase?: string
  /** What follows the phase word on its line (`external-wait (gate en segundo plano)`). */
  phase_note?: string
  done?: string
  current?: string
  remaining?: string
  eta?: string
  next_step?: string
}

/** `.claude/session-handoff.json` of a project: every field optional. */
export type HandoffConfig = {
  /** Category → description of the only `blocked` reasons that may stop the turn or ask the user. */
  blockReasons?: Record<string, string>
  /** Extra lines injected with every handoff message (a shared resource, a project command). */
  context?: string[]
  /** Folder of the specs: a work or branch named `<NN>-…` binds to `<specsDir>/<NN>-…/`. Default `docs/specs`. */
  specsDir?: string
  /** Where the agent records the choices it makes alone; default the handoff's DECISIONS.md. */
  decisionsDir?: string
  /** Where the agent records deferred work; default the handoff's NOTES.md. */
  pendingDir?: string
  /** Replaces the closing instruction shown once `Status: done`. */
  closing?: string
  /** Past this many lines PROGRESS.md asks to be summed up when written. Default 150, minimum 20. */
  progressMaxLines?: number
  /** Phase → text that replaces the plugin's instruction for that phase (`implementation`, `verification`, …). */
  phases?: Record<string, string>
  /** The subscription's usage limits: warn, wrap up and compact, resume after the reset (hooks/limits.ts). */
  usageLimit?: {
    /** Default 90: one visible warning per window. */
    warnPercent?: number
    /** Default 98: the turn wraps up, PROGRESS.md is left for the next session and the session compacts. */
    wrapPercent?: number
    /** Default 5: a reset this close (hours) resumes on its own; a farther one leaves the prompt to the user. */
    resumeMaxHours?: number
    /** Default 5: with less quota than this (minutes, at the current pace) running subagents are stopped. */
    stopAgentsMinutes?: number
    /** Default true: false only leaves the resume prompt in the prompt box. */
    autoResume?: boolean
  }
}

/** Counts of the last test run read from a Bash command's output. */
export type TestRun = { passed: number; failed: number; at: number }

/** Token counts summed over the session's turns, subagents included. */
export type TokenTotals = { input: number; output: number; cacheRead: number; cacheWrite: number }

/** A rate-limit window as the last response reported it. */
export type LimitWindow = { kind: string; percentUsed: number; resetsAt?: string }

/** One reading of a window, kept to measure the pace of the quota. */
export type LimitReading = LimitWindow & { at: number }

/** A window at wrapPercent: the turn wraps up, the session compacts and the resume waits for the reset. */
export type LimitWrap = {
  /** `<kind>@<resetsAt>`: the same kind after its reset is another window. */
  key: string
  window: LimitWindow
  at: number
  /** The bound work and its PROGRESS.md when the wrap began, to tell whether the agent updated it. */
  work: string | null
  progress: string | null
  /** The wrap-up text was handed to the model; Stop held the turn once for it. */
  told: boolean
  stopHeld: boolean
  compacted: boolean
  /** When the resume prompt is submitted, or null: the user resumes. */
  resumeAt: number | null
}

/** What the metrics rows draw: the session's cost, tokens, time, tests and handoff health. */
export type Meter = {
  session: string
  /** When the session began (`$.session.usage().startedAt`). */
  startedAt: number
  /** Main-loop turns that ended. */
  turns: number
  /** Wall-clock time of the main-loop turns, summed. */
  agentMs: number
  lastTurnMs: number | null
  tokens: TokenTotals
  /** The session's cost as `/cost` totals it: an estimate, not the bill. */
  costUsd: number | null
  hasUnknownPrice?: boolean
  /** The cost when the running main-loop turn began, to price it at its end. */
  costAtTurnStart: number | null
  lastTurnUsd: number | null
  limits: LimitWindow[]
  tests: TestRun | null
  /** Files written or edited (outside tmp/handoff) since the last test run. */
  editsSinceTests: number
  compactions: number
  /** Turns the Stop hook held back, and the times its cap of 3 let one go. */
  stopBlocks: number
  stopCaps: number
}

declare module 'claude-code' {
  interface PluginState {
    'session-handoff': {
      status: WorkStatus | null
      isHidden: boolean
      /** The metrics rows collapsed to the status line alone. */
      isCompact: boolean
      meter: Meter | null
      contextPercent: number | null
      /** The PROGRESS.md the last Stop saw, its blocks and its external-wait releases on that same text. */
      lastStop: { text: string; blocks: number; waits?: number; at?: number } | null
      /** Hashes of the commits made in this session that PROGRESS.md does not name yet. */
      pendingCommits: string[]
      /** Commits launched in a background Bash that have not landed yet: their directory and the HEAD at launch. */
      backgroundCommits: { dir: string; base: string }[]
      /** The rate-limit readings of the last half hour: the pace of the quota. */
      limitReadings: LimitReading[]
      /** Windows already warned at warnPercent (`<kind>@<resetsAt>`). */
      limitWarned: string[]
      limitWrap: LimitWrap | null
      /** PROGRESS.md standing still while the session works: a hash of its text, since when, last nudge. */
      staleProgress: { hash: string; since: number; nudgedAt?: number } | null
      /** When the plugin last looked at PROGRESS.md for staleness (once a minute at most). */
      staleLookedAt: number
      /** The main session's last edit outside the handoff. */
      editedAt: number
      /** The checkout where the session is bound: its cwd may move to another repo. */
      home: { session: string; store: string } | null
    }
  }
}
