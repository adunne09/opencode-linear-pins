import { readlinkSync } from "node:fs"
import { closedReason, parseReference, type Issue } from "./linear.ts"

export type SessionState = "idle" | "working" | "attention" | "unread" | "error"
export type DueStatus = "overdue" | "today" | "upcoming" | "none"

export type Pin = {
  id: string
  identifier: string
  title: string
  url: string
  stateName: string
  stateType: string
  /** Linear's color for the state, such as #f2c94c. Missing on pins saved before it was stored. */
  stateColor?: string
  /** Linear calendar due date (`YYYY-MM-DD`). */
  dueDate?: string
  pinnedAt: number
  /** OpenCode session linked to this pin, if any. */
  sessionID?: string
  /**
   * Floor timestamp for unread detection: a linked session is only unread when it finishes (`time.idle`) after this
   * moment (and after `time.viewed`). Prevents attaching an already-idle session from looking immediately unread.
   */
  sessionLinkedAt?: number
}

export function toPin(issue: Issue, pinnedAt: number, session?: { sessionID?: string; sessionLinkedAt?: number }): Pin {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    stateName: issue.state.name,
    stateType: issue.state.type,
    stateColor: issue.state.color,
    ...(issue.dueDate ? { dueDate: issue.dueDate } : {}),
    pinnedAt,
    ...(session?.sessionID ? { sessionID: session.sessionID, sessionLinkedAt: session.sessionLinkedAt } : {}),
  }
}

export type SessionSignal = {
  running: boolean
  attention: boolean
  outcome?: "succeeded" | "failed" | "interrupted"
  idleAt?: number
  viewedAt?: number
}

/**
 * Classifies a linked session for display.
 * Priority: waiting on user input (`attention`) > actively running (`working`) > finished unread (`error` or `unread`) > `idle`.
 */
export function classifySession(signal: SessionSignal, linkedAt = 0): SessionState {
  if (signal.attention) return "attention"
  if (signal.running) return "working"
  const idle = signal.idleAt ?? 0
  const viewed = Math.max(signal.viewedAt ?? 0, linkedAt)
  if (idle > viewed) return signal.outcome === "failed" ? "error" : "unread"
  return "idle"
}

