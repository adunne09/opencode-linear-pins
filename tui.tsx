/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import { RGBA } from "@opentui/core"
import { spawn } from "node:child_process"
import { createEffect, createSignal, For, Show } from "solid-js"
import {
  classifySession,
  dueStatus,
  formatDueDate,
  isOverdue,
  localDateString,
  parseDueDateInput,
  stateStyle,
  type Pin,
  type SessionState,
} from "./pins.ts"
import { LinearTodosRpc } from "./rpc.ts"

// Theme error colors can be soft (some are pastel pinks), so overdue pins use a fixed, loud red.
const URGENT = RGBA.fromHex("#ff3b30")
const RETRY_MS = 5_000
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const

type State = { items: Pin[]; configured: boolean; today?: string; problem?: { text: string; auth: boolean } }

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

type DisplayPrefs = {
  showSession: boolean
  showStatus: boolean
  showDueDate: boolean
}

const DEFAULT_DISPLAY: DisplayPrefs = {
  showSession: true,
  showStatus: true,
  showDueDate: true,
}

function readBoolOption(value: unknown, fallback: boolean) {
  return typeof value === "boolean" ? value : fallback
}

function openUrl(url: string) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open"
  try {
    spawn(command, [url], { detached: true, stdio: "ignore" }).unref()
  } catch {}
}

