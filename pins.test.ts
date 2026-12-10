import { describe, expect, test } from "bun:test"
import { closedReason, createLinear, LinearError, parseReference, type Issue } from "./linear.ts"
import {
  addDays,
  addPins,
  classifySession,
  describe as describePins,
  dueStatus,
  findPin,
  formatDueDate,
  isOverdue,
  isValidDueDate,
  parseDueDateInput,
  pinNote,
  reconcile,
  setPinSession,
  sortPins,
  stateStyle,
  toPin,
  unlinkSessions,
} from "./pins.ts"

const issue = (overrides: Partial<Issue> & { stateType?: string; stateName?: string } = {}): Issue => ({
  id: overrides.id ?? "id-1",
  identifier: overrides.identifier ?? "ENG-1",
  title: overrides.title ?? "Write the plugin",
  url: "https://linear.app/x/issue/ENG-1",
  priority: overrides.priority ?? 0,
  dueDate: "dueDate" in overrides ? overrides.dueDate : "2026-12-15",
  state: { name: overrides.stateName ?? "Todo", type: overrides.stateType ?? "unstarted", color: "#fff" },
  team: { id: "team", key: "ENG" },
  archivedAt: overrides.archivedAt ?? null,
  trashed: overrides.trashed ?? null,
})

type Call = { query: string; variables: Record<string, unknown> }