/** Reads the host's current IANA time zone (survives travel while a long-running process stays up). */
export function currentTimeZone(): string {
  try {
    const target = readlinkSync("/etc/localtime")
    const match = /zoneinfo\/(.+)$/.exec(target)
    if (match?.[1]) return match[1]
  } catch {}
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** Formats an epoch timestamp as `YYYY-MM-DD` in `timeZone` (defaults to the current local time zone). */
export function localDateString(now: number | Date = Date.now(), timeZone = currentTimeZone()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(typeof now === "number" ? new Date(now) : now)
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ""
  return `${get("year")}-${get("month")}-${get("day")}`
}

/** Validates a calendar date string (`YYYY-MM-DD`) including leap years and month lengths. */
export function isValidDueDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Adds `days` calendar days to a `YYYY-MM-DD` string. */
export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split("-").map(Number)
  const date = new Date(Date.UTC(year!, month! - 1, day! + days))
  const y = String(date.getUTCFullYear()).padStart(4, "0")
  const m = String(date.getUTCMonth() + 1).padStart(2, "0")
  const d = String(date.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

/** Parses `YYYY-MM-DD`, `"today"`, or `"tomorrow"` relative to `today` (`YYYY-MM-DD`). Returns `null` if invalid. */
export function parseDueDateInput(raw: string, today = localDateString()): string | null {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return null
  if (trimmed === "today") return today
  if (trimmed === "tomorrow") return addDays(today, 1)
  return isValidDueDate(trimmed) ? trimmed : null
}

export function dueStatus(pin: Pick<Pin, "dueDate">, today = localDateString()): DueStatus {
  if (!pin.dueDate) return "none"
  if (pin.dueDate < today) return "overdue"
  if (pin.dueDate === today) return "today"
  return "upcoming"
}

export function isOverdue(pin: Pick<Pin, "dueDate">, today = localDateString()): boolean {
  return dueStatus(pin, today) === "overdue"
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const

/** Human-friendly label for an upcoming due date ("Due tomorrow", "Due Dec 18", "Due Jan 5, 2027"). */
export function formatDueDate(dueDate: string, today = localDateString()): string {
  if (dueDate === today) return "Due today"
  if (dueDate === addDays(today, 1)) return "Due tomorrow"
  const [year, month, day] = dueDate.split("-").map(Number)
  const todayYear = Number(today.slice(0, 4))
  const label = `${MONTHS[(month ?? 1) - 1]} ${day}`
  return year && year !== todayYear ? `Due ${label}, ${year}` : `Due ${label}`
}

/** Sorts pins by due date (earliest / most overdue first; pins without a due date last), breaking ties by `pinnedAt`. */
export function sortPins(items: readonly Pin[]): Pin[] {
  return [...items].sort((a, b) => {
    if (a.dueDate && b.dueDate) {
      if (a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate)
    } else if (a.dueDate) {
      return -1
    } else if (b.dueDate) {
      return 1
    }
    return a.pinnedAt - b.pinnedAt
  })
}

/**
 * Applies fresh Linear data to the pins: closed issues and issues whose due date was cleared in Linear drop out
 * (with a note saying why), and open ones pick up their latest title, state, and due date.
 * Pins missing from `issues` weren't looked up and stay as they are.
 */
export function reconcile(items: readonly Pin[], issues: ReadonlyMap<string, Issue | null>) {
  const closed: string[] = []
  const kept: Pin[] = []
  for (const pin of items) {
    if (!issues.has(pin.id)) {
      kept.push(pin)
      continue
    }
    const issue = issues.get(pin.id) ?? null
    const reason = closedReason(issue)
    if (reason || !issue) {
      closed.push(`${pin.identifier} (${reason})`)
      continue
    }
    if (!issue.dueDate) {
      closed.push(`${pin.identifier} (no due date)`)
      continue
    }
    kept.push(toPin(issue, pin.pinnedAt, { sessionID: pin.sessionID, sessionLinkedAt: pin.sessionLinkedAt }))
  }
  return { items: sortPins(kept), closed }
}

/** Finds the pin a reference (ID, identifier or URL) points at. */
export function findPin(items: readonly Pin[], reference: string) {
  const wanted = parseReference(reference)
  const raw = reference.trim()
  return items.find((pin) => pin.id === raw || pin.identifier.toUpperCase() === wanted.toUpperCase() || pin.url === raw)
}

/** The list as the agent sees it. */
export function describe(items: readonly Pin[], today = localDateString(), statuses?: ReadonlyMap<string, SessionState>) {
  const sorted = sortPins(items)
  if (sorted.length === 0) return "No Linear TODOs are pinned."
  const lines = sorted.map((pin) => {
    const due = pin.dueDate ? `, due ${pin.dueDate}` : ", no due date"
    const status = dueStatus(pin, today)
    const flag = status === "overdue" ? " OVERDUE" : status === "today" ? " DUE TODAY" : ""
    const session = pin.sessionID
      ? (() => {
          const state = statuses?.get(pin.id)
          return `, session ${pin.sessionID}${state && state !== "idle" ? ` (${state})` : ""}`
        })()
      : ""
    return `- ${pin.identifier}: ${pin.title} [${pin.stateName}${due}${session}]${flag} ${pin.url}`
  })
  return [`Pinned Linear TODOs (${sorted.length}):`, ...lines].join("\n")
}

export type PinResult =
  | { reference: string; status: "not_found" }
  | { reference: string; identifier: string; status: "pinned" | "already_pinned" | "updated"; sessionID?: string; dueDate?: string }
  | { reference: string; identifier: string; status: "closed"; reason: string }
  | { reference: string; identifier: string; status: "missing_due_date" }

/**
 * Adds the open issues (with due dates) among `found` to the pins. Issues Linear couldn't find, closed ones
 * (done, canceled, duplicate, archived or deleted), and issues without a due date are refused with a result saying why.
 * When `sessionID` is given, newly pinned issues are linked to it, and an already-pinned issue whose link differs is
 * updated. If an already-pinned issue's `dueDate` changed (e.g. updated in Linear), it is refreshed and re-sorted.
 */
export function addPins(
  items: readonly Pin[],
  found: readonly { reference: string; issue: Issue | null }[],
  now: number,
  sessionID?: string,
) {
  const next = [...items]
  const results: PinResult[] = []
  let changed = 0
  for (const { reference, issue } of found) {
    if (!issue) {
      results.push({ reference, status: "not_found" })
      continue
    }
    const reason = closedReason(issue)
    if (reason) {
      results.push({ reference, identifier: issue.identifier, status: "closed", reason })
      continue
    }
    if (!issue.dueDate) {
      results.push({ reference, identifier: issue.identifier, status: "missing_due_date" })
      continue
    }
    const existing = next.findIndex((pin) => pin.id === issue.id)
    if (existing !== -1) {
      const pin = next[existing]!
      const sessionChanged = Boolean(sessionID && pin.sessionID !== sessionID)
      const dueChanged = pin.dueDate !== issue.dueDate
      if (sessionChanged || dueChanged) {
        next[existing] = toPin(issue, pin.pinnedAt, {
          sessionID: sessionID ?? pin.sessionID,
          sessionLinkedAt: sessionChanged ? now : pin.sessionLinkedAt,
        })
        changed++
        results.push({
          reference,
          identifier: issue.identifier,
          status: "updated",
          ...(sessionChanged ? { sessionID } : {}),
          ...(dueChanged ? { dueDate: issue.dueDate } : {}),
        })
      } else {
        results.push({ reference, identifier: issue.identifier, status: "already_pinned" })
      }
      continue
    }
    next.push(toPin(issue, now, sessionID ? { sessionID, sessionLinkedAt: now } : undefined))
    changed++
    results.push({
      reference,
      identifier: issue.identifier,
      status: "pinned",
      dueDate: issue.dueDate,
      ...(sessionID ? { sessionID } : {}),
    })
  }
  return { items: changed ? sortPins(next) : next, results, added: next.length - items.length, changed }
}

/**
 * Links, replaces, or clears (`sessionID === null`) the OpenCode session on a pinned issue.
 * No-op when the pin already has the requested link.
 */
export function setPinSession(items: readonly Pin[], reference: string, sessionID: string | null, now: number) {
  const pin = findPin(items, reference)
  if (!pin) return { items: [...items], changed: false, status: "not_pinned" as const }
  const wanted = sessionID ?? undefined
  if (pin.sessionID === wanted) return { items: [...items], changed: false, status: "unchanged" as const, pin }
  const updated: Pin = wanted
    ? { ...pin, sessionID: wanted, sessionLinkedAt: now }
    : (({ sessionID: _s, sessionLinkedAt: _t, ...rest }) => rest)(pin)
  const next = items.map((item) => (item.id === pin.id ? updated : item))
  return { items: next, changed: true, status: wanted ? ("linked" as const) : ("unlinked" as const), pin: updated }
}

/** Clears links pointing at any of `deletedSessionIDs` without removing the pins. */
export function unlinkSessions(items: readonly Pin[], deletedSessionIDs: ReadonlySet<string>): { items: Pin[]; changed: number } {
  let changed = 0
  const next: Pin[] = items.map((pin) => {
    if (!pin.sessionID || !deletedSessionIDs.has(pin.sessionID)) return pin
    changed++
    const { sessionID: _s, sessionLinkedAt: _t, ...rest } = pin
    return rest
  })
  return { items: next, changed }
}

/** One line explaining a pin result, for the agent and for toasts. */
export function pinNote(result: PinResult) {
  switch (result.status) {
    case "not_found":
      return `${result.reference}: not found in Linear`
    case "already_pinned":
      return `${result.identifier}: already pinned`
    case "pinned": {
      const notes = [result.dueDate ? `due ${result.dueDate}` : undefined, result.sessionID ? `linked to ${result.sessionID}` : undefined].filter(
        Boolean,
      )
      return notes.length ? `${result.identifier}: pinned (${notes.join(", ")})` : `${result.identifier}: pinned`
    }
    case "updated": {
      const notes = [result.dueDate ? `due ${result.dueDate}` : undefined, result.sessionID ? `linked to ${result.sessionID}` : undefined].filter(
        Boolean,
      )
      return `${result.identifier}: already pinned, updated (${notes.join(", ")})`
    }
    case "missing_due_date":
      return `${result.identifier}: not pinned, it has no due date in Linear (set a due date or pass dueDate as YYYY-MM-DD)`
    case "closed":
      return `${result.identifier}: not pinned, it's ${result.reason === "deleted" || result.reason === "archived" ? result.reason : result.reason.toLowerCase()}`
  }
}

// Linear's default state colors, for pins saved before the color was stored.
const DEFAULT_STATE_COLORS: Record<string, string> = {
  triage: "#fc7840",
  backlog: "#bec2c8",
  unstarted: "#e2e2e2",
  started: "#f2c94c",
}

// Stand-ins for Linear's state icons: dotted circle for backlog, empty for todo, half-filled for in progress.
const STATE_ICONS: Record<string, string> = {
  triage: "◇",
  backlog: "◌",
  unstarted: "○",
  started: "◐",
}

/** The icon and color to show for a pin's state. */
export function stateStyle(pin: Pick<Pin, "stateType" | "stateColor">) {
  return {
    icon: STATE_ICONS[pin.stateType] ?? "○",
    color: pin.stateColor ?? DEFAULT_STATE_COLORS[pin.stateType] ?? DEFAULT_STATE_COLORS.unstarted!,
  }
}