function createTodos(ctx: Context) {
  const rpc = () => ctx.client.rpc(LinearTodosRpc)
  const options = () => ({ location: ctx.location })
  const [state, setState] = createSignal<State>()
  const [unreachable, setUnreachable] = createSignal(false)
  const [today, setToday] = createSignal(localDateString())
  const [frame, setFrame] = createSignal(0)
  // Tracks sessions viewed locally in this TUI so unread clears immediately while `session.viewed` propagates.
  const [viewedAt, setViewedAt] = createSignal<Record<string, number>>({})
  const [display, updateDisplay] = ctx.storage.store<DisplayPrefs>("display", {
    initial: {
      showSession: readBoolOption(ctx.options.showSession, DEFAULT_DISPLAY.showSession),
      showStatus: readBoolOption(ctx.options.showStatus, DEFAULT_DISPLAY.showStatus),
      showDueDate: readBoolOption(ctx.options.showDueDate, DEFAULT_DISPLAY.showDueDate),
    },
  })

  const toggleDisplay = (key: keyof DisplayPrefs) =>
    void updateDisplay((draft) => {
      draft[key] = !draft[key]
    })

  const openSettings = () =>
    ctx.ui.dialog.show(() => <SettingsMenu ctx={ctx} display={display} onToggle={toggleDisplay} />)

  const toast = (text: string, variant: "info" | "success" | "warning" | "error" = "info") =>
    ctx.ui.toast.show({ title: "Linear TODOs", message: text, variant })

  const syncSession = (sessionID: string) => {
    void ctx.data.session.sync(sessionID).catch(() => {})
    void ctx.data.session.permission.sync(sessionID).catch(() => {})
    void ctx.data.session.form.sync(sessionID).catch(() => {})
    // Also fetch child subagents so `ctx.data.session.family(sessionID)` reflects running children.
    void ctx.client.session
      .list({ parentID: sessionID, limit: 50 })
      .then((res) => {
        for (const child of res.data) {
          void ctx.data.session.sync(child.id).catch(() => {})
          void ctx.data.session.permission.sync(child.id).catch(() => {})
          void ctx.data.session.form.sync(child.id).catch(() => {})
        }
      })
      .catch(() => {})
  }

  let retry: ReturnType<typeof setTimeout> | undefined
  const load = async () => {
    clearTimeout(retry)
    try {
      const next = (await rpc().list({}, options())) as State
      setState(next)
      if (next.today) setToday(next.today)
      setUnreachable(false)
      for (const pin of next.items) {
        if (pin.sessionID) syncSession(pin.sessionID)
      }
    } catch {
      // The server part may still be loading; try again shortly.
      setUnreachable(true)
      retry = setTimeout(() => void load(), RETRY_MS)
    }
    setToday(localDateString())
  }

  const run = async (label: string, task: () => Promise<unknown>) => {
    try {
      await task()
    } catch (error) {
      toast(`${label}: ${message(error)}`, "error")
    }
    await load()
  }

  const complete = (pin: Pin) =>
    run(`Couldn't complete ${pin.identifier}`, async () => {
      const result = (await rpc().complete({ id: pin.id }, options())) as { state: string }
      toast(`${pin.identifier} moved to ${result.state}`, "success")
    })

  const unpin = (pin: Pin) => run(`Couldn't unpin ${pin.identifier}`, () => rpc().unpin({ id: pin.id }, options()))

  const openSession = (sessionID: string) => {
    setViewedAt((prev) => ({ ...prev, [sessionID]: Date.now() }))
    ctx.ui.router.navigate({ type: "session", sessionID })
  }

  const promptDueDate = async (identifier: string): Promise<string | undefined> => {
    let value = ""
    let problem: string | undefined
    while (true) {
      const entered = (
        await ctx.ui.dialog.prompt({
          title: `Due date for ${identifier}`,
          description: problem ?? 'This issue has no due date in Linear. Enter YYYY-MM-DD, "today", or "tomorrow".',
          placeholder: today(),
          value,
        })
      )?.trim()
      if (!entered) return undefined
      value = entered
      const parsed = parseDueDateInput(entered, today())
      if (parsed) return parsed
      problem = `Couldn't parse "${entered}". Enter YYYY-MM-DD, "today", or "tomorrow".`
    }
  }

  /**
   * Asks for an issue and pins it. If the issue has no due date in Linear, asks for a due date and sets it in Linear.
   * When Linear can't find the issue or it's closed, the dialog opens again with the reason and the text kept.
   */
  const promptPin = async () => {
    let value = ""
    let problem: string | undefined
    while (true) {
      const entered = (
        await ctx.ui.dialog.prompt({
          title: "Pin a Linear issue",
          description: problem ?? "Enter an issue ID such as ENG-123, or paste its Linear URL.",
          placeholder: "ENG-123",
          value,
        })
      )?.trim()
      if (!entered) return
      value = entered
      try {
        let result = (await rpc().pin({ reference: entered }, options())) as {
          status: string
          identifier?: string
          message: string
        }
        if (result.status === "missing_due_date") {
          const dueDate = await promptDueDate(result.identifier ?? entered)
          if (!dueDate) return
          result = (await rpc().pin({ reference: entered, dueDate }, options())) as {
            status: string
            identifier?: string
            message: string
          }
        }
        if (result.status === "pinned" || result.status === "already_pinned" || result.status === "updated") {
          toast(result.message, result.status === "already_pinned" ? "info" : "success")
          await load()
          return
        }
        problem = `${result.message}. Try another issue.`
      } catch (error) {
        problem = `${message(error)}. Try again.`
      }
    }
  }

  const refresh = () =>
    run("Couldn't refresh", async () => {
      const { closed } = (await rpc().refresh({}, options())) as { closed: string[] }
      if (!closed.length) toast("Up to date with Linear")
    })

  const promptKey = async () => {
    if (process.env.LINEAR_API_KEY?.trim()) {
      toast("LINEAR_API_KEY is set in the environment, so it's used instead of a saved key.", "warning")
      return
    }
    const value = (
      await ctx.ui.dialog.prompt({
        title: "Linear API key",
        description:
          "Create a personal API key under Linear › Settings › Security & access. It's saved in OpenCode's plugin storage on this machine.",
        placeholder: "lin_api_…",
      })
    )?.trim()
    if (!value) return
    await run("Couldn't save the key", async () => {
      const { name } = (await rpc().setKey({ apiKey: value }, options())) as { name: string }
      toast(`Connected as ${name}`, "success")
    })
  }

  const actions = (pin: Pin) =>
    ctx.ui.dialog.show(() => {
      const choices: readonly ActionItem[] = [
        ...(pin.sessionID ? [{ title: "Open session", value: "session" as const }] : []),
        ...BASE_ACTIONS,
      ]
      return (
        <ActionMenu
          ctx={ctx}
          title={`${pin.identifier} ${pin.title}`}
          actions={choices}
          onPick={(choice) => {
            ctx.ui.dialog.clear()
            if (choice === "session" && pin.sessionID) openSession(pin.sessionID)
            else if (choice === "done") void complete(pin)
            else if (choice === "unpin") void unpin(pin)
            else openUrl(pin.url)
          }}
        />
      )
    })

  /** Whether the currently open session (or one of its subagents) is linked to `pin`. */
  const isCurrentSession = (pin: Pin) => {
    const id = pin.sessionID
    if (!id) return false
    const route = ctx.ui.router.current()
    return route.type === "session" && (route.sessionID === id || ctx.data.session.root(route.sessionID) === id)
  }

  /** Reactive status of a pin's linked OpenCode session, or `undefined` if no session is linked. */
  const sessionState = (pin: Pin): SessionState | undefined => {
    const id = pin.sessionID
    if (!id) return undefined
    const viewing = isCurrentSession(pin)
    const family = ctx.data.session.family(id)
    const members = family.length ? family : [id]
    const info = ctx.data.session.get(id)
    const attention = members.some(
      (member) => (ctx.data.session.permission.list(member)?.length ?? 0) > 0 || (ctx.data.session.form.list(member)?.length ?? 0) > 0,
    )
    const running = members.some((member) => {
      if (ctx.data.session.status(member) === "running") return true
      const item = ctx.data.session.get(member)
      return item ? (item.time.busy ?? 0) > (item.time.idle ?? 0) : false
    })
    const localViewed = viewing ? Date.now() : (viewedAt()[id] ?? 0)
    const serverViewed = info?.time.viewed ?? 0
    return classifySession(
      {
        running,
        attention,
        outcome: info?.outcome,
        idleAt: info?.time.idle,
        viewedAt: Math.max(serverViewed, localViewed),
      },
      pin.sessionLinkedAt ?? 0,
    )
  }

  // Record when the user navigates to a linked session so unread clears immediately,
  // and keep it marked read while they stay inside it (e.g. if a run finishes while viewing).
  createEffect(() => {
    const route = ctx.ui.router.current()
    if (route.type !== "session") return
    const root = ctx.data.session.root(route.sessionID)
    const matched = (state()?.items ?? []).find((pin) => pin.sessionID === route.sessionID || pin.sessionID === root)
    if (!matched?.sessionID) return
    const info = ctx.data.session.get(matched.sessionID)
    const at = Math.max(Date.now(), info?.time.idle ?? 0)
    setViewedAt((prev) => ({ ...prev, [matched.sessionID!]: Math.max(prev[matched.sessionID!] ?? 0, at) }))
  })

  // Keep linked session info and child subagent state fresh as OpenCode events arrive.
  const isLinked = (sessionID: string) => {
    const root = ctx.data.session.root(sessionID)
    return (state()?.items ?? []).some((pin) => pin.sessionID === sessionID || pin.sessionID === root)
  }
  const stopSessionEvents = [
    ctx.data.on("session.created", (event) => {
      const parent = event.data.parentID
      if (parent && isLinked(parent)) {
        void ctx.data.session.sync(event.data.sessionID).catch(() => {})
      }
    }),
    ctx.data.on("session.execution.started", (event) => {
      if (isLinked(event.data.sessionID)) void ctx.data.session.sync(event.data.sessionID).catch(() => {})
    }),
    ctx.data.on("session.execution.succeeded", (event) => {
      if (isLinked(event.data.sessionID)) void ctx.data.session.sync(event.data.sessionID).catch(() => {})
    }),
    ctx.data.on("session.execution.failed", (event) => {
      if (isLinked(event.data.sessionID)) void ctx.data.session.sync(event.data.sessionID).catch(() => {})
    }),
    ctx.data.on("session.execution.interrupted", (event) => {
      if (isLinked(event.data.sessionID)) void ctx.data.session.sync(event.data.sessionID).catch(() => {})
    }),
    ctx.data.on("session.viewed", (event) => {
      if (isLinked(event.data.sessionID)) void ctx.data.session.sync(event.data.sessionID).catch(() => {})
    }),
  ]

  // Only tick the spinner interval while at least one linked session is working.
  let spinTimer: ReturnType<typeof setInterval> | undefined
  createEffect(() => {
    const anyWorking = (state()?.items ?? []).some((pin) => sessionState(pin) === "working")
    if (anyWorking && !spinTimer) {
      spinTimer = setInterval(() => setFrame((n) => (n + 1) % SPINNER.length), 100)
    } else if (!anyWorking && spinTimer) {
      clearInterval(spinTimer)
      spinTimer = undefined
    }
  })

  const stopEvents = rpc().events.on("changed", (event) => {
    const closed = (event.data as { closed?: string[] }).closed
    if (closed?.length) toast(`Unpinned: ${closed.join(", ")}`, "success")
    void load()
  })
  const clock = setInterval(() => setToday(localDateString()), 60_000)
  void load()

  const dispose = () => {
    stopEvents()
    for (const stop of stopSessionEvents) stop()
    clearInterval(clock)
    if (spinTimer) clearInterval(spinTimer)
    clearTimeout(retry)
  }

  return {
    state,
    unreachable,
    today,
    frame,
    display,
    isCurrentSession,
    sessionState,
    openSession,
    openSettings,
    load,
    refresh,
    promptKey,
    promptPin,
    actions,
    dispose,
  }
}

