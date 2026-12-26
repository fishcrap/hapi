import { Hono } from 'hono'
import { MessageSessionChangedError, PeerTaskConflictError } from '../../store/messages'
import { MessagesQuerySchema, QueuedStateRequestSchema, SendMessageRequestSchema } from '@hapi/protocol'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './guards'
import { PEER_MESSAGE_LOCAL_ID_PREFIX } from '../../sync/messageService'
import { commandPayload, serializeHistoryPreview } from './historyPreview'

export function createMessagesRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/sessions/:id/messages', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const parsed = MessagesQuerySchema.safeParse(c.req.query())
        if (!parsed.success) {
            return c.json({ error: 'Invalid query', issues: parsed.error.flatten() }, 400)
        }

        const limit = parsed.data.limit ?? 50
        const before = parsed.data.beforeAt !== undefined && parsed.data.beforeSeq !== undefined
            ? { at: parsed.data.beforeAt, seq: parsed.data.beforeSeq }
            : null
        const after = parsed.data.afterAt !== undefined && parsed.data.afterSeq !== undefined
            ? { at: parsed.data.afterAt, seq: parsed.data.afterSeq }
            : null
        const until = parsed.data.untilAt !== undefined && parsed.data.untilSeq !== undefined
            ? { at: parsed.data.untilAt, seq: parsed.data.untilSeq }
            : null
        const windowVersion = !before && c.req.query('windowVersion') === '1'
            ? engine.getMessageWindowVersion(sessionId)
            : undefined
        const response = engine.getMessagesPage(sessionId, {
            limit,
            before,
            after,
            until,
            epoch: parsed.data.epoch ?? null
        })
        if (windowVersion) response.page.windowVersion = windowVersion
        const since = c.req.query('sinceWindowVersion')
        // Never certify a partial interval or a response spanning a reset.
        if (after && !until && windowVersion && since && since.length <= 96 && since !== windowVersion
            && response.page.direction === 'after' && !response.page.reset && !response.page.hasMore
            && response.page.epoch === parsed.data.epoch) {
            const updates = engine.getWindowUpdates(sessionId, since, windowVersion, response.messages)
            if (updates !== null) response.windowUpdates = updates
        }
        // Latest and live pages retain complete commands for active tools.
        if (before && c.req.query('historyPreview') === '1') {
            // Approval decisions must always see the actual command.
            const pending = new Set<string>()
            for (const [id, request] of Object.entries(sessionResult.session.agentState?.requests ?? {})) {
                pending.add(id)
                if (request.toolCallId) pending.add(request.toolCallId)
            }
            return c.body(serializeHistoryPreview(response, pending), 200, { 'Content-Type': 'application/json' })
        }
        return c.json(response)
    })

    app.get('/sessions/:id/messages/:messageId/command', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const session = requireSessionFromParam(c, engine)
        if (session instanceof Response) return session
        const payload = commandPayload(engine.getMessageContent(session.sessionId, c.req.param('messageId')))
        if (!payload) return c.json({ error: 'Command not found' }, 404)
        return c.json({ callId: payload.callId, key: payload.key, body: payload.body })
    })

    app.get('/sessions/:id/messages/:messageId/context', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        return c.json(engine.getMessageContext(sessionResult.sessionId, c.req.param('messageId')))
    })

    app.delete('/sessions/:id/messages/:messageId', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId
        const messageId = c.req.param('messageId')

        const result = await engine.cancelQueuedMessage(sessionId, messageId)
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/steer', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId
        const messageId = c.req.param('messageId')

        const result = await engine.steerQueuedMessage(sessionId, messageId)
        return c.json(result)
    })

    app.post('/sessions/:id/messages/:messageId/retry', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        return c.json(await engine.retryIndeterminateMessage(
            sessionResult.sessionId,
            c.req.param('messageId')
        ))
    })

    app.post('/sessions/:id/messages/queued-state', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const body = await c.req.json().catch(() => null)
        const parsed = QueuedStateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const localIds = [...new Set(parsed.data.localIds)]
        if (localIds.length === 0) {
            return c.json({ queuedLocalIds: [], indeterminateLocalIds: [], invokedLocalMessages: [] })
        }
        return c.json(engine.getQueuedState(sessionId, localIds))
    })

    app.post('/sessions/:id/messages', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const body = await c.req.json().catch(() => null)
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const sessionId = sessionResult.sessionId

        const parsed = SendMessageRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        // Require text or attachments
        if (!parsed.data.text && (!parsed.data.attachments || parsed.data.attachments.length === 0)) {
            return c.json({ error: 'Message requires text or attachments' }, 400)
        }

        // Receipt registration is a later, optional request. Record the
        // caller before a fast worker can consume and finish the steer.
        let peerCallerSessionId: string | undefined
        if (parsed.data.peerCallerSessionId) {
            if (!parsed.data.localId?.startsWith(PEER_MESSAGE_LOCAL_ID_PREFIX)) {
                return c.json({ error: 'A peer caller requires a peer message ID' }, 400)
            }
            const caller = engine.resolveSessionAccess(parsed.data.peerCallerSessionId, c.get('namespace'), { followRedirects: 'messages' })
            if (!caller.ok) return c.json({ error: 'Peer caller not found' }, 404)
            peerCallerSessionId = caller.sessionId
        }
        try {
            await engine.sendMessage(sessionId, {
                text: parsed.data.text,
                ...(peerCallerSessionId ? { peerCallerSessionId } : {}),
                localId: parsed.data.localId,
                attachments: parsed.data.attachments,
                sentFrom: 'webapp',
                scheduledAt: parsed.data.scheduledAt,
                deliveryMode: parsed.data.deliveryMode
            })
        } catch (error) {
            if (error instanceof MessageSessionChangedError) return c.json({ error: error.message, code: 'session_changed' }, 409)
            if (error instanceof PeerTaskConflictError) return c.json({ error: error.message, code: 'peer_task_conflict' }, 409)
            throw error
        }
        return c.json({ ok: true })
    })

    return app
}
