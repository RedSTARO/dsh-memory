import schema from '@deepseek-ai/schemastery'
import { deviceInstalled, hasDevicePolicy, DEVICE_MODEL, DEVICE_URL } from './local-embeddings.js'

export const MODES = ['auto', 'manual', 'readonly', 'off']

// A single schema supplies defaults, constraints and live form metadata. The
// hard limits of the storage format and trust checks are not user preferences.
const flag = (initial, description) => schema.boolean().default(initial).description(description).volatile()
const number = (initial, min, max, description) => schema.natural().min(min).max(max).default(initial).description(description).volatile()
// Keep standalone loopback clients independent of the host's optional worker.
const loopback = { embeddingTimeoutMs: 3000, embeddingCandidates: 400, embeddingBatch: 24, embeddingSimilarity: 50, embeddingHits: 8 }
const preset = deviceInstalled
  ? { embeddingTimeoutMs: 4200, embeddingCandidates: 48, embeddingBatch: 8, embeddingSimilarity: 70, embeddingHits: 3 }
  : loopback

export const Config = schema.object({
  defaultMode: schema.union(MODES).default('auto').description('没有单独设置的工作区使用此模式。').volatile(),
  autoRecall: flag(true, '提问时自动注入相关记忆。关闭不影响主动搜索。'),
  autoLearn: flag(true, '在自动模式下用会话模型后台提炼和整理，产生额外模型请求。'),
  semanticRecall: flag(!hasDevicePolicy(), '用当前模型重排候选记忆，产生额外请求。'),
  maxEntries: number(200, 1, 500, '每个工作区和全局各自的记忆条数上限。降低上限不删除已有笔记。'),

  learnOnCompaction: flag(true, '压缩前记录符合条件的消息位置，在本轮成功后额外提炼。'),
  includeAssistant: flag(true, '将可见的助手回复作为提炼参考，证据始终只来自用户。'),
  learnConfidence: number(85, 85, 100, '后台提议的最低置信度（%），不得低于安全下限。'),
  verifyAll: flag(false, '对完整、高置信度的直接引文也请求独立复核。更正与概括始终复核。'),
  maxProposals: number(6, 1, 6, '每次提炼最多处理的候选笔记数。'),
  learnTimeoutMs: number(60000, 1000, 240000, '单个后台任务限时（毫秒）。'),
  catchUpMs: number(1500, 0, 10000, '提问时等待上轮学习的最长时间（毫秒），0 不等待。'),
  retryTransient: flag(true, '临时模型错误最多重试一次。'),
  maxPending: number(32, 1, 32, '每工作区最多同时登记的后台任务数。'),
  recoveryHours: number(24, 1, 24, '未完成任务的恢复期限（小时），仍须原提供商和模型。'),

  autoReview: flag(true, '达到轮次、时间或容量条件时自动整理重复项。'),
  reviewInterval: number(12, 1, 500, '多少个成功提炼的轮次后整理一次。'),
  reviewHours: number(24, 1, 720, '超过此时长后，在下次成功处理时整理（小时）。'),
  undoLimit: number(40, 1, 40, '每工作区保留的自动改动撤销记录条数。'),

  recallGlobal: flag(true, '允许自动召回全局笔记。关闭后仍可显式搜索。'),
  fallbackRecall: flag(true, '无直接命中时补充偏好和近期决定。置顶仍有效。'),
  maxRecall: number(5, 1, 12, '单次自动召回的最大条数。'),
  recallChars: number(1600, 800, 8000, '单次自动召回的最大 UTF-16 长度，含提示和元数据。'),
  modelCandidates: number(60, 1, 64, '重排或提炼时最多发送给模型的候选笔记数。'),
  recallTimeoutMs: number(4500, 100, 15000, '向量与重排的总等待时间（毫秒），超时使用本地结果。'),

  embeddingUrl: schema.string().default(deviceInstalled ? DEVICE_URL : '').description('本机回环 embeddings 地址，或已授权的 local://embeddinggemma-2。留空禁用。').volatile(),
  embeddingModel: schema.string().default(deviceInstalled ? DEVICE_MODEL : 'bge-m3').description('已在本机部署的向量模型名称。').volatile(),
  embeddingTimeoutMs: number(preset.embeddingTimeoutMs, 100, 15000, '向量阶段的最大等待时间（毫秒）。'),
  embeddingCandidates: number(preset.embeddingCandidates, 1, 500, '每次向量检索最多比较多少条笔记。'),
  embeddingBatch: number(preset.embeddingBatch, 1, 48, '本机服务每批最多接收的文本数。'),
  embeddingCache: number(512, 0, 1024, '内存中缓存的笔记向量数，0 禁用。'),
  embeddingSimilarity: number(preset.embeddingSimilarity, 0, 100, '最低余弦相似度（%）。'),
  embeddingHits: number(preset.embeddingHits, 1, 32, '单次向量检索最多返回的候选数。'),

  historySessions: number(12, 1, 50, '历史检索最多查阅的同工作区会话数。'),
  historyEvents: number(256, 16, 1024, '每个会话最多检查的末尾事件数。'),
  historyHits: number(6, 1, 20, '每次历史检索最多返回的片段数。'),
  historyChars: number(180, 164, 480, '每个历史片段的 UTF-16 长度上限。'),
  historyTimeoutMs: number(4000, 100, 15000, '历史检索限时（毫秒）。'),
})

// Cordis passes live Volatile<T> cells, not the original config document. Never
// re-parse cells or hold a disconnected copy after a Loader update.
export function snapshot(config) {
  return Object.fromEntries(Object.keys(Config.dict).map(key => {
    const field = config[key]
    return [key, typeof field?.get === 'function' ? field.get() : field ?? Config.dict[key].meta.default]
  }))
}

export function integer(config, key) {
  const value = config?.[key]
  const { min, max, default: fallback } = Config.dict[key].meta
  if (Number.isSafeInteger(value) && value >= min && value <= max) return value
  if (config?.embeddingUrl && config.embeddingUrl !== DEVICE_URL && Object.hasOwn(loopback, key)) return loopback[key]
  return fallback
}