type Todos = ReturnType<typeof createTodos>

const BASE_ACTIONS = [
  { title: "Mark done", value: "done" },
  { title: "Unpin", value: "unpin" },
  { title: "Open in Linear", value: "open" },
] as const

type Action = "session" | (typeof BASE_ACTIONS)[number]["value"]
type ActionItem = { readonly title: string; readonly value: Action }

const DISPLAY_SETTINGS: ReadonlyArray<{ readonly key: keyof DisplayPrefs; readonly label: string; readonly description: string }> = [
  { key: "showSession", label: "Session link (ses→)", description: "Show clickable ses→ link on pins with a linked session" },
  { key: "showStatus", label: "Linear status", description: "Show the Linear workflow state on each pin" },
  { key: "showDueDate", label: "Due date", description: "Show overdue, due today, and upcoming dates" },
]

/** Toggle which details appear on pinned Linear TODO items. Persisted in TUI plugin storage. */
function SettingsMenu(props: { ctx: Context; display: DisplayPrefs; onToggle: (key: keyof DisplayPrefs) => void }) {
  const theme = props.ctx.theme
  const [selected, setSelected] = createSignal(0)
  const move = (step: number) => setSelected((index) => (index + step + DISPLAY_SETTINGS.length) % DISPLAY_SETTINGS.length)
  const toggleSelected = () => props.onToggle(DISPLAY_SETTINGS[selected()]!.key)

  props.ctx.keymap.layer(() => ({
    mode: "modal",
    priority: 10,
    commands: [
      { bind: "up", title: "Previous setting", group: "Linear TODOs", run: () => move(-1) },
      { bind: "down", title: "Next setting", group: "Linear TODOs", run: () => move(1) },
      { bind: "space", title: "Toggle setting", group: "Linear TODOs", run: toggleSelected },
      { bind: "return", title: "Toggle setting", group: "Linear TODOs", run: toggleSelected },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text flexShrink={1} fg={theme.text.base}>
          <b>Linear TODOs display settings</b>
        </text>
        <text flexShrink={0} fg={theme.text.muted} onMouseUp={() => props.ctx.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <box>
        <For each={DISPLAY_SETTINGS}>
          {(item, index) => {
            const active = () => index() === selected()
            const enabled = () => props.display[item.key]
            return (
              <box
                flexDirection="row"
                justifyContent="space-between"
                gap={2}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active() ? theme.background.action.primary.focused : RGBA.fromInts(0, 0, 0, 0)}
                onMouseOver={() => setSelected(index())}
                onMouseUp={() => props.onToggle(item.key)}
              >
                <text fg={active() ? theme.text.action.primary.focused : theme.text.base}>
                  {`${enabled() ? "[x]" : "[ ]"} ${item.label}`}
                </text>
                <text flexShrink={0} fg={active() ? theme.text.action.primary.focused : theme.text.muted}>
                  {enabled() ? "on" : "off"}
                </text>
              </box>
            )
          }}
        </For>
      </box>
      <text fg={theme.text.muted}>{DISPLAY_SETTINGS[selected()]!.description}</text>
    </box>
  )
}

/** What to do with one pin. A plain list: the built-in select dialog always adds a search field. */
function ActionMenu(props: { ctx: Context; title: string; actions: readonly ActionItem[]; onPick: (action: Action) => void }) {
  const theme = props.ctx.theme
  const [selected, setSelected] = createSignal(0)
  const move = (step: number) => setSelected((index) => (index + step + props.actions.length) % props.actions.length)

  props.ctx.keymap.layer(() => ({
    mode: "modal",
    priority: 10,
    commands: [
      { bind: "up", title: "Previous action", group: "Linear TODOs", run: () => move(-1) },
      { bind: "down", title: "Next action", group: "Linear TODOs", run: () => move(1) },
      { bind: "return", title: "Run action", group: "Linear TODOs", run: () => props.onPick(props.actions[selected()]!.value) },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text flexShrink={1} fg={theme.text.base}>
          <b>{props.title}</b>
        </text>
        <text flexShrink={0} fg={theme.text.muted} onMouseUp={() => props.ctx.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <box>
        <For each={props.actions}>
          {(action, index) => {
            const active = () => index() === selected()
            return (
              <box
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={active() ? theme.background.action.primary.focused : RGBA.fromInts(0, 0, 0, 0)}
                onMouseOver={() => setSelected(index())}
                onMouseUp={() => props.onPick(action.value)}
              >
                <text fg={active() ? theme.text.action.primary.focused : theme.text.base}>{action.title}</text>
              </box>
            )
          }}
        </For>
      </box>
    </box>
  )
}

/** The pinned list. `wide` lays each pin out on one line, for the home screen. */
function TodoList(props: { ctx: Context; todos: Todos; wide?: boolean }) {
  const { ctx, todos } = props
  const theme = ctx.theme
  const items = () => todos.state()?.items ?? []
  const configured = () => todos.state()?.configured ?? false
  const overdueCount = () => items().filter((pin) => isOverdue(pin, todos.today())).length

  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text>
          <span style={{ fg: theme.text.base }}>
            <b>Linear TODOs</b>
          </span>
          <Show when={configured() && todos.display.showDueDate && overdueCount()}>
            <span style={{ fg: URGENT }}>
              <b>{`  ${overdueCount()} overdue`}</b>
            </span>
          </Show>
        </text>
        <Show when={configured()}>
          <box flexDirection="row" gap={1} flexShrink={0}>
            <text fg={theme.text.muted} onMouseUp={() => todos.openSettings()}>
              ⚙
            </text>
            <text fg={theme.text.action.primary.base} onMouseUp={() => void todos.promptPin()}>
              <b>+</b>
            </text>
          </box>
        </Show>
      </box>
      <Show when={todos.state()} fallback={<text fg={theme.text.muted}>{todos.unreachable() ? "Waiting for the OpenCode server…" : "Loading…"}</text>}>
        <Show
          when={configured()}
          fallback={
            <text fg={theme.text.feedback.warning.base} onMouseUp={() => void todos.promptKey()}>
              Click to add a Linear API key.
            </text>
          }
        >
          <For each={items()}>
            {(pin) => {
              const due = () => dueStatus(pin, todos.today())
              const session = () => todos.sessionState(pin)
              const current = () => !props.wide && todos.isCurrentSession(pin)
              const showDue = () => todos.display.showDueDate && due() !== "none"
              const showStatus = () => todos.display.showStatus
              const showSessionLink = () => todos.display.showSession && Boolean(pin.sessionID)
              const showDetailRow = () => showDue() || showStatus() || showSessionLink()
              const sessionBadge = () => {
                switch (session()) {
                  case "working":
                    return (
                      <span style={{ fg: theme.text.action.primary.selected }}>
                        <b>{`${SPINNER[todos.frame()]} `}</b>
                      </span>
                    )
                  case "attention":
                    return (
                      <span style={{ fg: theme.text.feedback.warning.base }}>
                        <b>{"● "}</b>
                      </span>
                    )
                  case "unread":
                    return (
                      <span style={{ fg: theme.text.action.primary.selected }}>
                        <b>{"● "}</b>
                      </span>
                    )
                  case "error":
                    return (
                      <span style={{ fg: theme.text.feedback.error.base }}>
                        <b>{"● "}</b>
                      </span>
                    )
                  default:
                    return null
                }
              }
              const dueDetail = () => {
                if (!todos.display.showDueDate) return null
                switch (due()) {
                  case "overdue":
                    return (
                      <span style={{ fg: URGENT }}>
                        <b>⚠ OVERDUE</b>
                      </span>
                    )
                  case "today":
                    return (
                      <span style={{ fg: theme.text.feedback.warning.base }}>
                        <b>Due today</b>
                      </span>
                    )
                  case "upcoming":
                    return pin.dueDate ? <span style={{ fg: theme.text.muted }}>{formatDueDate(pin.dueDate, todos.today())}</span> : null
                  default:
                    return null
                }
              }
              const state = () => {
                if (!todos.display.showStatus) return null
                const style = stateStyle(pin)
                return <span style={{ fg: RGBA.fromHex(style.color) }}>{`${style.icon} ${pin.stateName}`}</span>
              }
              const detail = () => (
                <>
                  {dueDetail()}
                  <Show when={showDue() && showStatus()}>{" · "}</Show>
                  {state()}
                </>
              )
              const sessionLink = () => (
                <Show when={showSessionLink()}>
                  <text
                    flexShrink={0}
                    wrapMode="none"
                    fg={current() ? theme.text.action.primary.selected : theme.text.muted}
                    onMouseUp={(event) => {
                      event.stopPropagation()
                      if (pin.sessionID) todos.openSession(pin.sessionID)
                    }}
                  >
                    ses→
                  </text>
                </Show>
              )
              const id = () => (
                <span style={{ fg: current() ? theme.text.action.primary.selected : theme.text.muted }}>
                  <b>{pin.identifier}</b>
                </span>
              )
              return (
                <Show
                  when={props.wide}
                  fallback={
                    <box
                      marginTop={1}
                      border={current() ? ["left"] : undefined}
                      borderColor={current() ? theme.text.action.primary.selected : undefined}
                      paddingLeft={current() ? 1 : 0}
                      backgroundColor={current() ? theme.background.raised.base : RGBA.fromInts(0, 0, 0, 0)}
                      onMouseUp={() => void todos.actions(pin)}
                    >
                      <text fg={theme.text.base}>
                        {sessionBadge()}
                        {id()}
                        {` ${pin.title}`}
                      </text>
                      <Show when={showDetailRow()}>
                        <box flexDirection="row" justifyContent="space-between" gap={1}>
                          <text flexShrink={1} fg={theme.text.muted}>
                            {detail()}
                          </text>
                          {sessionLink()}
                        </box>
                      </Show>
                    </box>
                  }
                >
                  <box flexDirection="row" gap={2} onMouseUp={() => void todos.actions(pin)}>
                    <text flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" fg={theme.text.base}>
                      {sessionBadge()}
                      {id()}
                      {` ${pin.title}`}
                    </text>
                    <Show when={showDetailRow()}>
                      <box flexDirection="row" gap={1} flexShrink={0}>
                        <Show when={showDue() || showStatus()}>
                          <text flexShrink={0} wrapMode="none" fg={theme.text.muted}>
                            {detail()}
                          </text>
                        </Show>
                        {sessionLink()}
                      </box>
                    </Show>
                  </box>
                </Show>
              )
            }}
          </For>
          <Show when={items().length === 0}>
            <text fg={theme.text.muted}>Nothing pinned</text>
          </Show>
          <Show when={todos.state()?.problem}>
            {(problem) => (
              <text
                marginTop={props.wide ? 0 : 1}
                fg={theme.text.feedback.error.base}
                onMouseUp={() => (problem().auth ? void todos.promptKey() : void todos.refresh())}
              >
                {problem().text}
              </text>
            )}
          </Show>
        </Show>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "local.linear-pins.tui",
  setup(ctx) {
    const todos = createTodos(ctx)

    const sidebar = () => <TodoList ctx={ctx} todos={todos} />
    const removeSidebar = ctx.ui.slot(
      ctx.options.position === "top" ? { prepend: "sidebar.content", render: sidebar } : { append: "sidebar.content", render: sidebar },
    )

    const removeHome = ctx.ui.slot({
      before: "home.footer",
      render: () => (
        <box flexDirection="row" justifyContent="center" flexShrink={0} paddingBottom={1}>
          <box width={90} maxWidth="90%">
            <TodoList ctx={ctx} todos={todos} wide />
          </box>
        </box>
      ),
    })

    const removeCommands = ctx.ui.slot({
      append: "app",
      render: () => {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "local.linear-pins.pin",
              title: "Pin a Linear issue",
              description: "Pin a Linear issue to your TODOs by its ID or URL",
              group: "Linear",
              slash: { name: "pin-linear-todo" },
              run: () => void todos.promptPin(),
            },
            {
              id: "local.linear-pins.refresh",
              title: "Refresh Linear TODOs",
              group: "Linear",
              palette: true,
              run: () => void todos.refresh(),
            },
            {
              id: "local.linear-pins.settings",
              title: "Linear TODOs display settings",
              description: "Toggle session links, Linear status, and due dates on pinned TODOs",
              group: "Linear",
              palette: true,
              run: () => todos.openSettings(),
            },
            {
              id: "local.linear-pins.key",
              title: "Set Linear API key",
              group: "Linear",
              palette: true,
              run: () => void todos.promptKey(),
            },
          ],
        }))
        return null
      },
    })

    return () => {
      todos.dispose()
      removeSidebar()
      removeHome()
      removeCommands()
    }
  },
})