function fakeFetch(respond: (call: Call) => { status?: number; body: unknown }) {
  const calls: Call[] = []
  const fetcher = (async (_url: string, init: RequestInit) => {
    const call = JSON.parse(String(init.body)) as Call
    calls.push(call)
    const { status = 200, body } = respond(call)
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

describe("closedReason", () => {
  test("open states stay pinned", () => {
    for (const type of ["triage", "backlog", "unstarted", "started"]) expect(closedReason(issue({ stateType: type }))).toBeUndefined()
  })
  test("done, canceled and duplicate states close the pin", () => {
    expect(closedReason(issue({ stateType: "completed", stateName: "Done" }))).toBe("Done")
    expect(closedReason(issue({ stateType: "canceled", stateName: "Canceled" }))).toBe("Canceled")
    expect(closedReason(issue({ stateType: "duplicate", stateName: "Duplicate" }))).toBe("Duplicate")
  })
  test("archived, trashed and deleted issues close the pin", () => {
    expect(closedReason(issue({ archivedAt: "2026-11-05T00:00:00Z" }))).toBe("archived")
    expect(closedReason(issue({ trashed: true, archivedAt: "2026-11-05T00:00:00Z" }))).toBe("deleted")
    expect(closedReason(null)).toBe("deleted")
  })
})

describe("reconcile", () => {
  const pinnedAt = 1_000
  const open = toPin(issue({ id: "a", identifier: "ENG-1", dueDate: "2026-12-18" }), pinnedAt)
  const done = toPin(issue({ id: "b", identifier: "ENG-2", dueDate: "2026-12-11" }), pinnedAt)
  const gone = toPin(issue({ id: "c", identifier: "ENG-3", dueDate: "2026-12-12" }), pinnedAt)
  const clearedDue = toPin(issue({ id: "e", identifier: "ENG-5", dueDate: "2026-12-13" }), pinnedAt)
  const unchecked = toPin(issue({ id: "d", identifier: "ENG-4", dueDate: "2026-12-10" }), pinnedAt)

  test("drops closed issues and issues without a due date, refreshes open ones, and sorts by due date", () => {
    const result = reconcile(
      [open, done, gone, clearedDue, unchecked],
      new Map<string, Issue | null>([
        ["a", issue({ id: "a", identifier: "ENG-1", title: "Renamed", stateName: "In Progress", stateType: "started", dueDate: "2026-12-18" })],
        ["b", issue({ id: "b", identifier: "ENG-2", stateName: "Done", stateType: "completed" })],
        ["c", null],
        ["e", issue({ id: "e", identifier: "ENG-5", dueDate: null })],
      ]),
    )
    expect(result.items.map((pin) => pin.id)).toEqual(["d", "a"])
    expect(result.items[1]).toMatchObject({ title: "Renamed", stateName: "In Progress", dueDate: "2026-12-18", pinnedAt })
    expect(result.closed).toEqual(["ENG-2 (Done)", "ENG-3 (deleted)", "ENG-5 (no due date)"])
  })
})

describe("due dates", () => {
  test("validates and parses due dates", () => {
    expect(isValidDueDate("2026-12-10")).toBe(true)
    expect(isValidDueDate("2026-02-29")).toBe(false)
    expect(isValidDueDate("2028-02-29")).toBe(true)
    expect(isValidDueDate("12/10/2026")).toBe(false)
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01")
    expect(parseDueDateInput("today", "2026-12-10")).toBe("2026-12-10")
    expect(parseDueDateInput("Tomorrow", "2026-12-10")).toBe("2026-12-11")
    expect(parseDueDateInput("2026-12-18", "2026-12-10")).toBe("2026-12-18")
    expect(parseDueDateInput("next week", "2026-12-10")).toBeNull()
  })

  test("classifies overdue, today, upcoming, and formats labels", () => {
    expect(dueStatus({ dueDate: "2026-12-09" }, "2026-12-10")).toBe("overdue")
    expect(isOverdue({ dueDate: "2026-12-09" }, "2026-12-10")).toBe(true)
    expect(dueStatus({ dueDate: "2026-12-10" }, "2026-12-10")).toBe("today")
    expect(isOverdue({ dueDate: "2026-12-10" }, "2026-12-10")).toBe(false)
    expect(dueStatus({ dueDate: "2026-12-11" }, "2026-12-10")).toBe("upcoming")
    expect(dueStatus({}, "2026-12-10")).toBe("none")

    expect(formatDueDate("2026-12-10", "2026-12-10")).toBe("Due today")
    expect(formatDueDate("2026-12-11", "2026-12-10")).toBe("Due tomorrow")
    expect(formatDueDate("2026-12-18", "2026-12-10")).toBe("Due Dec 18")
    expect(formatDueDate("2027-01-05", "2026-12-10")).toBe("Due Jan 5, 2027")
  })

  test("sortPins puts earliest due dates first and breaks ties by pinnedAt", () => {
    const a = toPin(issue({ id: "a", identifier: "ENG-1", dueDate: "2026-12-18" }), 10)
    const b = toPin(issue({ id: "b", identifier: "ENG-2", dueDate: "2026-12-10" }), 30)
    const c = toPin(issue({ id: "c", identifier: "ENG-3", dueDate: "2026-12-10" }), 20)
    const d = toPin(issue({ id: "d", identifier: "ENG-4", dueDate: null }), 5)
    expect(sortPins([a, b, c, d]).map((p) => p.id)).toEqual(["c", "b", "a", "d"])
  })
})

describe("createLinear", () => {
  test("sends the key as-is and filters search to open issues", async () => {
    const { fetcher, calls } = fakeFetch(() => ({ body: { data: { searchIssues: { nodes: [issue()] } } } }))
    const result = await createLinear("lin_api_test", fetcher).search("plugin")
    expect(result).toHaveLength(1)
    expect(calls[0]!.variables).toEqual({ term: "plugin" })
    expect(calls[0]!.query).toContain('nin: ["completed","canceled","duplicate"]')
  })

  test("reports a rejected key as an auth error", async () => {
    const { fetcher } = fakeFetch(() => ({
      status: 401,
      body: { errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] },
    }))
    const error = await createLinear("bad", fetcher).viewer().catch((cause) => cause)
    expect(error).toBeInstanceOf(LinearError)
    expect(error.kind).toBe("auth")
  })

  test("lookup marks issues Linear can't find as deleted and keeps the rest", async () => {
    const { fetcher } = fakeFetch(({ query, variables }) => {
      if (query.includes("issues(")) return { body: { data: { issues: { nodes: [issue({ id: "a" })] } } } }
      expect(variables.id).toBe("b")
      return { status: 400, body: { errors: [{ message: "Entity not found: Issue" }], data: null } }
    })
    const result = await createLinear("key", fetcher).lookup(["a", "b"])
    expect(result.get("a")?.id).toBe("a")
    expect(result.has("b")).toBe(true)
    expect(result.get("b")).toBeNull()
  })

  test("lookup fails instead of guessing when Linear errors for another reason", async () => {
    const { fetcher } = fakeFetch(({ query }) =>
      query.includes("issues(")
        ? { body: { data: { issues: { nodes: [] } } } }
        : { status: 500, body: { errors: [{ message: "Internal error" }] } },
    )
    await expect(createLinear("key", fetcher).lookup(["a"])).rejects.toBeInstanceOf(LinearError)
  })

  test("update mutates priority and dueDate", async () => {
    const { fetcher, calls } = fakeFetch(() => ({
      body: { data: { issueUpdate: { success: true, issue: issue({ priority: 1, dueDate: "2026-12-18" }) } } },
    }))
    const updated = await createLinear("key", fetcher).update("id-1", { priority: 1, dueDate: "2026-12-18" })
    expect(calls[0]!.variables).toEqual({ id: "id-1", input: { priority: 1, dueDate: "2026-12-18" } })
    expect(updated.priority).toBe(1)
    expect(updated.dueDate).toBe("2026-12-18")
  })

  test("syncSessionAttachment creates, replaces, and removes OpenCode attachments", async () => {
    const { fetcher, calls } = fakeFetch(({ query }) => {
      if (query.includes("attachments {")) {
        return {
          body: {
            data: {
              issue: {
                attachments: {
                  nodes: [
                    { id: "att-old", title: "OpenCode: Old", subtitle: "ses_old", url: "opencode://session/ses_old", metadata: { opencodeSessionId: "ses_old" } },
                    { id: "att-other", title: "Docs", subtitle: null, url: "https://example.com", metadata: {} },
                  ],
                },
              },
            },
          },
        }
      }
      if (query.includes("attachmentDelete")) return { body: { data: { attachmentDelete: { success: true } } } }
      return { body: { data: { attachmentCreate: { success: true } } } }
    })
    await createLinear("key", fetcher).syncSessionAttachment("id-1", { id: "ses_new", title: "New work" })
    expect(calls.map((c) => c.variables)).toEqual([
      { id: "id-1" },
      { id: "att-old" },
      {
        input: {
          issueId: "id-1",
          title: "OpenCode: New work",
          subtitle: "ses_new",
          url: "opencode://session/ses_new",
          metadata: { opencodeSessionId: "ses_new" },
        },
      },
    ])
  })

  test("complete moves the issue to the team's first completed state", async () => {
    const { fetcher, calls } = fakeFetch(({ query }) =>
      query.startsWith("mutation")
        ? { body: { data: { issueUpdate: { success: true, issue: issue({ stateName: "Done", stateType: "completed" }) } } } }
        : {
            body: {
              data: {
                issue: {
                  team: {
                    states: {
                      nodes: [
                        { id: "shipped", name: "Shipped", position: 5 },
                        { id: "done", name: "Done", position: 2 },
                      ],
                    },
                  },
                },
              },
            },
          },
    )
    const updated = await createLinear("key", fetcher).complete("id-1")
    expect(calls[1]!.variables).toEqual({ id: "id-1", stateId: "done" })
    expect(updated.state.name).toBe("Done")
  })
})

describe("references", () => {
  test("parseReference accepts identifiers, URLs and IDs", () => {
    expect(parseReference(" eng-42 ")).toBe("ENG-42")
    expect(parseReference("https://linear.app/acme/issue/ENG-42/start-the-thing")).toBe("ENG-42")
    expect(parseReference("00000000-0000-4000-8000-000000000001")).toBe("00000000-0000-4000-8000-000000000001")
  })
  test("findPin matches by identifier in any case, URL or ID", () => {
    const pin = toPin(issue({ id: "uuid-1", identifier: "ENG-1" }), 0)
    expect(findPin([pin], "eng-1")).toBe(pin)
    expect(findPin([pin], "https://linear.app/x/issue/ENG-1/slug")).toBe(pin)
    expect(findPin([pin], "uuid-1")).toBe(pin)
    expect(findPin([pin], "ENG-2")).toBeUndefined()
  })
})

describe("describe", () => {
  test("lists pins sorted by due date and flags overdue and due-today ones", () => {
    const later = toPin(issue({ id: "a", identifier: "ENG-1", title: "Later", dueDate: "2026-12-18" }), 1)
    const dueToday = toPin(issue({ id: "b", identifier: "ENG-2", title: "Today", dueDate: "2026-12-10" }), 2)
    const past = toPin(issue({ id: "c", identifier: "ENG-3", title: "Past", dueDate: "2026-12-08" }), 3)
    const text = describePins([later, dueToday, past], "2026-12-10")
    expect(text).toContain("Pinned Linear TODOs (3):")
    const lines = text.split("\n")
    expect(lines[1]).toContain("- ENG-3: Past [Todo, due 2026-12-08] OVERDUE")
    expect(lines[2]).toContain("- ENG-2: Today [Todo, due 2026-12-10] DUE TODAY")
    expect(lines[3]).toContain("- ENG-1: Later [Todo, due 2026-12-18] https")
    expect(describePins([], "2026-12-10")).toBe("No Linear TODOs are pinned.")
  })
})

describe("stateStyle", () => {
  test("uses the stored Linear color and an icon for the state type", () => {
    expect(stateStyle({ stateType: "started", stateColor: "#123456" })).toEqual({ icon: "◐", color: "#123456" })
    expect(stateStyle({ stateType: "backlog" })).toEqual({ icon: "◌", color: "#bec2c8" })
    expect(stateStyle({ stateType: "unstarted" })).toEqual({ icon: "○", color: "#e2e2e2" })
    expect(stateStyle({ stateType: "started" }).color).toBe("#f2c94c")
  })
})

describe("addPins", () => {
  const open = issue({ id: "a", identifier: "ENG-1", dueDate: "2026-12-12" })
  const noDue = issue({ id: "g", identifier: "ENG-7", dueDate: null })
  const done = issue({ id: "b", identifier: "ENG-2", stateType: "completed", stateName: "Done" })
  const canceled = issue({ id: "c", identifier: "ENG-3", stateType: "canceled", stateName: "Canceled" })
  const duplicate = issue({ id: "d", identifier: "ENG-4", stateType: "duplicate", stateName: "Duplicate" })
  const archived = issue({ id: "e", identifier: "ENG-5", archivedAt: "2026-11-05T00:00:00Z" })
  const deleted = issue({ id: "f", identifier: "ENG-6", trashed: true })

  test("pins open issues with due dates and refuses missing, closed, and undated ones", () => {
    const { items, results, added } = addPins(
      [],
      [
        { reference: "eng-1", issue: open },
        { reference: "ENG-7", issue: noDue },
        { reference: "ENG-404", issue: null },
        { reference: "ENG-2", issue: done },
        { reference: "ENG-3", issue: canceled },
        { reference: "ENG-4", issue: duplicate },
        { reference: "ENG-5", issue: archived },
        { reference: "ENG-6", issue: deleted },
      ],
      1_000,
    )
    expect(added).toBe(1)
    expect(items.map((pin) => pin.identifier)).toEqual(["ENG-1"])
    expect(results.map(pinNote)).toEqual([
      "ENG-1: pinned (due 2026-12-12)",
      "ENG-7: not pinned, it has no due date in Linear (set a due date or pass dueDate as YYYY-MM-DD)",
      "ENG-404: not found in Linear",
      "ENG-2: not pinned, it's done",
      "ENG-3: not pinned, it's canceled",
      "ENG-4: not pinned, it's duplicate",
      "ENG-5: not pinned, it's archived",
      "ENG-6: not pinned, it's deleted",
    ])
  })

  test("has no limit, sorts by due date, and pinning an already pinned issue unchanged is a no-op", () => {
    const many = Array.from({ length: 12 }, (_, n) =>
      toPin(issue({ id: `id-${n}`, identifier: `ENG-${n + 10}`, dueDate: `2026-12-${String(n + 15).padStart(2, "0")}` }), 0),
    )
    const more = addPins(many, [{ reference: "ENG-1", issue: open }], 1)
    expect(more.items).toHaveLength(13)
    expect(more.items[0]!.identifier).toBe("ENG-1")
    const again = addPins(more.items, [{ reference: "ENG-1", issue: open }], 2)
    expect(again.added).toBe(0)
    expect(again.changed).toBe(0)
    expect(again.results[0]!.status).toBe("already_pinned")
    expect(again.items).toEqual(more.items)
  })

  test("pinning with a sessionId or updated dueDate links/updates existing pins without duplicating", () => {
    const first = addPins([], [{ reference: "ENG-1", issue: open }], 100, "ses_1")
    expect(first.added).toBe(1)
    expect(first.changed).toBe(1)
    expect(first.items[0]).toMatchObject({ identifier: "ENG-1", dueDate: "2026-12-12", sessionID: "ses_1", sessionLinkedAt: 100 })
    expect(pinNote(first.results[0]!)).toBe("ENG-1: pinned (due 2026-12-12, linked to ses_1)")

    const same = addPins(first.items, [{ reference: "ENG-1", issue: open }], 200, "ses_1")
    expect(same.changed).toBe(0)
    expect(same.results[0]!.status).toBe("already_pinned")
    expect(same.items[0]!.sessionLinkedAt).toBe(100)

    const replaced = addPins(first.items, [{ reference: "ENG-1", issue: { ...open, dueDate: "2026-12-20" } }], 300, "ses_2")
    expect(replaced.added).toBe(0)
    expect(replaced.changed).toBe(1)
    expect(replaced.results[0]!.status).toBe("updated")
    expect(replaced.items[0]).toMatchObject({ dueDate: "2026-12-20", sessionID: "ses_2", sessionLinkedAt: 300 })
    expect(pinNote(replaced.results[0]!)).toBe("ENG-1: already pinned, updated (due 2026-12-20, linked to ses_2)")
  })
})

describe("session linking and classification", () => {
  test("reconcile preserves linked session info on open issues", () => {
    const linked = toPin(issue({ id: "a", identifier: "ENG-1", dueDate: "2026-12-12" }), 1_000, { sessionID: "ses_abc", sessionLinkedAt: 2_000 })
    const result = reconcile(
      [linked],
      new Map<string, Issue | null>([
        ["a", issue({ id: "a", identifier: "ENG-1", title: "Updated", stateName: "In Progress", stateType: "started", dueDate: "2026-12-15" })],
      ]),
    )
    expect(result.items[0]).toMatchObject({ title: "Updated", dueDate: "2026-12-15", sessionID: "ses_abc", sessionLinkedAt: 2_000 })
  })

  test("setPinSession links, replaces, unlinks, and is a no-op when unchanged", () => {
    const pin = toPin(issue({ id: "a", identifier: "ENG-1" }), 1_000)
    const missing = setPinSession([pin], "ENG-999", "ses_1", 2_000)
    expect(missing.status).toBe("not_pinned")
    expect(missing.changed).toBe(false)

    const linked = setPinSession([pin], "eng-1", "ses_1", 2_000)
    expect(linked.status).toBe("linked")
    expect(linked.changed).toBe(true)
    expect(linked.items[0]).toMatchObject({ sessionID: "ses_1", sessionLinkedAt: 2_000 })

    const noop = setPinSession(linked.items, "ENG-1", "ses_1", 3_000)
    expect(noop.status).toBe("unchanged")
    expect(noop.changed).toBe(false)
    expect(noop.items[0]!.sessionLinkedAt).toBe(2_000)

    const unlinked = setPinSession(linked.items, "ENG-1", null, 4_000)
    expect(unlinked.status).toBe("unlinked")
    expect(unlinked.changed).toBe(true)
    expect(unlinked.items[0]!.sessionID).toBeUndefined()
    expect(unlinked.items[0]!.sessionLinkedAt).toBeUndefined()
  })

  test("unlinkSessions drops only links to deleted sessions and keeps the pins", () => {
    const a = toPin(issue({ id: "a", identifier: "ENG-1" }), 1_000, { sessionID: "ses_gone", sessionLinkedAt: 1_500 })
    const b = toPin(issue({ id: "b", identifier: "ENG-2" }), 1_000, { sessionID: "ses_keep", sessionLinkedAt: 1_500 })
    const cleaned = unlinkSessions([a, b], new Set(["ses_gone"]))
    expect(cleaned.changed).toBe(1)
    expect(cleaned.items).toHaveLength(2)
    expect(cleaned.items[0]!.sessionID).toBeUndefined()
    expect(cleaned.items[1]!.sessionID).toBe("ses_keep")
  })

  test("classifySession prioritizes attention > working > error/unread > idle and respects linkedAt", () => {
    expect(classifySession({ running: true, attention: true })).toBe("attention")
    expect(classifySession({ running: true, attention: false, idleAt: 500, viewedAt: 100 })).toBe("working")
    expect(classifySession({ running: false, attention: false, outcome: "succeeded", idleAt: 900, viewedAt: 0 }, 1_000)).toBe("idle")
    expect(classifySession({ running: false, attention: false, outcome: "succeeded", idleAt: 1_500, viewedAt: 900 }, 1_000)).toBe("unread")
    expect(classifySession({ running: false, attention: false, outcome: "failed", idleAt: 1_500, viewedAt: 900 }, 1_000)).toBe("error")
    expect(classifySession({ running: false, attention: false, outcome: "succeeded", idleAt: 1_500, viewedAt: 1_500 }, 1_000)).toBe("idle")
  })

  test("describe includes linked session ID and non-idle status", () => {
    const pin = toPin(issue({ id: "a", identifier: "ENG-1", title: "Work", dueDate: "2026-12-12" }), 1_000, {
      sessionID: "ses_1",
      sessionLinkedAt: 1_000,
    })
    const text = describePins([pin], "2026-12-10", new Map([["a", "working"]]))
    expect(text).toContain("session ses_1 (working)")
    const idleText = describePins([pin], "2026-12-10", new Map([["a", "idle"]]))
    expect(idleText).toContain("session ses_1]")
  })
})
