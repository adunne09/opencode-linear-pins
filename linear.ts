const ENDPOINT = "https://api.linear.app/graphql"

export const CLOSED_STATE_TYPES = ["completed", "canceled", "duplicate"] as const

export type Issue = {
  id: string
  identifier: string
  title: string
  url: string
  priority?: number
  dueDate?: string | null
  state: { name: string; type: string; color: string }
  team: { id: string; key: string }
  assignee?: { id: string; name: string } | null
  archivedAt?: string | null
  trashed?: boolean | null
}

export type Attachment = {
  id: string
  title: string
  subtitle?: string | null
  url: string
  metadata?: Record<string, unknown> | null
}

export class LinearError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "not_found" | "network" | "api",
  ) {
    super(message)
  }
}

const ISSUE_FIELDS = `
  id identifier title url priority dueDate archivedAt trashed
  state { name type color }
  team { id key }
  assignee { id name }
`

const OPEN = `{ state: { type: { nin: ${JSON.stringify(CLOSED_STATE_TYPES)} } } }`

export function createLinear(apiKey: string, fetcher: typeof fetch = fetch) {
  const request = async <T>(query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> => {
    let response: Response
    try {
      response = await fetcher(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: apiKey },
        body: JSON.stringify({ query, variables }),
        signal,
      })
    } catch (cause) {
      if (signal?.aborted) throw cause
      throw new LinearError(`Couldn't reach Linear: ${cause instanceof Error ? cause.message : String(cause)}`, "network")
    }
    const body = (await response.json().catch(() => undefined)) as
      | { data?: T; errors?: { message: string; extensions?: { code?: string; type?: string } }[] }
      | undefined
    const error = body?.errors?.[0]
    if (response.status === 401 || error?.extensions?.code === "AUTHENTICATION_ERROR" || error?.extensions?.type === "authentication error") {
      throw new LinearError("Linear rejected the API key", "auth")
    }
    if (error) {
      throw new LinearError(error.message, error.message.startsWith("Entity not found") ? "not_found" : "api")
    }
    if (!response.ok || !body?.data) throw new LinearError(`Linear returned HTTP ${response.status}`, "api")
    return body.data
  }

  return {
    async viewer(signal?: AbortSignal) {
      const data = await request<{ viewer: { id: string; name: string } }>(`query { viewer { id name } }`, {}, signal)
      return data.viewer
    },

    /** Open issues assigned to the viewer, most recently updated first. */
    async mine(signal?: AbortSignal) {
      const data = await request<{ viewer: { assignedIssues: { nodes: Issue[] } } }>(
        `query { viewer { assignedIssues(first: 30, orderBy: updatedAt, filter: ${OPEN}) { nodes { ${ISSUE_FIELDS} } } } }`,
        {},
        signal,
      )
      return data.viewer.assignedIssues.nodes
    },

    /** Open issues across the workspace that match the text or identifier. */
    async search(term: string, signal?: AbortSignal) {
      const data = await request<{ searchIssues: { nodes: Issue[] } }>(
        `query ($term: String!) { searchIssues(term: $term, first: 30, filter: ${OPEN}) { nodes { ${ISSUE_FIELDS} } } }`,
        { term },
        signal,
      )
      return data.searchIssues.nodes
    },

    /** One issue by ID, identifier (ENG-123) or URL, or null when Linear can't find it. */
    async get(reference: string, signal?: AbortSignal) {
      try {
        const data = await request<{ issue: Issue }>(
          `query ($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`,
          { id: parseReference(reference) },
          signal,
        )
        return data.issue
      } catch (error) {
        if (error instanceof LinearError && error.kind === "not_found") return null
        throw error
      }
    },

    /** The current state of each issue, keyed by ID. Issues that no longer exist map to null. */
    async lookup(ids: readonly string[], signal?: AbortSignal) {
      const result = new Map<string, Issue | null>()
      if (ids.length === 0) return result
      const data = await request<{ issues: { nodes: Issue[] } }>(
        `query ($ids: [ID!]) { issues(first: 50, includeArchived: true, filter: { id: { in: $ids } }) { nodes { ${ISSUE_FIELDS} } } }`,
        { ids },
        signal,
      )
      for (const issue of data.issues.nodes) result.set(issue.id, issue)
      // The list filter can leave out trashed issues, so ask for each missing one directly.
      for (const id of ids) {
        if (result.has(id)) continue
        try {
          const single = await request<{ issue: Issue }>(`query ($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id }, signal)
          result.set(id, single.issue)
        } catch (error) {
          if (error instanceof LinearError && error.kind === "not_found") result.set(id, null)
          else throw error
        }
      }
      return result
    },

    /** Updates fields on an issue (e.g. `priority`, `dueDate`) and returns the updated issue. */
    async update(id: string, input: { priority?: number; dueDate?: string | null }, signal?: AbortSignal) {
      const updated = await request<{ issueUpdate: { success: boolean; issue: Issue } }>(
        `mutation ($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
        { id, input },
        signal,
      )
      if (!updated.issueUpdate.success) throw new LinearError("Linear didn't update the issue", "api")
      return updated.issueUpdate.issue
    },

    /**
     * Syncs an OpenCode session attachment on the issue so the link is bidirectional.
     * Passing `session` creates/replaces the OpenCode attachment; passing `null` removes any OpenCode attachment.
     */
    async syncSessionAttachment(
      issueId: string,
      session: { id: string; title?: string } | null,
      signal?: AbortSignal,
    ) {
      const existing = await request<{ issue: { attachments: { nodes: Attachment[] } } }>(
        `query ($id: String!) { issue(id: $id) { attachments { nodes { id title subtitle url metadata } } } }`,
        { id: issueId },
        signal,
      )
      const ours = existing.issue.attachments.nodes.filter(
        (att) => att.url.startsWith("opencode://session/") || Boolean(att.metadata && "opencodeSessionId" in att.metadata),
      )
      const targetUrl = session ? `opencode://session/${session.id}` : undefined
      // Remove any outdated OpenCode attachments (or all of them when unlinking).
      for (const att of ours) {
        if (targetUrl && att.url === targetUrl) continue
        await request<{ attachmentDelete: { success: boolean } }>(
          `mutation ($id: String!) { attachmentDelete(id: $id) { success } }`,
          { id: att.id },
          signal,
        )
      }
      if (!session || !targetUrl) return
      const title = session.title?.trim() ? `OpenCode: ${session.title.trim()}` : `OpenCode session ${session.id}`
      const subtitle = session.id
      const metadata = { opencodeSessionId: session.id }
      const matching = ours.find((att) => att.url === targetUrl)
      if (matching) {
        if (matching.title === title && matching.subtitle === subtitle && matching.metadata?.opencodeSessionId === session.id) return
        await request<{ attachmentUpdate: { success: boolean } }>(
          `mutation ($id: String!, $input: AttachmentUpdateInput!) { attachmentUpdate(id: $id, input: $input) { success } }`,
          { id: matching.id, input: { title, subtitle, metadata } },
          signal,
        )
        return
      }
      await request<{ attachmentCreate: { success: boolean } }>(
        `mutation ($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }`,
        { input: { issueId, title, subtitle, url: targetUrl, metadata } },
        signal,
      )
    },

    /** Moves the issue to its team's first completed state and returns the updated issue. */
    async complete(id: string, signal?: AbortSignal) {
      const data = await request<{ issue: { team: { states: { nodes: { id: string; name: string; position: number }[] } } } }>(
        `query ($id: String!) { issue(id: $id) { team { states(filter: { type: { eq: "completed" } }) { nodes { id name position } } } } }`,
        { id },
        signal,
      )
      const state = data.issue.team.states.nodes.toSorted((a, b) => a.position - b.position)[0]
      if (!state) throw new LinearError("This issue's team has no completed state", "api")
      const updated = await request<{ issueUpdate: { success: boolean; issue: Issue } }>(
        `mutation ($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success issue { ${ISSUE_FIELDS} } } }`,
        { id, stateId: state.id },
        signal,
      )
      if (!updated.issueUpdate.success) throw new LinearError("Linear didn't update the issue", "api")
      return updated.issueUpdate.issue
    },
  }
}

export type Linear = ReturnType<typeof createLinear>

/** Turns an issue URL into its identifier; IDs and identifiers pass through. */
export function parseReference(reference: string) {
  const trimmed = reference.trim()
  const candidate = /linear\.app\/[^/]+\/issue\/([A-Za-z0-9]+-\d+)/.exec(trimmed)?.[1] ?? trimmed
  return /^[A-Za-z0-9]+-\d+$/.test(candidate) ? candidate.toUpperCase() : trimmed
}

/** Why a pinned issue should leave the list, or undefined while it's still open. */
export function closedReason(issue: Issue | null): string | undefined {
  if (issue === null) return "deleted"
  if (issue.trashed) return "deleted"
  if (issue.archivedAt) return "archived"
  if ((CLOSED_STATE_TYPES as readonly string[]).includes(issue.state.type)) return issue.state.name
  return undefined
}
