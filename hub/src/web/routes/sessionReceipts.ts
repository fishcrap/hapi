import { Hono, type Context } from 'hono'
import { RegisterSessionReceiptRequestSchema } from '@hapi/protocol'
import { SessionReceiptLimitError, SessionReceiptParentError } from '../../sync/sessionReceiptService'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSyncEngine } from './guards'

/**
 * Session receipts: what `ping_peer` and `spawn_peer` ask for when the reply
 * is to be awaited on the hub. The caller names the session it messaged, the
 * session the reply goes to, and the message it answers; each is checked
 * against the caller's namespace before a row is made of them.
 */
export function createSessionReceiptRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    function resolveTask(c: Context<WebAppEnv>, ready: SyncEngine, taskLocalId: string) {
        const id = c.req.param('id')!
        const namespace = c.get('namespace')
        const worker = ready.resolveSessionAccess(id, namespace, { followRedirects: 'messages' })
        const history = worker.ok && worker.sessionId === id
            ? worker : ready.resolveSessionAccess(id, namespace, { followRedirects: true })
        if (!worker.ok && !history.ok) {
            if (worker.reason === 'access-denied' || history.reason === 'access-denied') {
                return c.json({ error: 'Session access denied' }, 403)
            }
            return c.json({ error: 'Session not found' }, 404)
        }
        const matches = new Set<string>()
        for (const reference of new Set([worker, history])) {
            if (!reference.ok) continue
            for (const sid of ready.sessionReceipts.taskSessions(reference.sessionId, taskLocalId)) matches.add(sid)
        }
        if (matches.size > 1) return c.json({ error: 'Task exists in multiple sessions', code: 'ambiguous_task' }, 409)
        const [target] = matches
        return target ?? c.json({ error: 'No such message in that session', code: 'task_not_found' }, 404)
    }

    // A caller watching from the CLI needs the same binding as a Hub receipt.
    // The original session can still own native history, or be gone altogether.
    app.get('/sessions/:id/peer-task', c => {
        const ready = requireSyncEngine(c, getSyncEngine)
        if (ready instanceof Response) return ready
        const key = c.req.query('localId')
        if (!key) return c.json({ error: 'Missing task id' }, 400)
        const target = resolveTask(c, ready, key)
        if (typeof target !== 'string') return target
        const requested = c.req.query('parentSessionId')
        if (!requested) return c.json({ sessionId: target })
        const parent = ready.resolveSessionAccess(requested, c.get('namespace'), { followRedirects: 'messages' })
        if (!parent.ok) return c.json({ error: 'Session not found', code: 'parent_not_found' }, 404)
        try {
            const { parentSessionId, messageId } = ready.sessionReceipts.taskOwner(target, key, parent.sessionId)
            return c.json({ sessionId: target, parentSessionId, messageId })
        } catch (error) {
            if (error instanceof SessionReceiptParentError) return c.json({ error: error.message, code: error.code }, 409)
            throw error
        }
    })

    app.post('/sessions/:id/receipts', async (c) => {
        const ready = requireSyncEngine(c, getSyncEngine)
        if (ready instanceof Response) return ready
        const parsed = RegisterSessionReceiptRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const parent = ready.resolveSessionAccess(parsed.data.parentSessionId, c.get('namespace'), { followRedirects: 'messages' })
        if (!parent.ok) return c.json({ error: 'Session not found', code: 'parent_not_found' }, 404)
        const taskSession = resolveTask(c, ready, parsed.data.taskLocalId)
        if (typeof taskSession !== 'string') return taskSession
        try {
            const receipt = ready.sessionReceipts.register(taskSession, { ...parsed.data, parentSessionId: parent.sessionId })
            c.status(201)
            return c.json({ receipt })
        } catch (error) {
            if (error instanceof SessionReceiptParentError) {
                return c.json({ error: error.message, code: error.code }, 409)
            }
            if (error instanceof SessionReceiptLimitError) {
                return c.json({ error: error.message, code: error.code }, 429)
            }
            throw error
        }
    })

    return app
}
