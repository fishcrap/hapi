import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../../store'
import { SessionReceiptService } from '../../sync/sessionReceiptService'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createSessionReceiptRoutes } from './sessionReceipts'

function setup() {
    const store = new Store(':memory:')
    const sessions = new Map<string, { id: string; active: boolean; thinking: boolean }>()
    const receipts = new SessionReceiptService({
        store,
        getSession: (sessionId) => sessions.get(sessionId) ?? null,
        wake: async () => true,
        sendMessage: async (sessionId, payload) => {
            if (store.messages.lookupQueuedMessage(sessionId, payload.localId).status !== 'absent') return
            store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId)
        },
        setTimer: () => 0,
        clearTimer: () => undefined
    })
    // The engine's namespace-aware session lookup, as the real one answers for stored rows.
    const resolveSessionAccess = (id: string, namespace: string, opts?: { followRedirects?: boolean | 'messages' }) => {
        const redirect = opts?.followRedirects === 'messages'
            ? store.sessionRedirects.resolveForMessages(id, namespace) : store.sessionRedirects.resolve(id, namespace)
        const sessionId = !store.sessions.getSession(id) && opts?.followRedirects ? redirect ?? id : id
        const stored = store.sessions.getSession(sessionId)
        return stored && stored.namespace === namespace
            ? { ok: true as const, sessionId, session: { id: sessionId } }
            : { ok: false as const, reason: 'not-found' as const }
    }
    const engine = {
        sessionReceipts: receipts,
        getSession: (sessionId: string) => sessions.get(sessionId) ?? null,
        resolveSessionAccess
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'default')
        await next()
    })
    app.route('/api', createSessionReceiptRoutes(() => engine))
    return { app, store }
}

