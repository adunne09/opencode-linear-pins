import { Plugin } from "@opencode/plugin"
import { closedReason, createLinear, LinearError, type Issue } from "./linear.ts"
import {
  addPins,
  classifySession,
  describe,
  findPin,
  localDateString,
  parseDueDateInput,
  pinNote,
  reconcile,
  setPinSession,
  sortPins,
  unlinkSessions,
  type Pin,
  type SessionState,
} from "./pins.ts"
import { LinearTodosRpc } from "./rpc.ts"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

const POLL_MS = 60_000
const PRIORITY_URGENT = 1

// The server loads one instance of the plugin per directory, all sharing one list, and a reload can briefly run a new
// copy of this module beside the old one. Every change reads and writes storage inside one queue kept on globalThis,
// so concurrent tool calls, clicks and syncs from any instance can't drop each other's changes.
const shared = globalThis as { linearTodosQueue?: Promise<unknown> }
const serial = <T>(task: () => Promise<T>) => {
  const run = (shared.linearTodosQueue ?? Promise.resolve()).then(task)
  shared.linearTodosQueue = run.catch(() => {})
  return run
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const isNotFound = (error: unknown) => {
  if (!error || typeof error !== "object") return false
  const record = error as { status?: unknown; code?: unknown; name?: unknown; message?: unknown }
  if (record.status === 404) return true
  const text = `${record.code ?? ""} ${record.name ?? ""} ${record.message ?? ""}`.toLowerCase()
  return text.includes("not found") || text.includes("sessionnotfound")
}

const pinInput = {
  type: "object",
  properties: {
    issues: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description: "Linear issue identifiers such as ENG-123, or issue URLs.",
    },
    dueDate: {
      type: "string",
      minLength: 1,
      description:
        'Optional due date (YYYY-MM-DD, "today", or "tomorrow"). Required if an issue does not already have a due date in Linear; if provided for an issue that already has a due date, updates its due date in Linear.',
    },
    sessionId: {
      type: "string",
      minLength: 1,
      description:
        'Optional OpenCode session ID to link to each pinned issue (or "current" to link the calling session). Also attaches an OpenCode session link to the Linear issue. If an issue is already pinned, updates its linked session.',
    },
  },
  required: ["issues"],
  additionalProperties: false,
} as const

const referencesInput = {
  type: "object",
  properties: {
    issues: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description: "Linear issue identifiers such as ENG-123, or issue URLs.",
    },
  },
  required: ["issues"],
  additionalProperties: false,
} as const

const setSessionInput = {
  type: "object",
  properties: {
    issue: {
      type: "string",
      minLength: 1,
      description: "Linear issue identifier such as ENG-123, issue URL, or Linear issue ID.",
    },
    sessionId: {
      type: ["string", "null"],
      description: 'OpenCode session ID to link to this pin, "current" for the calling session, or null to unlink.',
    },
  },
  required: ["issue", "sessionId"],
  additionalProperties: false,
} as const

/** Resolves a session's current state (including child subagents and pending permission prompts) from the server. */
async function inspectSession(ctx: PluginContext, sessionID: string, linkedAt: number): Promise<SessionState | "deleted"> {
  let info: Awaited<ReturnType<PluginContext["session"]["get"]>>
  try {
    info = await ctx.session.get({ sessionID })
  } catch (error) {
    if (isNotFound(error)) return "deleted"
    return "idle"
  }
  const children = await ctx.session
    .list({ parentID: sessionID, limit: 50 })
    .then((res) => res.data)
    .catch(() => [])
  const family = [info, ...children]
  const permissions = await Promise.all(family.map((item) => ctx.permission.list({ sessionID: item.id }).catch(() => [])))
  const attention = permissions.some((list) => list.length > 0)
  const running = family.some((item) => (item.time.busy ?? 0) > (item.time.idle ?? 0))
  return classifySession(
    {
      running,
      attention,
      outcome: info.outcome,
      idleAt: info.time.idle,
      viewedAt: info.time.viewed,
    },
    linkedAt,
  )
}

