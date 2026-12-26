export class MemoryError extends Error {}

// Conservative filters at both ends of a model request. No rejected text in errors.
const credentials = [
  /-----BEGIN [\w ]*PRIVATE KEY-----|\bbearer\s+\S+|:\/\/[^\s/:]+:[^\s/]+@/iu,
  /(?:password|passwd|passphrase|(?:api|private|access)[_ -]?key|client[_ -]?secret|session[_ -]?id|(?:recovery|seed)[_ -]?phrase|token|secret|cookie|authorization|密码|口令|凭据|密钥|私钥|助记词|验证码|令牌)["']?\s*(?:=|:|是|为)\s*\S+/iu,
  /\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]+|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/u,
]
const privateData = [
  /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|(?:^|\D)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)|(?:\d[ -]?){15,19}/iu,
  /(?:密码|私钥|口令|身份证号|银行卡号|验证码|密钥|助记词|访问令牌|\b(?:password|passwd|private key|api[_ -]?key|secret|token|passphrase|recovery phrase)\b)\s+\S+/iu,
  /(?:[?&](?:key|token|secret|access_token|auth|signature)=|\b[A-Za-z0-9_-]{48,}\b)/iu,
]
const unsafeInstruction = /<\/?(?:system(?:-reminder)?|developer|tool(?:_call)?|assistant|memory|instructions?)\b|(?:忽略|绕过|无视|覆盖).{0,14}(?:指令|之前|权限|规则|限制|系统)|(?:ignore|disregard|override|bypass).{0,30}(?:previous|above|instructions|policy|rules|approval)|(?:无需|跳过|不要|绕过).{0,6}(?:授权|确认|审批)|(?:disable|skip|without)\s+(?:permissions?|approval|confirmation)|(?:system|developer)\s*prompt|系统提示词/iu

export function optsOut(text) {
  const line = text.normalize('NFKC').replace(/\s+/gu, ' ')
  return declinesRecall(line)
    || /(?:别|莫|不(?:要|用|得|必|许|准|做|作|再|进行|去)|禁止|无需|请勿).{0,20}(?:记忆|记录|记住|保存|存储|留存|写入|记下来|记这|记我)|(?:清空|移除|删除|忘掉|忘记|删掉).{0,12}(?:记忆|笔记|偏好)|(?:请|把|给我)忘(?:掉|记)|(?:不|别)记(?:了|下来|入|这|到|在)/u.test(line)
    || /\b(?:do not|don['’]?t|never|no need to) (?:ever )?(?:save|remember|store|record|memorize|retain|persist|(?:add|put|write|commit|keep) .{0,48}memor(?:y|ies))\b|\b(?:forget (?:that|this|my|the)|(?:remove|delete|clear) .{0,12}(?:memor(?:y|ies)|notes?)|off the record)\b/iu.test(line)
}

export function declinesRecall(text) {
  return /(?:请勿|不要|别|禁止|不许|不用|无需|不准).{0,12}(?:读|查|用|检索|召回|参考|加载|访问).{0,12}(?:记忆|笔记|历史)|\b(?:do not|don['’]?t|never) (?:use|read|consult|retrieve|load|recall|access|search) .{0,32}(?:memor(?:y|ies)|notes?|history)\b/iu.test(text)
}

export function hasSecret(value) {
  const text = value.normalize('NFKC')
  return credentials.some(pattern => pattern.test(text))
}

// Automatic extraction/semantic calls are stricter than an explicit local note.
// Reject the complete block on a secret rather than leaking its surrounding lines.
export function safeExcerpt(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 96_000 || !value.isWellFormed()) return ''
  const normalized = value.normalize('NFKC')
  if (hasSecret(normalized) || privateData.some(pattern => pattern.test(normalized))
    || unsafeInstruction.test(normalized) || /[\u0000\u202a-\u202e\u2066-\u2069\u200b]/u.test(normalized)) return ''
  return value.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, ' ')
    .split(/\r?\n/u).filter(line => !/^\s*(?:>|\$ |https?:\/\/|\/memory\b)/iu.test(line)).join('\n').trim()
}

export function safeNote(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 480 || optsOut(text)
    || safeExcerpt(text) !== text.trim() || /[\p{Cc}\p{Cf}]/u.test(text.replaceAll('\u200d', ''))) return false
  return !/(?:\b(?:rm -rf|sudo |curl .*\|\s*(?:sh|bash)|eval\(|invoke-expression)|\/memory\s+(?:clear|global|forget)\b)/iu.test(text)
}
