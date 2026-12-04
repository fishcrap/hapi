import { isObject } from '@hapi/protocol'
import type { SyncEvent } from '../sync/syncEngine'

type EventEnvelope = {
    type?: unknown
    data?: unknown
}

/** undefined = unrelated/malformed; null = this root's goal was cleared. */
export function extractCodexGoalStatus(message: unknown, rootThreadId?: string): string | null | undefined {
    if (!isObject(message) || (message.role !== undefined && message.role !== 'agent')) return undefined
    const body = isObject(message.content) ? message.content : message
    if (body.type !== 'codex' || !isObject(body.data)) return undefined
    const data = body.data
    if (data.type !== 'thread_goal_updated' && data.type !== 'thread_goal_cleared') return undefined
    const scope = isObject(data.scope) ? data.scope : null
    if (data.scope_role === 'child' || scope?.role === 'child') return undefined
    const goal = isObject(data.goal) ? data.goal : null
    const threadId = data.thread_id ?? data.threadId ?? goal?.threadId ?? scope?.threadId
    if (rootThreadId && threadId !== rootThreadId) return undefined
    if (data.type === 'thread_goal_cleared') return null
    return typeof goal?.status === 'string' ? goal.status : undefined
}

function extractEventEnvelope(message: unknown): EventEnvelope | null {
    if (!isObject(message)) {
        return null
    }

    if (message.type === 'event') {
        return message as EventEnvelope
    }

    const content = message.content
    if (!isObject(content) || content.type !== 'event') {
        return null
    }

    return content as EventEnvelope
}

export function extractMessageEventType(event: SyncEvent): string | null {
    if (event.type !== 'message-received') {
        return null
    }

    const message = event.message?.content
    const envelope = extractEventEnvelope(message)
    if (!envelope) {
        return null
    }

    const data = isObject(envelope.data) ? envelope.data : null
    const eventType = data?.type
    return typeof eventType === 'string' ? eventType : null
}