export default Plugin.define({
  id: "local.linear-pins",
  async setup(ctx) {
    let problem: { text: string; auth: boolean } | undefined

    const read = async () => ((await ctx.storage.get("pins")) as { items?: Pin[] } | undefined)?.items ?? []
    const write = (items: Pin[]) => ctx.storage.set("pins", { items })

    const apiKey = async () => process.env.LINEAR_API_KEY?.trim() || ((await ctx.storage.get("apiKey")) as string | undefined) || ""
    const linear = async () => {
      const key = await apiKey()
      if (!key) throw new LinearError("No Linear API key is set. Set LINEAR_API_KEY or use Set Linear API key in the TUI.", "auth")
      return createLinear(key)
    }

    /** Resolves "current" to the calling session and validates that the target session exists. */
    const resolveSession = async (raw: string | undefined, callerSessionID: string) => {
      const trimmed = raw?.trim()
      if (!trimmed) return undefined
      const id = trimmed === "current" ? callerSessionID : trimmed
      try {
        const info = await ctx.session.get({ sessionID: id })
        return { id: info.id, title: info.title }
      } catch (error) {
        if (isNotFound(error)) throw new Error(`OpenCode session ${id} was not found.`)
        throw error
      }
    }

    /** Validates an optional dueDate input string into `YYYY-MM-DD`. */
    const resolveDueDate = (raw: string | undefined) => {
      if (raw === undefined) return undefined
      const parsed = parseDueDateInput(raw)
      if (!parsed) throw new Error(`Invalid dueDate "${raw}". Use YYYY-MM-DD, "today", or "tomorrow".`)
      return parsed
    }

    /** Best-effort bidirectional sync of the OpenCode session attachment on Linear. */
    const syncAttachment = async (issueId: string, session: { id: string; title?: string } | null, signal?: AbortSignal) => {
      try {
        if (!(await apiKey())) return
        await (await linear()).syncSessionAttachment(issueId, session, signal)
      } catch {
        // Don't fail local pin operations if attachment sync hits a transient Linear error.
      }
    }

    /**
     * Looks each reference up in Linear and pins open issues that have (or are given) a due date.
     * Sets priority to Urgent when pinning a new issue, updates `dueDate` when explicitly passed,
     * and syncs the OpenCode session attachment on Linear when `session` is provided.
     */
    const pin = async (
      references: readonly string[],
      options?: { dueDate?: string; session?: { id: string; title?: string }; signal?: AbortSignal },
    ) => {
      const client = await linear()
      const current = await read()
      const existingById = new Map(current.map((item) => [item.id, item]))
      const found = await Promise.all(
        references.map(async (reference) => {
          let issue: Issue | null = await client.get(reference, options?.signal)
          if (issue && !closedReason(issue)) {
            const existing = existingById.get(issue.id)
            const targetDue = options?.dueDate ?? issue.dueDate ?? undefined
            if (targetDue) {
              const patch: { priority?: number; dueDate?: string } = {}
              if (options?.dueDate && issue.dueDate !== options.dueDate) patch.dueDate = options.dueDate
              // Set Urgent at pin time (don't fight manual edits if already pinned).
              if (!existing && issue.priority !== PRIORITY_URGENT) patch.priority = PRIORITY_URGENT
              if (Object.keys(patch).length > 0) {
                issue = await client.update(issue.id, patch, options?.signal)
              }
            }
          }
          return { reference, issue }
        }),
      )
      const { results, changed: delta } = await serial(async () => {
        const next = addPins(await read(), found, Date.now(), options?.session?.id)
        if (next.changed) await write(next.items)
        return next
      })
      if (options?.session) {
        for (let i = 0; i < found.length; i++) {
          const issue = found[i]!.issue
          const result = results[i]!
          if (issue && (result.status === "pinned" || result.status === "updated")) {
            await syncAttachment(issue.id, options.session, options.signal)
          }
        }
      }
      if (delta) await changed()
      return results
    }

    /** Inspects every linked session and drops links to sessions that no longer exist. */
    const sessionStatuses = async (items: readonly Pin[]) => {
      const linked = items.filter((item): item is Pin & { sessionID: string } => Boolean(item.sessionID))
      if (linked.length === 0) return { items, statuses: new Map<string, SessionState>() }
      const checked = await Promise.all(
        linked.map(async (item) => ({ pin: item, state: await inspectSession(ctx, item.sessionID, item.sessionLinkedAt ?? 0) })),
      )
      const deleted = new Set(checked.filter((entry) => entry.state === "deleted").map((entry) => entry.pin.sessionID))
      const statuses = new Map<string, SessionState>()
      for (const entry of checked) {
        if (entry.state !== "deleted") statuses.set(entry.pin.id, entry.state)
      }
      if (deleted.size === 0) return { items, statuses }
      const unlinkedPins = checked.filter((entry) => entry.state === "deleted").map((entry) => entry.pin)
      const cleaned = await serial(async () => {
        const current = await read()
        const result = unlinkSessions(current, deleted)
        if (result.changed) await write(result.items)
        return result
      })
      for (const item of unlinkedPins) await syncAttachment(item.id, null)
      if (cleaned.changed) await changed()
      return { items: cleaned.items, statuses }
    }

    const registration = await ctx.rpc.register(LinearTodosRpc, {
      list: async () => ({
        items: sortPins(await read()),
        configured: Boolean(await apiKey()),
        today: localDateString(),
        ...(problem ? { problem } : {}),
      }),
      pin: async (input) => {
        const { reference, dueDate } = input as { reference: string; dueDate?: string }
        const [result] = await pin([reference], { dueDate: resolveDueDate(dueDate) })
        return { ...result!, message: pinNote(result!) }
      },
      unpin: async (input) => {
        const { id } = input as { id: string }
        const removed = await serial(async () => {
          const items = await read()
          const next = items.filter((pin) => pin.id !== id)
          if (next.length !== items.length) await write(next)
          return next.length !== items.length
        })
        if (removed) await changed()
        return {}
      },
      complete: async (input) => {
        const { id } = input as { id: string }
        const issue = await (await linear()).complete(id)
        await serial(async () => write((await read()).filter((pin) => pin.id !== id)))
        await changed()
        return { state: issue.state.name }
      },
      setKey: async (input) => {
        const value = (input as { apiKey: string }).apiKey.trim()
        const viewer = await createLinear(value).viewer()
        await ctx.storage.set("apiKey", value)
        problem = undefined
        void refresh()
        return { name: viewer.name }
      },
      refresh: async () => ({ closed: await refresh() }),
    })

    const changed = (closed: string[] = []) => registration.events.emit("changed", closed.length ? { closed } : {})

    /** Syncs the pins with Linear and returns the ones it unpinned because they closed or lost their due date. */
    const refresh = async () => {
      const before = problem?.text
      try {
        if (!(await apiKey()) || (await read()).length === 0) return []
        const client = await linear()
        const closed = await serial(async () => {
          const items = await read()
          const next = reconcile(items, await client.lookup(items.map((pin) => pin.id)))
          if (JSON.stringify(next.items) !== JSON.stringify(items)) await write(next.items)
          return next
        })
        problem = undefined
        await changed(closed.closed)
        return closed.closed
      } catch (error) {
        problem =
          error instanceof LinearError && error.kind === "auth"
            ? { text: "Linear rejected the API key. Click to replace it.", auth: true }
            : { text: message(error), auth: false }
        if (problem.text !== before) await changed()
        return []
      }
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "linear_todos",
        description: "The user's pinned Linear TODOs, shown in the OpenCode sidebar and home screen.",
      })

      editor.add({
        name: "list",
        description:
          "List the Linear issues pinned as the user's TODOs (sorted by due date), including each issue's due date, overdue/due-today status, and any linked OpenCode session ID and status.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "linear_todos" },
        execute: async () => {
          const { items, statuses } = await sessionStatuses(await read())
          return { content: describe(items, localDateString(), statuses) }
        },
      })

      editor.add({
        name: "pin",
        description:
          'Pin Linear issues as the user\'s TODOs, shown in the OpenCode sidebar and home screen sorted by due date. Every pinned issue must have a due date: if an issue has no dueDate in Linear, pass `dueDate` (YYYY-MM-DD, "today", or "tomorrow") to set it in Linear, otherwise pinning is refused. Passing `dueDate` on an issue that already has one updates its dueDate in Linear. Newly pinned issues are automatically set to Urgent priority in Linear. Done, canceled, duplicate, archived, deleted, and unknown issues are refused. Optionally pass `sessionId` (or "current" for this session) to link a session to each issue (also adds an OpenCode session attachment on the Linear issue).',
        input: pinInput,
        options: { namespace: "linear_todos" },
        execute: async (input, context) => {
          const { issues, dueDate, sessionId } = input as { issues: string[]; dueDate?: string; sessionId?: string }
          const resolvedDue = resolveDueDate(dueDate)
          const resolvedSession = await resolveSession(sessionId, context.sessionID)
          const results = await pin(issues, { dueDate: resolvedDue, session: resolvedSession, signal: context.signal })
          const { items, statuses } = await sessionStatuses(await read())
          return { content: [...results.map(pinNote), "", describe(items, localDateString(), statuses)].join("\n") }
        },
      })

      editor.add({
        name: "set_session",
        description:
          'Attach, replace, or clear the OpenCode session linked to an already-pinned Linear TODO (and syncs an OpenCode session attachment on the Linear issue). Pass a session ID, "current" to link this session, or null to unlink. Each pin holds at most one linked session.',
        input: setSessionInput,
        options: { namespace: "linear_todos" },
        execute: async (input, context) => {
          const { issue, sessionId } = input as { issue: string; sessionId: string | null }
          const resolved = sessionId === null ? null : ((await resolveSession(sessionId, context.sessionID)) ?? null)
          const outcome = await serial(async () => {
            const result = setPinSession(await read(), issue, resolved?.id ?? null, Date.now())
            if (result.changed) await write(result.items)
            return result
          })
          if (outcome.changed && outcome.pin) {
            await syncAttachment(outcome.pin.id, resolved, context.signal)
            await changed()
          }
          const note =
            outcome.status === "not_pinned"
              ? `${issue}: not pinned`
              : outcome.status === "unchanged"
                ? `${outcome.pin.identifier}: unchanged`
                : outcome.status === "linked"
                  ? `${outcome.pin.identifier}: linked to ${outcome.pin.sessionID}`
                  : `${outcome.pin.identifier}: unlinked session`
          const { items, statuses } = await sessionStatuses(await read())
          return { content: [note, "", describe(items, localDateString(), statuses)].join("\n") }
        },
      })

      editor.add({
        name: "unpin",
        description:
          "Unpin Linear issues from the user's TODOs without changing their priority, due date, or state in Linear. Use this when the user asks to remove something from their TODOs.",
        input: referencesInput,
        options: { namespace: "linear_todos" },
        execute: async (input) => {
          const { issues } = input as { issues: string[] }
          const notes: string[] = []
          const removed = await serial(async () => {
            const before = await read()
            let items = before
            for (const reference of issues) {
              const pin = findPin(items, reference)
              if (!pin) {
                notes.push(`${reference}: not pinned`)
                continue
              }
              items = items.filter((item) => item.id !== pin.id)
              notes.push(`${pin.identifier}: unpinned`)
            }
            if (items.length !== before.length) await write(items)
            return before.length - items.length
          })
          if (removed) await changed()
          const { items, statuses } = await sessionStatuses(await read())
          return { content: [...notes, "", describe(items, localDateString(), statuses)].join("\n") }
        },
      })
    })

    // Drop stale session links automatically when an OpenCode session is deleted.
    const deletions = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: deletions.signal })) {
          const affected = (await read()).filter((pin) => pin.sessionID === event.data.sessionID)
          const cleaned = await serial(async () => {
            const result = unlinkSessions(await read(), new Set([event.data.sessionID]))
            if (result.changed) await write(result.items)
            return result
          })
          for (const item of affected) await syncAttachment(item.id, null)
          if (cleaned.changed) await changed()
        }
      } catch {
        // Subscription ended on plugin unload or server shutdown.
      }
    })()

    void refresh()
    const poll = setInterval(() => void refresh(), POLL_MS)
    return () => {
      deletions.abort()
      clearInterval(poll)
    }
  },
})
