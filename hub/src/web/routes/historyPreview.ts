import { isObject } from '@hapi/protocol'
import type { MessagesResponse } from '@hapi/protocol/apiTypes'
import type { DecryptedMessage } from '@hapi/protocol/types'

// Only the web history viewer opts in. Keep exports, native clients and live
// delivery lossless, including tools that carry structured interaction data.
const PAGE_BYTES = 1536 * 1024
const LARGE_FIELD = 4096
const TEXT_FIELDS = ['command', 'stdout', 'stderr', 'output', 'aggregated_output', 'aggregatedOutput'] as const

export function commandPayload(content: unknown) {
    if (!isObject(content) || content.role !== 'agent' || !isObject(content.content)) return null
    const { type, data } = content.content
    if (type !== 'codex' || !isObject(data) || typeof data.callId !== 'string') return null
    const key = data.type === 'tool-call' && data.name === 'CodexBash' ? 'input'
        : data.type === 'tool-call-result' ? 'output' : null
    if (!key) return null
    const body = data[key]
    if (!isObject(body)) return null
    if (!TEXT_FIELDS.some(field => typeof body[field] === 'string' && body[field].length > LARGE_FIELD)) return null
    if (key === 'output' && body.type !== 'exec_command_end') return null
    return { data, key, body, callId: data.callId }
}

function preview(message: DecryptedMessage, pending: ReadonlySet<string>): DecryptedMessage {
    const content = message.content
    const payload = commandPayload(content)
    if (!payload || pending.has(payload.callId) || !isObject(content) || !isObject(content.content)) return message
    const { data, key, body } = payload
    const shorten = (value: unknown) => typeof value === 'string' && value.length > LARGE_FIELD
        ? value.slice(0, 256) + '…' : value
    const summary: Record<string, unknown> = { ...body, __hapiHistoryId: message.id }
    for (const field of TEXT_FIELDS) {
        if (typeof body[field] === 'string') summary[field] = shorten(body[field])
    }
    // Codex repeats the full command in its parsed actions.
    for (const field of ['command_actions', 'commandActions'] as const) {
        const actions = body[field]
        if (Array.isArray(actions)) {
            summary[field] = actions.map(action =>
                isObject(action) ? { ...action, command: shorten(action.command) } : action
            )
        }
    }
    return { ...message, content: { ...content, content: { ...content.content, data: { ...data, [key]: summary } } } }
}

// Reuse the encoded rows for the response after counting their UTF-8 bytes.
export function serializeHistoryPreview(response: MessagesResponse, pending: ReadonlySet<string> = new Set()): string {
    const { messages, page } = response
    if (page.direction !== 'before') return JSON.stringify(response)
    const rows: string[] = []
    let bytes = 0
    // Always deliver one row so even an oversized attachment makes progress.
    for (let i = messages.length - 1; i >= 0; i--) {
        const row = JSON.stringify(preview(messages[i], pending))
        bytes += Buffer.byteLength(row)
        if (bytes > PAGE_BYTES && rows.length) break
        rows.push(row)
        if (bytes >= PAGE_BYTES) break
    }
    const oldest = messages[messages.length - rows.length]
    const cursor = rows.length === messages.length ? page : {
        ...page, hasMore: true, nextBeforeAt: oldest.invokedAt ?? oldest.createdAt, nextBeforeSeq: oldest.seq
    }
    return `{"messages":[${rows.reverse().join(',')}],"page":${JSON.stringify(cursor)}}`
}
