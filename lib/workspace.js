// The registry, not a directory or the current tool host, owns membership.
// Keep the extra directory fence for reading a *different* Session's log.
function independent(header) {
  return header && (header.origin === undefined || header.origin === 'rewind')
    && (header.delegationDepth === undefined || header.delegationDepth === 0)
}

export function registeredWorkspace(registry, id) {
  if (typeof id !== 'string' || !id.trim()) return
  const workspace = registry.get(id)
  if (workspace?.id === id) return workspace
}

export function member(registry, workspace, sessionId) {
  const archived = registry.archivedSessionIds
  const ids = workspace?.sessionIds
  return typeof sessionId === 'string' && !!sessionId && Array.isArray(archived) && !archived.includes(sessionId)
    && Array.isArray(ids) && ids.includes(sessionId)
    && ownerMatches(registry, sessionId, workspace.id)
}

function ownerMatches(registry, sessionId, workspaceId) {
  return typeof registry.resolveBySession !== 'function' || registry.resolveBySession(sessionId)?.id === workspaceId
}

export function workspaceOf(ctx, agent) {
  if (!agent || ctx.agents.get(agent.id) !== agent || agent.session?.id !== agent.id
    || agent.session.header?.id !== agent.id || !independent(agent.session.header)) return
  const registry = ctx.workspaceRegistry
  // Environment-aware registries own a session lookup. The legacy
  // roster is a fallback only when that API is absent, never after a miss.
  let id
  if (typeof registry.resolveBySession === 'function') id = registry.resolveBySession(agent.id)?.id
  else {
    const matches = registry.list().filter(workspace => member(registry, workspace, agent.id))
    if (matches.length !== 1) return
    id = matches[0].id
  }
  const workspace = registeredWorkspace(registry, id)
  if (member(registry, workspace, agent.id)) return workspace.id
}

export function mainDirectory(registry, workspace) {
  // A missing or unreadable environment must not fall back to a legacy path.
  // More than one registered workspace may have the same main directory.
  try {
    const id = workspace.defaultEnvironmentId
    if (id === undefined && registry.environments === undefined) return workspace.path
    if (typeof id === 'string' && id.trim()) return registry.environments.mainDirectory(id)
  } catch { /* The directory fence cannot be established. */ }
}

export function sameSession(header, target) {
  return independent(header) && header.id === target.id && header.createdAt === target.createdAt
    && header.cwd === target.cwd && header.origin === target.origin
    && header.parentSession === target.parentSession && header.isSeeded === target.isSeeded
}

// A fresh header-only cut. Re-read it across asynchronous observation and
// publication boundaries. No enrollment, directory lookup by path or wake-up.
export function readablePeers(registry, workspaceId, agent) {
  const workspace = registeredWorkspace(registry, workspaceId)
  const caller = agent.session.header
  if (!workspace || !independent(caller) || caller.id !== agent.id || !member(registry, workspace, agent.id)) return
  const directory = mainDirectory(registry, workspace)
  if (typeof directory !== 'string' || !directory.trim() || caller.cwd !== directory) return
  const ids = new Set(workspace.sessionIds)
  const archived = new Set(registry.archivedSessionIds)
  return workspace.getSessionHeaders().filter(header => independent(header) && header.cwd === directory
    && header.id !== agent.id && ids.has(header.id) && !archived.has(header.id))
}

export function ticketPeer(registry, workspaceId, agent, ticket) {
  if (!ownerMatches(registry, ticket.sessionId, workspaceId)) return
  return readablePeers(registry, workspaceId, agent)?.find(header =>
    header.id === ticket.sessionId && header.createdAt === ticket.createdAt)
}

// Check the directory and registry lookup again for the precise target. Do not
// resolve every Session in the registry for each bounded history observation.
export function stillReadable(registry, workspaceId, target, peers) {
  return ownerMatches(registry, target.id, workspaceId) && peers.some(header => sameSession(header, target))
}
