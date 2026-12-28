// UserMessage is a transport role, not proof of authorship. DSH's source.kind
// identifies the producer; form describes context. Only native owner prompts
// may supply evidence. An absent principal is the Host's owner convention.
export const memorySource = 'dsh-memory'
const notices = new Set([
  'runtime-context', 'time-context', 'latest-reminder', 'agent-instructions',
  'skill-catalog', 'skill-invocation', 'model-selection', 'plan-mode', 'working-directory',
  'repeat-tool-reminder', 'compact-checkpoint',
])
const contextForms = new Set([undefined, 'catalog', 'instructions', 'snapshot', 'notice'])
const promptFields = new Set(['kind', 'principal', 'rpcId', 'clientTimeZone'])
const childFields = new Set(['kind', 'form', 'senderSessionId'])

function ownerSource(source) {
  return source && (source.principal === undefined || source.principal?.kind === 'owner')
}

export function inputKind(message, children = []) {
  const source = message?.source
  if (message?.role !== 'user' || !ownerSource(source)) return 'blocked'
  if (source.kind === 'user') {
    return source.form === undefined && Object.keys(source).every(key => promptFields.has(key)) ? 'owner' : 'blocked'
  }
  // A first-party continuable child is identified by this turn's catalog and
  // the complete public AgentMessageSource shape. Extended or unknown relays
  // do not inherit the exception, regardless of which plugin produced them.
  if (source.principal === undefined && source.senderSessionId && children.includes(source.senderSessionId)) {
    if (source.kind === 'agent-message' && source.form === 'relay'
      && Object.keys(source).every(key => childFields.has(key))) return 'child'
    if (source.kind === 'subagent-settled' && source.form === 'notice') return 'child'
  }
  if (source.kind === memorySource && source.form === 'notice') return 'context'
  if (notices.has(source.kind) && contextForms.has(source.form)) return 'context'
  return 'blocked'
}

export function modelReply(message) {
  return message?.role === 'assistant' && ownerSource(message.source)
    && message.source.kind === 'model' && message.source.form === undefined
}

export function originalAppend(event) {
  return event.surfaceOp === 'append' && event.sourceEventSeqs === undefined
}
