# OpenCode Linear TODOs

OpenCode plugin that keeps Linear issues pinned as your TODOs, with no limit on how many. They show under **Linear TODOs** in the session sidebar and on the home screen, and OpenCode manages them with tools.

- **Pin and unpin through OpenCode:** sessions get four Code Mode tools in the `linear_todos` namespace. Ask OpenCode something like "pin ENG-42 to my TODOs" or "what's on my TODOs?".
  - `list` lists the pins (sorted by due date), including due dates, overdue/due-today flags, and any linked OpenCode session ID and status.
  - `pin` pins issues by identifier (`ENG-123`) or URL. Every pinned issue must have a due date: pass `dueDate` (`YYYY-MM-DD`, `"today"`, or `"tomorrow"`) if the issue doesn't have one in Linear (passing `dueDate` on an issue that already has one updates it in Linear). Newly pinned issues are automatically set to **Urgent** priority in Linear. Optionally pass `sessionId` (or `"current"` for the calling session) to link a session bidirectionally (also creates an OpenCode session attachment in Linear). Unknown, closed, archived, deleted, and undated issues are refused.
  - `set_session` links, replaces, or clears (`null`) the OpenCode session associated with an already-pinned issue (at most one session per pin) and syncs the OpenCode session attachment on the Linear issue.
  - `unpin` unpins issues without changing their priority, due date, or state in Linear.
- **Pin from the TUI:** click **+** beside **Linear TODOs**, or run `/pin-linear-todo`, and enter an issue ID or URL. If the issue has no due date in Linear, a follow-up prompt asks for one (`YYYY-MM-DD`, `"today"`, or `"tomorrow"`) and saves it to Linear before pinning.
- **Linked session status:** pins linked to an OpenCode session show live status glyphs on the title line (keeping the detail line cleanly to due date + Linear state) — an animated spinner (`⠋`) while running, a warning dot (`●`) when waiting on a permission or question, an accent dot (`●`) after a run finishes until you view the session, and a red dot (`●`) on error. Linked pins also display a right-aligned `ses→` shortcut on the detail line that jumps directly into that OpenCode session when clicked. When the currently open TUI session is linked to a pin, that item is highlighted in the sidebar with a left accent border and accented issue ID (`ses→` also highlights). Deleting the session clears the link and its Linear attachment without unpinning the issue.
- **Act on a pin:** click a pin's `ses→` link to jump straight to its linked session, or click anywhere else on the pin in the sidebar or on the home screen to open its menu (open linked session, mark done, unpin, or open in Linear).
- **Display settings:** click **⚙** beside **Linear TODOs** (or run **Linear TODOs display settings** from the command palette) to toggle the `ses→` session link, Linear status, and due dates on or off (all enabled by default; persisted in TUI plugin storage).
- **Automatic removal:** every 60 seconds the server checks the pins against Linear. An issue is unpinned when it's completed, canceled, a duplicate, archived, deleted, or has its due date removed in Linear.
- **State & due dates:** pins are sorted by due date (earliest first). Each pin shows its Linear state in Linear's color (◌ backlog, ○ todo, ◐ in progress) alongside its due status: a bright red **⚠ OVERDUE** tag (counted in the header) once past due, a warning-colored **Due today**, or a muted upcoming date (**Due tomorrow**, **Due Dec 18**). The issue ID and title stay in normal styling.

The list lives in the OpenCode server's plugin storage, so every directory, session and open TUI shows the same list.

## API key

The plugin uses a Linear personal API key. The server reads `LINEAR_API_KEY` from its environment first. If that isn't set, clicking **Linear TODOs** asks for a key, checks it with Linear, and saves it in plugin storage on this machine. **Set Linear API key** in the command palette replaces the saved key. **Refresh Linear TODOs** syncs with Linear right away.

## Options

To set options, load the plugin with the object form instead of through the symlink below:

- `position` (TUI, in `cli.json`): `"top"` puts the section first in the sidebar. Defaults to the bottom.
- `showSession`, `showStatus`, `showDueDate` (TUI, in `cli.json`): booleans setting the initial visibility of the `ses→` link, Linear status, and due dates (all default to `true`; can also be toggled live from the **⚙** display settings menu).

## Files

- `index.ts`: the server part. It stores the pins, syncs them with Linear, and adds the tools.
- `rpc.ts`: the contract the TUI uses to read and change the list.
- `tui.tsx`: the sidebar and home screen views.
- `linear.ts`, `pins.ts`: the Linear client and the list logic, covered by `pins.test.ts`.

## Install

Symlink this directory into the global plugins directory:

```sh
ln -s /path/to/opencode-linear-pins ~/.config/opencode/plugins/linear-pins
```

OpenCode reloads the plugin when files change. Run `bun test` and `bun run check` after edits.