async function call(app: Hono<WebAppEnv>, method: 'GET' | 'POST', path: string, body?: unknown) {
    const res = await app.request(`http://localhost/api${path}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }
    })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
}

describe('session receipt routes', () => {
    it('registers on the worker holding a reserved task and deduplicates a retry by the new leader', async () => {
        const { app, store } = setup()
        for (const [id, metadata] of [
            ['leader', { supersededBySessionId: 'next' }], ['next', {}],
            ['worker', { opencodeClearOperation: { state: 'reserved', replacementSessionId: 'reserved' } }],
            ['reserved', {}], ['other', {}]
        ] as const) {
            store.sessions.getOrCreateSession(id, { path: '/tmp', ...metadata }, null, 'default', undefined, undefined, undefined, id)
        }
        store.messages.addMessage('reserved', {
            role: 'user', content: { type: 'text', text: 'question' }, meta: { peerCallerSessionId: 'leader' }
        }, 'ping-peer-q')
        const register = (parentSessionId: string) => call(app, 'POST', '/sessions/worker/receipts', {
            parentSessionId, taskLocalId: 'ping-peer-q', kind: 'turn_end'
        })
        expect(await call(app, 'GET', '/sessions/worker/peer-task?localId=ping-peer-q'))
            .toMatchObject({ status: 200, body: { sessionId: 'reserved' } })
        const locate = '/sessions/worker/peer-task?localId=ping-peer-q&parentSessionId='
        expect(await call(app, 'GET', locate + 'leader')).toMatchObject({
            status: 200,
            body: { sessionId: 'reserved', parentSessionId: 'next', messageId: store.messages.getMessageByLocalId('reserved', 'ping-peer-q')!.id }
        })
        expect(await call(app, 'GET', locate + 'other')).toMatchObject({ status: 409, body: { code: 'parent_mismatch' } })
        const first = await register('leader')
        expect(first).toMatchObject({ status: 201, body: { receipt: { childSessionId: 'reserved', parentSessionId: 'next' } } })
        expect(await register('next')).toEqual(first)
        expect((await register('other')).status).toBe(409)
        const [receipt] = store.sessionReceipts.listUnsettled()
        expect(store.sessionReceipts.listUnsettled()).toHaveLength(1)
        store.retireSession('next', 'default')
        store.sessions.getOrCreateSession('unrelated', { path: '/tmp' }, null, 'default', undefined, undefined, undefined, 'next')
        expect(store.sessionReceipts.get(receipt!.id)?.state).toBe('failed')
        expect(store.sessionReceipts.canDeliver(receipt!.id, 'next')).toBe(false)
    })

    it('does not look for a clear task in another namespace', async () => {
        const { app, store } = setup()
        for (const id of ['leader', 'worker', 'target']) {
            const meta = id === 'worker' ? { supersededBySessionId: 'target' } : {}
            store.sessions.getOrCreateSession(id, { path: '/tmp', ...meta }, null, id === 'target' ? 'other' : 'default',
                undefined, undefined, undefined, id)
        }
        store.messages.addMessage('target', { role: 'user' }, 'task')
        const result = await call(app, 'POST', '/sessions/worker/receipts', {
            parentSessionId: 'leader', taskLocalId: 'task', kind: 'turn_end'
        })
        expect(result).toMatchObject({ status: 404, body: { code: 'task_not_found' } })
    })

    it('finds a removed worker by its actual task, refusing ambiguous split histories', async () => {
        const { app, store } = setup()
        for (const id of ['history', 'current', 'leader']) {
            store.sessions.getOrCreateSession(id, { path: '/tmp' }, null, 'default', undefined, undefined, undefined, id)
        }
        store.sessionRedirects.record('worker', 'history', 'default', { messageTargetId: 'current' })
        for (const owner of ['history', 'current']) {
            for (const id of [owner, 'collision']) {
                store.messages.addMessage(owner, { role: 'user', content: { type: 'text', text: 'task' } }, id)
            }
        }
        const register = (taskLocalId: string) => call(app, 'POST', '/sessions/worker/receipts', {
            parentSessionId: 'leader', taskLocalId, kind: 'turn_end'
        })
        for (const id of ['history', 'current']) {
            expect(await register(id)).toMatchObject({ status: 201, body: { receipt: { childSessionId: id } } })
        }
        expect(await call(app, 'GET', '/sessions/worker/peer-task?localId=current'))
            .toMatchObject({ status: 200, body: { sessionId: 'current' } })
        expect(await call(app, 'GET', '/sessions/worker/peer-task?localId=collision'))
            .toMatchObject({ status: 409, body: { code: 'ambiguous_task' } })
        expect(await register('collision')).toMatchObject({ status: 409, body: { code: 'ambiguous_task' } })
        expect(store.sessionReceipts.listUnsettled()).toHaveLength(2)
    })

    it('registers a late receipt for the logical caller after both clear and native dedup', async () => {
        const { app, store } = setup()
        for (const id of ['history', 'current', 'worker']) {
            store.sessions.getOrCreateSession(id, { path: '/tmp' }, null, 'default', undefined, undefined, undefined, id)
        }
        store.sessionRedirects.record('old', 'history', 'default', { messageTargetId: 'current' })
        store.messages.addMessage('worker', {
            role: 'user', content: { type: 'text', text: 'question' }, meta: { peerCallerSessionId: 'old' }
        }, 'ping-peer-q')
        const body = { parentSessionId: 'old', taskLocalId: 'ping-peer-q', kind: 'turn_end' }
        const late = await call(app, 'POST', '/sessions/worker/receipts', body)
        expect(late).toMatchObject({ status: 201, body: { receipt: { parentSessionId: 'current' } } })
        const wrong = await call(app, 'POST', '/sessions/worker/receipts', { ...body, parentSessionId: 'history' })
        expect(wrong.status).toBe(409)
    })

    it('registers one receipt per message for a session the caller may reach', async () => {
        const { app, store } = setup()
        store.sessions.getOrCreateSession('home', { path: '/tmp', flavor: 'claude' }, null, 'default', undefined, undefined, undefined, 'home')
        store.sessions.getOrCreateSession('worker', { path: '/tmp', flavor: 'claude' }, null, 'default', undefined, undefined, undefined, 'worker')
        store.sessions.getOrCreateSession('tenant-worker', { path: '/tmp', flavor: 'claude' }, null, 'tenant', undefined, undefined, undefined, 'tenant-worker')
        store.sessions.getOrCreateSession('tenant-home', { path: '/tmp', flavor: 'claude' }, null, 'tenant', undefined, undefined, undefined, 'tenant-home')

        const body = { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' }
        // A registration answers a message the caller sent first; one that was never sent names nothing.
        expect(await call(app, 'POST', '/sessions/worker/receipts', body)).toMatchObject({ status: 404, body: { code: 'task_not_found' } })
        // The reply would be posted into the parent and would wake it: it has to be this namespace's session.
        expect(await call(app, 'POST', '/sessions/worker/receipts', { ...body, parentSessionId: 'tenant-home' })).toMatchObject({ status: 404, body: { code: 'parent_not_found' } })
        expect(store.sessionReceipts.listUnsettled()).toEqual([])

        store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        const first = await call(app, 'POST', '/sessions/worker/receipts', body)
        expect(first.status).toBe(201)
        expect(first.body.receipt).toMatchObject({ childSessionId: 'worker', parentSessionId: 'home', taskLocalId: 'task-1', state: 'pending' })
        // Asked for again, it is the same receipt: one per message.
        const again = await call(app, 'POST', '/sessions/worker/receipts', body)
        expect(again.status).toBe(201)
        expect((again.body.receipt as { id: string }).id).toBe((first.body.receipt as { id: string }).id)
        expect(store.sessionReceipts.listUnsettled()).toHaveLength(1)

        expect((await call(app, 'POST', '/sessions/worker/receipts', { ...body, kind: 'request' })).status).toBe(400)
        expect((await call(app, 'POST', '/sessions/worker/receipts', { parentSessionId: 'home', kind: 'turn_end' })).status).toBe(400)
        expect(await call(app, 'POST', '/sessions/worker/receipts', { ...body, parentSessionId: 'no-such-session' })).toMatchObject({ status: 404, body: { code: 'parent_not_found' } })
        expect(await call(app, 'POST', '/sessions/no-such-worker/receipts', body)).toMatchObject({ status: 404 })
        // Another namespace's session is not this caller's to register a receipt for, existing or not.
        expect(await call(app, 'POST', '/sessions/tenant-worker/receipts', body)).toMatchObject({ status: 404 })
    })

    it('rejects a receipt registered for someone else’s queued or consumed message', async () => {
        const { app, store } = setup()
        for (const id of ['home', 'other', 'worker']) {
            store.sessions.getOrCreateSession(id, { path: '/tmp', flavor: 'claude' }, null, 'default', undefined, undefined, undefined, id)
        }
        const taskLocalId = 'ping-peer-task'
        store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'task' }, meta: { peerCallerSessionId: 'home' } }, taskLocalId)
        const register = (parentSessionId: string) => call(app, 'POST', '/sessions/worker/receipts', { parentSessionId, taskLocalId, kind: 'turn_end' })
        expect(await register('other')).toMatchObject({ status: 409, body: { code: 'parent_mismatch' } })
        store.recordMessagesConsumed('worker', [taskLocalId], Date.now(), 'default', { steered: true })
        expect(await register('other')).toMatchObject({ status: 409 })
        expect(await register('home')).toMatchObject({ status: 201 })
    })

    it('answers a session that already has as many waiting as it may with 429', async () => {
        const { app, store } = setup()
        for (const id of ['home', 'a', 'b']) {
            store.sessions.getOrCreateSession(id, { path: '/tmp', flavor: 'claude' }, null, 'default', undefined, undefined, undefined, id)
        }
        for (const id of ['a', 'b']) store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        await call(app, 'POST', '/sessions/a/receipts', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        // At the limit: one more is refused, and the first is untouched.
        for (let i = 1; i < 50; i++) {
            store.messages.addMessage('a', { role: 'user', content: { type: 'text', text: 'the task' } }, `task-${i + 1}`)
            expect((await call(app, 'POST', '/sessions/a/receipts', { parentSessionId: 'home', taskLocalId: `task-${i + 1}`, kind: 'turn_end' })).status).toBe(201)
        }
        const oneTooMany = await call(app, 'POST', '/sessions/b/receipts', { parentSessionId: 'home', taskLocalId: 'task-1', kind: 'turn_end' })
        expect(oneTooMany.status).toBe(429)
        expect(oneTooMany.body.code).toBe('too_many_pending_receipts')
        expect(store.sessionReceipts.listUnsettled()).toHaveLength(50)
    })
})
