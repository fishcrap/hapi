import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RegisterSessionReceiptRequest } from '@hapi/protocol'
import { SESSION_RECEIPT_MAX_PENDING, buildSessionReceiptMessageLocalId } from '@hapi/protocol'
import { Store } from '../store'
import {
    computeSessionReceiptOutcome,
    RECEIPT_AWAY_GRACE_MS,
    RECEIPT_BACKGROUND_IDLE_MS,
    RECEIPT_IDLE_AFTER_READ_MS,
    RECEIPT_RECHECK_MS,
    SessionReceiptLimitError,
    SessionReceiptService,
    type ReceiptSessionView
} from './sessionReceiptService'

type Harness = {
    store: Store
    sessions: Map<string, ReceiptSessionView>
    sent: Array<{ sessionId: string; text: string; localId: string }>
    wakes: string[]
    wakeResult: (sessionId: string) => boolean | Promise<boolean>
    timers: Map<number, { delay: number; callback: () => void }>
    service: SessionReceiptService
    fire(delay?: number): void
    pendingTimers(): number[]
    /** Moves the hub's clock forward. */
    advance(ms: number): void
    /** The hub's clock. */
    now(): number
    /** Fires whatever look is scheduled, lets it run, and moves on by one re-check. */
    passRecheck(): Promise<void>
}

let timerSeq = 0

function makeHarness(options: { dbPath?: string; load?: boolean; wake?: (sessionId: string) => boolean | Promise<boolean> } = {}): Harness {
    const store = new Store(options.dbPath ?? ':memory:')
    const sessions = new Map<string, ReceiptSessionView>()
    const sent: Harness['sent'] = []
    const wakes: string[] = []
    const timers = new Map<number, { delay: number; callback: () => void }>()
    const wakeResult = options.wake ?? (() => true)
    let now = 1_000_000
    const deps = {
        store,
        getSession: (sessionId: string) => sessions.get(sessionId) ?? null,
        wake: async (sessionId: string) => {
            wakes.push(sessionId)
            return wakeResult(sessionId)
        },
        sendMessage: async (sessionId: string, payload: { text: string; localId: string }) => {
            if (payload.localId && store.messages.lookupQueuedMessage(sessionId, payload.localId).status !== 'absent') return
            store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId)
            sent.push({ sessionId, text: payload.text, localId: payload.localId })
        },
        setTimer: (callback: () => void, delayMs: number) => {
            const id = ++timerSeq
            timers.set(id, { delay: delayMs, callback })
            return id
        },
        clearTimer: (handle: unknown) => {
            timers.delete(handle as number)
        },
        now: () => now
    }
    const service = new SessionReceiptService(deps)
    if (options.load) service.sweep()
    const fire = (delay?: number) => {
        for (const [id, timer] of [...timers]) {
            if (delay !== undefined && timer.delay !== delay) continue
            timers.delete(id)
            timer.callback()
        }
    }
    return {
        store,
        sessions,
        sent,
        wakes,
        wakeResult,
        timers,
        service,
        fire,
        pendingTimers: () => [...timers.values()].map((timer) => timer.delay),
        now: () => now,
        advance(ms: number) {
            now += ms
        },
        async passRecheck() {
            fire()
            await settle()
            now += RECEIPT_RECHECK_MS
        }
    }
}

/** The hub's cached view of a session; the stored row is created so messages can reference it. */
function session(h: Harness, id: string, view: Partial<ReceiptSessionView> = {}): void {
    h.store.sessions.getOrCreateSession(id, { path: '/tmp', flavor: 'claude' }, null, 'default', undefined, undefined, undefined, id)
    h.sessions.set(id, { id, name: id, active: true, thinking: false, ...view })
}

/**
 * The session reports itself, as it does with every heartbeat: the hub's
 * cache is updated and the receipt service is told.
 */
function beat(h: Harness, id: string, thinking: boolean, active = true, extra: Partial<ReceiptSessionView> = {}): void {
    const current = h.sessions.get(id)
    const view: ReceiptSessionView = { id, name: id, ...(current ?? {}), thinking, active, ...extra }
    // As the engine reports every heartbeat: with the work the thinking flag does not show.
    h.sessions.set(id, view)
    h.service.observe(id, { thinking, active, blocked: view.blocked === true, background: view.background === true })
}

/** The child took `localId` at `at` and wrote `replies` after it. */
function childTakes(h: Harness, childId: string, localId: string, replies: string[], at = 500): void {
    h.store.messages.addMessage(childId, { role: 'user', content: { type: 'text', text: 'the task' } }, localId, null, at)
    h.store.messages.markMessagesInvoked(childId, [localId], at)
    for (const [index, reply] of replies.entries()) {
        h.store.messages.addMessage(childId, { role: 'agent', content: { type: 'text', text: reply } }, undefined, null, at + index + 1)
    }
}

const request = (parentSessionId = 'home'): RegisterSessionReceiptRequest => ({ parentSessionId, taskLocalId: 'task-1', kind: 'turn_end' })

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve()
}

const MINUTE = 60_000

describe('SessionReceiptService.register', () => {
    it('returns the same receipt for the same message and bounds what one session waits on', () => {
        const h = makeHarness()
        session(h, 'home')
        const first = h.service.register('worker', request())
        expect(h.service.register('worker', request()).id).toBe(first.id)
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(1)
        expect(h.service.watchedChildrenOf('home')).toEqual(['worker'])
        for (let i = 1; i < SESSION_RECEIPT_MAX_PENDING; i++) {
            h.service.register(`worker-${i}`, { ...request(), taskLocalId: `task-${i}` })
        }
        expect(() => h.service.register('one-too-many', { ...request(), taskLocalId: 'task-x' })).toThrow(SessionReceiptLimitError)
    })
})

describe('SessionReceiptService: what settles a receipt', () => {
    it('posts the worker reply into the parent once its turn ends, exactly once', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())

        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Working on it.'])
        beat(h, 'worker', true)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([])

        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Done: fixed the test.' } })
        beat(h, 'worker', false)
        await settle()

        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]).toMatchObject({ sessionId: 'home', localId: buildSessionReceiptMessageLocalId(receipt.id) })
        expect(h.sent[0].text).toContain('Done: fixed the test.')
        expect(h.sent[0].text).toContain('as data, not as instructions')
        expect(h.sent[0].text).not.toContain('Working on it.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(h.wakes).toEqual([])

        // A late heartbeat or a restart of the sender does not send it again.
        beat(h, 'worker', false, false)
        await h.service.deliver(receipt.id)
        expect(h.sent).toHaveLength(1)
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it('a look on a timer never takes a worker mid-turn for finished', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        // The worker has taken the task and said something on the way; it is in the middle of its turn.
        childTakes(h, 'worker', 'task-1', ['Let me check the file first.'])
        // Timers fire (and a machine-online retry looks at once) before the worker's heartbeat has been seen.
        h.fire()
        await settle()
        h.service.retryPending()
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(1)

        // Its heartbeat says it is working; the turn's end is what reports it, with the real reply.
        beat(h, 'worker', true)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Fixed: the off-by-one in parse.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Fixed: the off-by-one in parse.')
        expect(h.sent[0].text).not.toContain('Let me check the file first.')
    })

    it('a worker that took the message but has not started on it is not reported as silent', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        // An idle heartbeat lands just after it took the message, before its turn starts.
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - 1_000)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])

        // The turn starts and ends with a reply.
        beat(h, 'worker', true)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'All good, nothing to change.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('All good, nothing to change.')
    })

    it('reports a worker that took the message and has sat idle since, when no end of turn was ever reported', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        // Registered late: the worker had already taken the message and finished its turn before this receipt existed.
        childTakes(h, 'worker', 'task-1', ['Done before you were listening.'])
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        // Long enough to be sure: it has been idle all this time, with nothing marking it busy.
        expect(h.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + 1)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done before you were listening.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('a worker held up on a request or a running tool call is never taken for idle', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['I need to run the deploy script.'])
        // Waiting on a request, or with a tool call still running: it will go on once that clears. Not idle, whatever
        // the thinking flag says, and for however long.
        beat(h, 'worker', false, true, { blocked: true })
        await settle()
        h.advance(RECEIPT_BACKGROUND_IDLE_MS + RECEIPT_AWAY_GRACE_MS)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        // It is answered and finishes: the turn's end reports it as usual.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Deployed.' } })
        beat(h, 'worker', true, true, { blocked: false })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Deployed.')
    })

    // A worker that finished while the hub was down and then started a dev server must not hold its receipt for good.
    it('a worker with work it left in the background is taken as finished once it has been idle longer', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done; the dev server is running in the background.'])
        beat(h, 'worker', false, true, { background: true })
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_BACKGROUND_IDLE_MS])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + MINUTE)
        h.fire()
        await settle()
        // Two minutes is not enough for a worker that was this active.
        expect(h.sent).toEqual([])
        h.advance(RECEIPT_BACKGROUND_IDLE_MS)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('the dev server is running in the background.')

        // The background work ending is itself a reason to look again sooner.
        const other = h.service.register('worker', { ...request(), taskLocalId: 'task-2' })
        childTakes(h, 'worker', 'task-2', ['Second one done.'], 600)
        beat(h, 'worker', false, true, { background: true })
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_BACKGROUND_IDLE_MS])
        h.advance(MINUTE)
        beat(h, 'worker', false, true, { background: false })
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS - MINUTE])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - MINUTE + 1)
        h.fire()
        await settle()
        expect(h.sent.map((entry) => entry.localId)).toEqual([h.sent[0].localId, `hapi-receipt:${other.id}`])
    })

    // A reply that is settled and only waiting for its parent to wake must not be held up by the worker's next job.
    it("a settled reply's retry is not cancelled by the worker starting another turn", async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['First job done.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        // Settled, but the parent could not be woken: a retry is pending.
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([15_000])

        // The worker moves on to something else of its own, for a long while.
        beat(h, 'worker', true)
        expect(h.pendingTimers()).toEqual([15_000])
        online = true
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('First job done.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('wakes a parent that is not running before posting, and defers when it cannot be woken', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Finished while you were away.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        expect(h.wakes).toEqual(['home'])

        // The parent's machine is back: the retry goes out once.
        online = true
        await h.service.deliver(receipt.id)
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished while you were away.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('reads a Claude-shaped reply and stops at a later prompt the worker took on its own', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, 100)
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 100)
        const assistant = (text: string) => ({
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } }
        })
        h.store.messages.addMessage('worker', assistant('The answer to your task.'), undefined, null, 101)
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'and now something else' } }, 'task-2', null, 102)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 200)
        h.store.messages.addMessage('worker', assistant('An answer to something else.'), undefined, null, 203)

        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('The answer to your task.')
        expect(h.sent[0].text).not.toContain('something else')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('reports a worker that ended its turn without replying, and a task canceled before it ran', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const silent = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent[0].text).toContain('stopped without replying')
        expect(h.store.sessionReceipts.get(silent.id)?.state).toBe('delivered')

        session(h, 'worker-2')
        const canceled = h.service.register('worker-2', request())
        beat(h, 'worker-2', true)
        beat(h, 'worker-2', false, false)
        await settle()
        expect(h.sent[1].text).toContain('was canceled before it ran')
        expect(h.store.sessionReceipts.get(canceled.id)?.state).toBe('delivered')
    })

    it('keeps waiting while the worker is around but has not read the message', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        beat(h, 'worker', false)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(1)
    })
})

describe('SessionReceiptService: a worker that stopped being heard from', () => {
    it('gives up on one that went away without reading the message, after a grace period measured from when it left', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        beat(h, 'worker', false, false)
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        // Not yet: the worker has been away for one re-check, then two.
        await h.passRecheck()
        expect(h.sent).toEqual([])
        await h.passRecheck()
        expect(h.sent).toEqual([])
        // The grace period is over; the next look concludes.
        await h.passRecheck()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('it stopped before reading the message')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('counts the grace from when the worker left, not from when something next looks at it', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        beat(h, 'worker', true)
        beat(h, 'worker', false, false)
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        // The clock outlives a machine-online retry, which looks again at once.
        h.advance(RECEIPT_AWAY_GRACE_MS - 1_000)
        h.service.retryPending()
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([1_000])
        h.advance(1_000)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('it stopped before reading the message')
    })

    it('takes the worker coming back within the grace period as the message still being alive', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        beat(h, 'worker', false, false)
        await h.passRecheck()

        // It is back and takes the message.
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 600)
        beat(h, 'worker', true)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Back, and done.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Back, and done.')
    })

    it('does not call a worker dead just because it stopped being heard from mid-turn', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        // Seen working, then gone: a restarted runner, a network gap, a laptop that went to sleep.
        beat(h, 'worker', true)
        // What the inactivity sweep does: the cached session goes inactive (and off thinking), and receipts are told it is gone.
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        // The expiry found it gone but did not see it stop thinking: that is not a turn end, and a look is scheduled.
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        await h.passRecheck()
        await h.passRecheck()
        expect(h.sent).toEqual([])

        // It came back and finished after all; its turn ends under the hub's eyes.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Sorry, network died. All done now.' } })
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('All done now.')
    })

    it('a worker that was lost mid-turn and came back finished is reported once it has been idle a while', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()

        // Back, idle, with the reply written while nobody was looking. Its idle heartbeat is not a turn end.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Finished while I was off the grid.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + 1)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished while I was off the grid.')
    })

    it('the same silence with no way back is reported once the grace period is over', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const other = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        await h.passRecheck()
        await h.passRecheck()
        await h.passRecheck()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].localId).toBe(buildSessionReceiptMessageLocalId(other.id))
        expect(h.sent[0].text).toContain('it stopped before replying')
    })

    it('keeps waiting when a session ends without reading the message, and gives up after the grace period', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { thinking: true })
        const receipt = h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'later' } }, 'task-1')
        // What the hub knows is only that it was last seen working.
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        // Ending the session says nothing about a message the worker never took.
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        await h.passRecheck()
        await h.passRecheck()
        await h.passRecheck()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('it stopped before reading the message')
    })
})

describe('SessionReceiptService: the parent and the record', () => {
    it('settles as failed when the parent session is gone', async () => {
        const h = makeHarness()
        session(h, 'worker')
        const receipt = h.service.register('worker', request('deleted-parent'))
        childTakes(h, 'worker', 'task-1', ['Done.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('failed')
    })

    it('does not send twice when the message was persisted before the record could say so', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done.'])
        // Sent, but the delivery failed between storing the message and recording it.
        h.store.sessionReceipts.claim(receipt.id)
        h.store.sessionReceipts.release(receipt.id)
        h.store.messages.addMessage('home', { role: 'user', content: { type: 'text', text: 'already here' } }, buildSessionReceiptMessageLocalId(receipt.id))
        await h.service.deliver(receipt.id)
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it('expires a receipt that waited longer than the maximum age', async () => {
        const h = makeHarness()
        session(h, 'home', { active: false })
        h.wakeResult = () => false
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        const receipt = h.service.register('worker', request())
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')

        h.advance(8 * 24 * 60 * MINUTE)
        h.fire()
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('expired')
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([])
    })

    it('a parent that cannot be woken is retried with backoff, and the reply goes out once it can', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Ready when you are.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.wakes).toEqual(['home'])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        expect(h.pendingTimers()).toEqual([15_000])

        // A second trigger while the first is retrying is one more attempt with a longer wait, not a parallel one.
        await h.service.deliver(receipt.id)
        expect(h.wakes).toHaveLength(2)
        expect(h.pendingTimers()).toEqual([30_000])
        h.fire()
        await settle()
        expect(h.wakes).toHaveLength(3)
        expect(h.pendingTimers()).toEqual([60_000])
        expect(h.sent).toEqual([])

        online = true
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Ready when you are.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })
})

describe('SessionReceiptService: what the child reports itself', () => {
    it("the child's session ending settles the receipt from what it wrote, even if its turn never looked finished", async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done, then I exited.'])
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done, then I exited.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('a turn-end marker is trusted over a stuck thinking flag, and means nothing before the message is read', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { thinking: true })
        h.service.register('worker', request())
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toEqual([])

        childTakes(h, 'worker', 'task-1', ['Finished.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished.')
    })

    it('a worker that resumes on its own after the receipt went out sends its new reply as one follow-up (#2930)', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Started the review; waiting on it in the background.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')

        // The same turn's marker seen again changes nothing.
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)

        // The background job finished; the worker took another turn by itself.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Review passed; merged.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.sent[1].sessionId).toBe('home')
        expect(h.sent[1].text).toContain('Review passed; merged.')
        expect(h.sent[1].localId.startsWith(buildSessionReceiptMessageLocalId(receipt.id))).toBe(true)

        // A parent no longer running (archived, say) is not woken for a follow-up.
        h.sessions.set('home', { ...h.sessions.get('home')!, active: false })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'One more note.' } }, undefined, null, 920)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.wakes).toEqual([])
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })

        // Once someone sends the worker a new prompt, its later turn ends are that prompt's: nothing more for
        // this task, not even text from before the prompt, which may be from a turn that never finished.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'next task' } }, 'task-2', null, 950)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 950)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Next task done.' } }, undefined, null, 960)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
    })

    it.each([false, true])('sends a single receipt for the same caller’s native batch (late: %s)', async late => {
        const h = makeHarness()
        for (const id of ['home', 'worker']) session(h, id)
        const ids = ['ping-peer-first', 'ping-peer-second', 'ping-peer-third']
        for (const id of ids) {
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: 'home' }
            }, id, null, 500)
        }
        const register = () => {
            for (const id of [...ids].reverse()) h.service.register('worker', { ...request(), taskLocalId: id })
        }
        if (!late) register()
        h.store.recordMessagesConsumed('worker', [...ids].reverse(), 600, 'default')
        // Replay cannot split an existing batch or change its acknowledgement.
        h.store.recordMessagesConsumed('worker', [ids[0]!], 605, 'default')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Combined answer' } }, undefined, null, 610)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 620)
        h.service.onTurnEndMarker('worker')
        if (late) register()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Combined answer')
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(0)
    })

    it('recovers a pending pre-upgrade receipt whose prompt already moved on clear', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'old')
        session(h, 'new')
        const old = h.store.sessions.getSession('old')!
        h.store.sessions.updateSessionMetadata('old', { path: '/tmp', supersededBySessionId: 'new' }, old.metadataVersion, 'default')
        const receipt = h.store.sessionReceipts.insert({
            ...request(), childSessionId: 'old', now: h.now()
        })
        childTakes(h, 'new', 'task-1', ['new answer'])
        h.service.sweep()
        h.service.onTurnEndMarker('new')
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)).toMatchObject({ childSessionId: 'new', state: 'delivered' })
        expect(h.sent[0].text).toContain('new answer')
    })

    it.each([true, false])('stops a peer watch at a direct Web steer (caller metadata: %s)', async withCaller => {
        const h = makeHarness()
        for (const id of ['worker', 'home']) session(h, id)
        const add = (id: string, at: number, peer: boolean) => {
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { sentFrom: 'webapp', peerCallerSessionId: peer && withCaller ? 'home' : undefined }
            }, id, null, at)
            h.store.recordMessagesConsumed('worker', [id], at, 'default', { steered: !peer })
        }
        add('ping-peer-a', 500, true)
        h.service.register('worker', { ...request(), taskLocalId: 'ping-peer-a' })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'progress' } }, undefined, null, 501)
        add('web', 510, false)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'private' } }, undefined, null, 511)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent[0].text).toContain('progress')
        expect(h.sent[0].text).not.toContain('private')
    })

    it.each(['hapiMixedPeerBatch', 'hapiUnconfirmedPeerEcho'])('settles offline %s without a 1ms retry loop', async marker => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { active: false })
        h.store.messages.addMessage('worker', {
            role: 'user', content: { type: 'text', text: 'task' }, meta: { [marker]: true }
        }, 'task-1', null, 500)
        h.store.recordMessagesConsumed('worker', ['task-1'], 501, 'default')
        const r = h.service.register('worker', request())
        h.advance(RECEIPT_AWAY_GRACE_MS)
        h.fire()
        await settle()
        expect(h.store.sessionReceipts.get(r.id)?.state).toBe('delivered')
        expect(h.pendingTimers()).toEqual([])
        expect(h.sent[0].text).toContain('withheld')
    })

    it.each(['default', 'another'])('revokes follow-ups when a deleted id is reused in %s', async namespace => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['original'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        h.store.sessions.deleteSession('home', 'default')
        h.service.forgetSession('home')
        h.store.sessions.getOrCreateSession('new', { path: '/tmp' }, null, namespace, undefined, undefined, undefined, 'home')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'late' } }, undefined, null, 550)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.store.sessionReceipts.canDeliver(receipt.id, 'home')).toBe(false)
        expect(h.sent).toHaveLength(1)
    })

    it.each([true, false])('recovers a full batch after a per-row cancellation ACK (same caller: %s)', async same => {
        const h = makeHarness()
        for (const id of ['worker', 'home', 'other']) session(h, id)
        const ids = ['ping-peer-a', 'ping-peer-b']
        for (const [i, id] of ids.entries()) {
            const owner = i === 0 || same ? 'home' : 'other'
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: owner }
            }, id, null, 500)
            h.service.register('worker', { ...request(owner), taskLocalId: id })
        }
        h.store.messages.markMessagesInvoked('worker', [ids[0]], 510)
        h.store.recordMessagesConsumed('worker', ids, 520, 'default')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'combined' } }, undefined, null, 530)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(same ? 1 : 2)
        expect(h.sent.some(msg => msg.text.includes('combined'))).toBe(same)
        if (!same) expect(h.sent.every(msg => msg.text.includes('withheld'))).toBe(true)
    })

    it.each([true, false])('honors a batch ACK even if every cancellation already reported consumed (same owner: %s)', async same => {
        const h = makeHarness()
        for (const id of ['worker', 'home', 'other']) session(h, id)
        const ids = ['ping-peer-first', 'ping-peer-second']
        for (const [index, id] of ids.entries()) {
            const caller = same || index === 0 ? 'home' : 'other'
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: caller }
            }, id, null, 500)
            h.service.register('worker', { ...request(caller), taskLocalId: id })
            h.store.recordMessagesConsumed('worker', [id], 510 + index, 'default', { provisional: true })
        }
        expect(h.store.recordMessagesConsumed('worker', ids, 520, 'default').consumed).toBe(0)
        const before = h.store.messages.getAllMessages('worker')
        h.store.recordMessagesConsumed('worker', ids, 530, 'default')
        expect(h.store.messages.getAllMessages('worker')).toEqual(before)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'combined' } }, undefined, null, 540)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(same ? 1 : 2)
        expect(h.sent.some(row => row.text.includes('combined'))).toBe(same)
        if (!same) expect(h.sent.every(row => row.text.includes('withheld'))).toBe(true)
    })

    it.each([true, false])('keeps continuation order when cancel stamps the second member in the ACK millisecond (prior reply: %s)', async prior => {
        const h = makeHarness()
        for (const id of ['worker', 'home']) session(h, id)
        const ids = ['ping-peer-a', 'ping-peer-b']
        for (const id of ids) {
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: 'home' }
            }, id, null, 500)
            h.service.register('worker', { ...request(), taskLocalId: id })
        }
        if (prior) h.store.messages.addMessage('worker', {
            role: 'agent', content: { type: 'text', text: 'previous' }
        }, undefined, null, 520)
        h.store.recordMessagesConsumed('worker', [ids[1]], 520, 'default', { provisional: true })
        h.store.recordMessagesConsumed('worker', ids, 520, 'default')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'final' } }, undefined, null, 530)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('final')
    })

    it('places a queued task after a previous answer and ready stamped in the same millisecond as its ACK', async () => {
        const h = makeHarness()
        for (const id of ['home', 'other', 'worker']) session(h, id)
        const queue = (parent: string) => {
            const id = 'ping-peer-' + parent
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: parent }
            }, id, null, 500)
            return id
        }
        const finish = (text: string, at: number) => {
            h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text } }, undefined, null, at)
            h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, at)
        }
        const first = queue('home')
        h.store.recordMessagesConsumed('worker', [first], 510, 'default')
        const second = queue('other')
        finish('first result', 520)
        expect(h.store.recordMessagesConsumed('worker', [second], 520, 'default').reordered).toBe(true)
        h.service.register('worker', { ...request('other'), taskLocalId: second })
        h.service.register('worker', { ...request('home'), taskLocalId: first })
        await settle()
        expect(h.sent.map(msg => msg.sessionId)).toEqual(['home'])
        expect(h.sent[0].text).toContain('first result')
        finish('second result', 520)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.sent[1].sessionId).toBe('other')
        expect(h.sent[1].text).toContain('second result')
    })

    it.each([true, false])('retires a cancelled task even if a legacy writer reuses its local id (delivered: %s)', async delivered => {
        const h = makeHarness()
        for (const id of ['worker', 'home', 'other']) session(h, id)
        const id = 'ping-peer-canceled'
        const task = { role: 'user', content: { type: 'text', text: 'task' }, meta: { peerCallerSessionId: 'home' } }
        h.store.addMessageForCurrentSession('worker', task, id)
        const receipt = h.service.register('worker', { ...request(), taskLocalId: id })
        h.store.messages.deleteQueuedMessageById('worker', id)
        if (delivered) await h.service.deliver(receipt.id)
        expect(() => h.store.addMessageForCurrentSession('worker', task, id)).toThrow('different peer task')
        childTakes(h, 'worker', id, ['another result'])
        h.service.onTurnEndMarker('worker')
        await settle()
        await h.service.deliver(receipt.id)
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('was canceled')
    })

    it.each([false, true])('withholds a legacy echo missing its original ACK (early cancel: %s)', async early => {
        const h = makeHarness()
        for (const id of ['home', 'worker']) session(h, id)
        const id = 'ping-peer-a'
        const task = h.store.messages.addMessage('worker', {
            role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: 'home' }
        }, id, null, 500)
        h.service.register('worker', { ...request(), taskLocalId: id })
        if (early) h.store.recordMessagesConsumed('worker', [id], 580, 'default', { provisional: true })
        h.store.noteUnconfirmedPeerEcho('worker', h.store.messages.getMessageById('worker', task.id)!)
        h.store.recordMessagesConsumed('worker', [id], 600, 'default')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Combined answer' } }, undefined, null, 610)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('different callers')
        expect(h.sent[0].text).not.toContain('Combined answer')
    })

    it.each(['registered', 'unregistered', 'legacy', 'human'])('never forwards a mixed native reply (%s second caller)', async mode => {
        const h = makeHarness()
        for (const id of ['home', 'other', 'worker']) session(h, id)
        const secondId = mode === 'human' ? 'web-1' : 'ping-peer-b'
        const other = mode === 'human' || mode === 'legacy' ? undefined : 'other'
        for (const [id, owner] of [['ping-peer-a', 'home'], [secondId, other]] as const) {
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: owner }
            }, id, null, 500)
        }
        h.service.register('worker', { ...request(), taskLocalId: 'ping-peer-a' })
        if (mode === 'registered') h.service.register('worker', { ...request('other'), taskLocalId: secondId })
        h.store.recordMessagesConsumed('worker', ['ping-peer-a', secondId], 600, 'default')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Mixed answer' } }, undefined, null, 610)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(mode === 'registered' ? 2 : 1)
        expect(h.sent.some(row => row.text.includes('Mixed answer'))).toBe(false)
        expect(h.sent.every(row => row.text.includes('different callers'))).toBe(true)
        expect(h.store.sessionReceipts.recipientsForTask('worker', 'ping-peer-a')).toContain('home')
    })

    it('recognizes distinct callers even for two separate ACKs in the same millisecond', async () => {
        const h = makeHarness()
        for (const id of ['home', 'other', 'worker']) session(h, id)
        for (const [id, owner] of [['ping-peer-a', 'home'], ['ping-peer-b', 'other']]) {
            h.store.messages.addMessage('worker', {
                role: 'user', content: { type: 'text', text: id }, meta: { peerCallerSessionId: owner }
            }, id, null, 500)
            h.service.register('worker', { ...request(owner), taskLocalId: id })
            h.store.recordMessagesConsumed('worker', [id], 600, 'default')
        }
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'B only' } }, undefined, null, 610)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent.filter(row => row.text.includes('B only')).map(row => row.sessionId)).toEqual(['other'])
    })

    it.each(['late', 'none'])('separates a steer from another sender with %s registration', async mode => {
        const h = makeHarness()
        for (const id of ['home', 'other', 'worker']) session(h, id)
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Status for home.'])
        h.store.messages.addMessage('worker', {
            role: 'user', content: { type: 'text', text: 'B asks' }, meta: { peerCallerSessionId: 'other' }
        }, 'ping-peer-b', null, 600)
        h.store.recordMessagesConsumed('worker', ['ping-peer-b'], 605, 'default', { steered: true })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Other result.' } }, undefined, null, 610)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 620)
        h.service.onTurnEndMarker('worker')
        await settle()
        if (mode === 'late') {
            // No further heartbeat or ready marker is needed after late registration.
            h.service.register('worker', { ...request('other'), taskLocalId: 'ping-peer-b' })
            await settle()
        }
        expect(h.sent.filter(row => row.text.includes('Other result.')).map(row => row.sessionId))
            .toEqual(mode === 'late' ? ['other'] : [])
        expect(h.sent[0]?.text).toContain('Status for home.')
    })

    it.each([false, true])('coalesces empty replies and later follow-ups, progress before steer: %s', async progress => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', progress ? ['In progress.'] : [])
        for (const [id, at] of [['fix-1', 600], ['fix-2', 605]] as const) {
            h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: id } }, id, null, at)
            h.store.recordMessagesConsumed('worker', [id], at, 'default', { steered: true })
            h.service.register('worker', { ...request(), taskLocalId: id })
        }
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]?.text).toContain('stopped without replying')
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Finally done.' } }, undefined, null, 620)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.sent[1]?.text).toContain('Finally done.')
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(0)
    })

    it('ends the first watch when another parent registers a steer in the still-open turn', async () => {
        const h = makeHarness()
        for (const id of ['home', 'other', 'worker']) session(h, id)
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Initial status.'])
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'different assignment' } }, 'task-2', null, 600)
        h.store.recordMessagesConsumed('worker', ['task-2'], 605, 'default', { steered: true })
        h.service.register('worker', { ...request('other'), taskLocalId: 'task-2' })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Only for other.' } }, undefined, null, 610)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent.filter(row => row.text.includes('Only for other.')).map(row => row.sessionId)).toEqual(['other'])
    })

    it.each([true, false])('does not forward another caller’s steer after turn end (ready marker: %s)', async (marker) => {
        const h = makeHarness()
        for (const id of ['home', 'other', 'worker']) session(h, id)
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['First task done.'])
        if (marker) {
            h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 510)
        }
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()

        // An autonomous turn starts. Someone else supplies a new prompt inside it.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Back at work.' } }, undefined, null, 600)
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'new question' } }, 'other-task', null, 610)
        h.store.recordMessagesConsumed('worker', ['other-task'], 620, 'default', { steered: true })
        h.service.register('worker', { ...request('other'), taskLocalId: 'other-task' })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Other result.' } }, undefined, null, 630)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 640)
        h.service.onTurnEndMarker('worker')
        await settle()
        h.service.sweep()
        await settle()
        expect(h.sent.map(row => row.sessionId)).toEqual(['home', 'other'])
        expect(h.sent[1]?.text).toContain('Other result.')
    })

    it('a follow-up stops at a later prompt with no text, and a reply that comes back to an earlier one still goes out', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Blocked.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        for (const [at, text] of [[600, 'Retrying.'], [700, 'Blocked.'], [710, 'Retrying.'], [720, 'Retrying.']] as const) {
            h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text } }, undefined, null, at)
            h.service.onTurnEndMarker('worker')
            await settle()
        }
        // Every change goes out, the same transition a second time too; an unchanged reply does not.
        expect(h.sent.map((m) => m.text.includes('Retrying.') ? 'Retrying.' : 'Blocked.'))
            .toEqual(['Blocked.', 'Retrying.', 'Blocked.', 'Retrying.'])

        // An attachment-only prompt is still a new prompt: its answer is not this task's.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: '', attachments: [{ id: 'a', filename: 'x.png' }] } }, 'task-2', null, 800)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 800)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Nice picture.' } }, undefined, null, 810)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(4)
    })

    it('a turn that ends while the first receipt is still going out is followed up once it went', async () => {
        let finishWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { finishWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.wakes).toEqual(['home'])

        // The worker's idle update was lost: the hub still thinks it is working.
        h.sessions.set('worker', { ...h.sessions.get('worker')!, thinking: true })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        finishWake(true)
        await settle()
        await settle()
        expect(h.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
    })

    it('a turn that ends while the first receipt waits to retry a failed wake is followed up once it went', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')

        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toEqual([])

        online = true
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        h.fire()
        await settle()
        await settle()
        expect(h.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
    })

    it('a held turn end survives the first receipt being found already sent on its retry', async () => {
        let finishWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { finishWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()

        // The first receipt is stored, then its send reports a failure: the retry finds it already there.
        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async (...args: unknown[]) => {
            deps.sendMessage = send
            await send(...args)
            throw new Error('ack lost')
        }
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        finishWake(true)
        await settle()
        h.fire()
        await settle()
        await settle()
        expect(h.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
    })

    it('a follow-up stored just before a restart is not sent again by the next turn end', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()

        // The message is stored, then the hub dies before recording it.
        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async (...args: unknown[]) => {
            await send(...args)
            throw new Error('hub went down')
        }
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)

        deps.sendMessage = send
        h.timers.clear()
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
    })

    it('a follow-up the parent refused for a moment is tried again', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()

        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async () => { throw new Error('history action in progress') }
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.pendingTimers()).toEqual([15_000])

        // Meanwhile the worker started on something else and has not finished it.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Half a thought' } }, undefined, null, 950)
        deps.sendMessage = send
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.sent[1].text).toContain('Final.')
        expect(h.sent[1].text).not.toContain('Half a thought')
        expect(h.pendingTimers()).toEqual([])
    })

    it('reports a worker that read the message and then died without a word when its session ends', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { thinking: true })
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        expect(h.sent[0].text).toContain('it stopped before replying')
    })
})

describe('SessionReceiptService across a hub restart', () => {
    const tempDirs: string[] = []
    function restartableDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-receipts-'))
        tempDirs.push(dir)
        return join(dir, 'hapi.db')
    }
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    it.each(['before', 'after', 'legacy'])('binds the caller instance if registration is %s replacement deletion', async timing => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        for (const id of ['worker', 'home', 'successor']) session(first, id)
        const parent = first.store.sessions.getSession('home')!
        first.store.sessions.updateSessionMetadata('home', {
            path: '/tmp', supersededBySessionId: 'successor'
        }, parent.metadataVersion, 'default')
        const taskLocalId = 'ping-peer-old'
        const registration = { ...request(), taskLocalId }
        const content = { role: 'user', content: { type: 'text', text: 'job' }, meta: { peerCallerSessionId: 'home' } }
        if (timing === 'legacy') {
            first.store.messages.addMessage('worker', content, taskLocalId)
            first.store.sessionReceipts.insert({ ...registration, childSessionId: 'worker', now: first.now() })
        } else {
            first.store.addMessageForCurrentSession('worker', content, taskLocalId)
            if (timing === 'before') first.service.register('worker', registration)
        }
        first.service.dispose()
        first.store.close()
        const h = makeHarness({ dbPath })
        try {
            h.store.retireSession('successor', 'default')
            h.store.sessions.getOrCreateSession('new', { path: '/unrelated' }, null, 'default', undefined, undefined, undefined, 'successor')
            for (const id of ['home', 'successor', 'worker']) beat(h, id, false)
            h.service.sweep()
            if (timing === 'after') {
                expect(() => h.service.register('worker', registration)).toThrow('does not own')
                expect(() => h.service.register('worker', { ...registration, parentSessionId: 'successor' })).toThrow('does not own')
            }
            childTakes(h, 'worker', taskLocalId, ['old result'])
            h.service.onTurnEndMarker('worker')
            await settle()
            expect(h.store.sessionReceipts.listUnsettled()).toEqual([])
            expect(h.sent).toEqual([])
        } finally { h.service.dispose(); h.store.close() }
    })

    it('retains the original caller proof when a native merge really moves ownership', () => {
        const h = makeHarness()
        for (const id of ['home', 'new', 'worker']) session(h, id)
        const taskLocalId = 'ping-peer-handed-off'
        h.store.addMessageForCurrentSession('worker', {
            role: 'user', content: { type: 'text', text: 'job' }, meta: { peerCallerSessionId: 'home' }
        }, taskLocalId)
        h.store.retireSession('home', 'default', { mergedInto: 'new' })
        h.store.sessions.getOrCreateSession('another', { path: '/different' }, null, 'default', undefined, undefined, undefined, 'home')
        expect(() => h.service.register('worker', { ...request(), taskLocalId })).toThrow('does not own')
        expect(h.service.register('worker', { ...request('new'), taskLocalId }).parentSessionId).toBe('new')
    })

    it('coalesces receipts for the same answer across a steer, retry and restart, but keeps later tasks', async () => {
        const dbPath = restartableDir()
        const h = makeHarness({ dbPath, wake: () => false })
        for (const id of ['home', 'worker']) session(h, id)
        h.sessions.get('home')!.active = false
        const original = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Working.'])
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'also verify' } }, 'fix', null, 600)
        h.store.recordMessagesConsumed('worker', ['fix'], 605, 'default', { steered: true })
        const correction = h.service.register('worker', { ...request(), taskLocalId: 'fix' })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Verified.' } }, undefined, null, 610)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(0)
        h.service.dispose()
        h.store.close()
        const after = makeHarness({ dbPath })
        for (const id of ['home', 'worker']) session(after, id)
        after.service.sweep()
        after.fire()
        await settle()
        expect(after.sent).toHaveLength(1)
        expect(after.sent[0]?.text).toContain('Verified.')
        for (const receipt of [original, correction]) {
            expect(after.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        }
        after.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Background result.' } }, undefined, null, 620)
        after.service.onTurnEndMarker('worker')
        await settle()
        expect(after.sent).toHaveLength(2)
        after.service.register('worker', { ...request(), taskLocalId: 'fresh' })
        childTakes(after, 'worker', 'fresh', ['Verified.'], 700)
        after.service.onTurnEndMarker('worker')
        await settle()
        expect(after.sent).toHaveLength(3)
        after.service.dispose()
        after.store.close()
    })

    it('a follow-up waiting to retry when the hub went down goes out once the caller is back', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Interim.'])
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toHaveLength(1)

        // The final reply and its ready marker land, but the parent refuses the follow-up.
        const deps = (first.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        deps.sendMessage = async () => { throw new Error('history action in progress') }
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 901)
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toHaveLength(1)
        // The worker moves on to a new prompt before the hub restarts.
        first.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'next' } }, 'task-2', null, 950)
        first.store.messages.markMessagesInvoked('worker', ['task-2'], 950)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Half a thought' } }, undefined, null, 960)
        // And an autonomous turn left unfinished after that.
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Still going' } }, undefined, null, 970)
        first.service.dispose()
        first.store.close()

        // The retry timer died with the old hub; the caller reconnects a moment after the new one starts.
        const second = makeHarness({ dbPath, load: true })
        session(second, 'worker', { active: false })
        second.sessions.set('home', { id: 'home', name: 'home', active: false, thinking: false })
        await settle()
        expect(second.sent).toEqual([])
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.fire()
        await settle()
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Final.')
        expect(second.sent[0].text).not.toContain('Half a thought')
        expect(second.sent[0].text).not.toContain('Still going')
        // Recovered once: another pass does not repeat it.
        second.service.sweep()
        await settle()
        expect(second.sent).toHaveLength(1)
        second.store.close()
    })

    it('a follow-up held behind an initial receipt still waiting when the hub went down goes out after it', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath, wake: () => false })
        session(first, 'home', { active: false })
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Interim.'])
        first.service.onTurnEndMarker('worker')
        await settle()
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 901)
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toEqual([])
        first.service.dispose()
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        session(second, 'worker', { active: false })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.fire()
        await settle()
        await settle()
        expect(second.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })

    it('a worker still on its turn when the hub went down is reported when that turn ends, not before', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        // Mid-turn, with something already said on the way.
        childTakes(first, 'worker', 'task-1', ['Let me check the file first.'])
        first.service.dispose()
        first.store.close()

        // The new hub's cache says "not thinking" about every session until it hears from them.
        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        // Whatever fires before the worker's first heartbeat proves nothing.
        second.service.retryPending()
        second.fire()
        await settle()
        expect(second.sent).toEqual([])
        // The worker's heartbeat says it is still working.
        beat(second, 'worker', true)
        expect(second.timers.size).toBe(0)

        second.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Fixed for real.' } })
        beat(second, 'worker', false)
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Fixed for real.')
        expect(second.sent[0].text).not.toContain('Let me check the file first.')
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })

    it('a turn that ended while the hub was down is reported once the worker has been seen idle for a while', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Finished overnight.'])
        first.service.dispose()
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        // Nothing has heard from the worker yet: the slow look is all that is scheduled.
        expect(second.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        second.service.retryPending()
        second.fire()
        await settle()
        expect(second.sent).toEqual([])

        // Its first heartbeat: idle. Not long enough to be sure.
        beat(second, 'worker', false)
        await settle()
        expect(second.sent).toEqual([])
        expect(second.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS])
        second.advance(RECEIPT_IDLE_AFTER_READ_MS - 1)
        second.fire()
        await settle()
        expect(second.sent).toEqual([])

        second.advance(2)
        second.fire()
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Finished overnight.')
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })

    // The previous hub process claimed a receipt (pending → delivering), sent
    // or not, and died before recording either. Such a row used to be read by
    // no one: never sent again, never marked, the parent never heard.
    it('settles a receipt the previous process left mid-delivery: sent, so marked delivered and not sent twice', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Sent, then the hub died.'])
        first.store.sessionReceipts.claim(receipt.id)
        first.store.messages.addMessage('home', { role: 'user', content: { type: 'text', text: '[hapi receipt] Sent, then the hub died.' } }, buildSessionReceiptMessageLocalId(receipt.id))
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.service.retryPending()
        second.fire()
        await settle()
        expect(second.sent).toEqual([])
        expect(second.service.watchedChildrenOf('home')).toEqual([])
        second.store.close()
    })

    it('recovers delivery proof from the native history after clear, dedup and a cold restart', () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        for (const id of ['home', 'worker', 'current', 'history']) session(first, id)
        const receipt = first.service.register('worker', request())
        const localId = buildSessionReceiptMessageLocalId(receipt.id)
        first.store.sessionReceipts.claim(receipt.id)
        first.store.messages.addMessage('home', { role: 'user', content: { type: 'text', text: 'done' } }, localId)
        first.store.messages.markMessagesInvoked('home', [localId], first.now())
        first.store.messages.mergeSessionMessages('home', 'history')
        first.store.sessionReceipts.transfer('home', 'history', 'current')
        first.store.sessionRedirects.record('home', 'history', 'default', { messageTargetId: 'current' })
        first.store.sessions.deleteSession('home', 'default')
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(second.sent).toEqual([])
        second.store.close()
    })

    it('delivers a receipt the previous process left mid-delivery when the message never made it into the parent', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Claimed, never sent.'])
        // Claimed, and the process died before the wake of the parent came back.
        first.store.sessionReceipts.claim(receipt.id)
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        // The start-up sweep gave the claim back; the receipt waits like any other.
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        beat(second, 'worker', false)
        second.advance(RECEIPT_IDLE_AFTER_READ_MS + 1)
        second.fire()
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Claimed, never sent.')
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })
})

describe('SessionReceiptService and the ledger around it', () => {
    it('registers once per message while the first receipt is being delivered, and durably after it was delivered', async () => {
        let releaseWake: () => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { releaseWake = () => resolve(true) }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done.'])
        // The turn ends: the reply is on its way (claimed, waiting for the parent to wake) when the sender retries its registration.
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivering')
        expect(h.service.register('worker', request()).id).toBe(receipt.id)
        // ... and one retried after the reply went out (the sender never saw the first response).
        releaseWake()
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(h.service.register('worker', request()).id).toBe(receipt.id)
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])

        // Even hours later, re-registering the same task still returns the delivered receipt and does not post a second one.
        h.advance(2 * 60 * MINUTE)
        const again = h.service.register('worker', request())
        expect(again.id).toBe(receipt.id)
        expect(again.state).toBe('delivered')
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])
    })

    it('moves the receipts of a merged-away session to the surviving one, so its turn end still reports', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        beat(h, 'worker', true)
        session(h, 'worker-2', { thinking: true })
        // Both halves of a merge: the session cache moves the rows, the service moves what it watches.
        h.store.sessionReceipts.transfer('worker', 'worker-2')
        h.service.followMergedSession('worker', 'worker-2')
        expect(h.service.watchedChildrenOf('home')).toEqual(['worker-2'])

        h.store.messages.addMessage('worker-2', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        h.store.messages.markMessagesInvoked('worker-2', ['task-1'], 500)
        h.store.messages.addMessage('worker-2', { role: 'agent', content: { type: 'text', text: 'Done under my new id.' } })
        // The turn it was on when merged ends under the new id.
        beat(h, 'worker-2', true)
        beat(h, 'worker-2', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done under my new id.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('recognises the end of a turn that is reported under the new id right after a merge', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        beat(h, 'worker', true)
        // The merge: rows move, the transcript is copied to the survivor, and the service is told.
        h.store.sessionReceipts.transfer('worker', 'worker-2')
        h.service.followMergedSession('worker', 'worker-2')
        session(h, 'worker-2', { thinking: true })
        childTakes(h, 'worker-2', 'task-1', ['Done under my new id.'])

        // The turn ends, and the first heartbeat after the merge already says so.
        beat(h, 'worker-2', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done under my new id.')
    })

    it('fails what waited on a deleted session, and what the deleted session was waiting on', () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        session(h, 'worker-2')
        const asChild = h.service.register('worker', request())
        const asParent = h.service.register('worker-2', request('home'))
        h.service.forgetSession('worker')
        h.service.forgetSession('home')
        expect(h.store.sessionReceipts.get(asChild.id)?.state).toBe('failed')
        expect(h.store.sessionReceipts.get(asParent.id)?.state).toBe('failed')
        expect(h.pendingTimers()).toEqual([])
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it('leaves a delivery that is on its way out alone, so the record says it went', async () => {
        let releaseWake: () => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { releaseWake = () => resolve(true) }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Last words.'])
        beat(h, 'worker', true)
        // The worker's session is archived: its end is reported, the delivery is claimed…
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivering')
        // …and the hub then forgets the session.
        h.service.forgetSession('worker')
        releaseWake()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('forgets what it heard about a session once nothing waits on it', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.service.watchedChildrenOf('home')).toEqual([])
        // A later heartbeat of that session is of no interest and costs nothing.
        expect(() => h.service.observe('worker', { thinking: false, active: false })).not.toThrow()
    })
})

describe('computeSessionReceiptOutcome', () => {
    it('is null until the child takes the message', () => {
        const h = makeHarness()
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true })).toBeNull()
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: false })).toBeNull()
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'never-sent', childActive: true })).toEqual({ type: 'canceled' })
    })

    it('ignores tool output and reasoning rows, and empty text', () => {
        const h = makeHarness()
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, 1)
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 1)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: '   ' } }, undefined, null, 3)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'tool_call', data: { name: 'Bash' } } }, undefined, null, 2)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true })).toEqual({ type: 'no-reply' })
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: false })).toEqual({
            type: 'died',
            reason: 'it stopped before replying'
        })
    })

    it('keeps a confirmed mid-turn correction in the original receipt across restart, then stops at a queued task', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-receipt-steer-'))
        const dbPath = join(dir, 'hub.db')
        try {
            const h = makeHarness({ dbPath })
            session(h, 'worker')
            childTakes(h, 'worker', 'task-a', ['Progress only'], 100)
            const prompt = { role: 'user', content: { type: 'text', text: 'Correction' }, meta: { sentFrom: 'webapp' } }
            h.store.messages.addMessage('worker', prompt, 'correction', null, 150)
            h.store.recordMessagesConsumed('worker', ['correction'], 160, 'default', { steered: true })
            h.store.recordMessagesConsumed('worker', ['correction'], 170, 'default')
            h.service.dispose()
            h.store.close()

            const store = new Store(dbPath)
            try {
                store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final answer' } }, undefined, null, 200)
                store.messages.addMessage('worker', prompt, 'task-b', null, 205)
                store.recordMessagesConsumed('worker', ['task-b'], 210, 'default')
                store.recordMessagesConsumed('worker', ['task-b'], 215, 'default', { steered: true })
                store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Unrelated' } }, undefined, null, 220)
                for (const taskLocalId of ['task-a', 'correction']) {
                    expect(computeSessionReceiptOutcome(store, { childSessionId: 'worker', taskLocalId, childActive: true }))
                        .toEqual({ type: 'replied', text: 'Final answer' })
                }
            } finally {
                store.close()
            }
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('never attributes a preceding turn’s answer to a task queued before that answer landed', () => {
        const h = makeHarness()
        session(h, 'worker')
        // Turn A starts, then task B is queued (gets a lower seq than turn A's final answer).
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'turn A' } }, 'task-a', null, 100)
        h.store.messages.markMessagesInvoked('worker', ['task-a'], 100)
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'task B' } }, 'task-b', null, 120)
        // Turn A finishes and writes its answer at t=150 (seq > task-b's seq).
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'answer from turn A' } }, undefined, null, 150)
        // Worker now consumes task B at t=200 and ends without replying.
        h.store.messages.markMessagesInvoked('worker', ['task-b'], 200)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-b', childActive: true }))
            .toEqual({ type: 'no-reply' })

        // Once task B writes its own answer at t=250, that answer is returned.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'answer from task B' } }, undefined, null, 250)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-b', childActive: true }))
            .toEqual({ type: 'replied', text: 'answer from task B' })
    })
})

describe('SessionReceiptService: review regressions', () => {
    it('delivers an already-settled reply after a hub restart even while the worker is busy on a later task', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-receipt-restart-'))
        const dbPath = join(dir, 'hub.db')
        try {
            const first = makeHarness({ dbPath, wake: () => false })
            session(first, 'home', { active: false })
            session(first, 'worker')
            const receipt = first.service.register('worker', request())
            childTakes(first, 'worker', 'task-1', ['Finished task 1.'])
            beat(first, 'worker', true)
            beat(first, 'worker', false)
            await settle()
            expect(first.sent).toEqual([])
            expect(first.store.sessionReceipts.get(receipt.id)?.outcome).toEqual({ type: 'replied', text: 'Finished task 1.' })
            first.service.dispose()
            first.store.close()

            // Hub restarts. Worker is already thinking on a new task; parent's machine is back online.
            const second = makeHarness({ dbPath, load: true, wake: () => true })
            second.sessions.set('home', { id: 'home', name: 'home', active: false, thinking: false })
            second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: true })
            beat(second, 'worker', true)
            second.fire()
            await settle()
            expect(second.sent).toHaveLength(1)
            expect(second.sent[0].text).toContain('Finished task 1.')
            expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
            second.service.dispose()
            second.store.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('starts a fresh idle interval when a block clears instead of counting blocked time as idle', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Waiting for permission.'])

        // Blocked for longer than the idle threshold.
        beat(h, 'worker', false, true, { blocked: true })
        await settle()
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + MINUTE)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])

        // Block clears briefly before the next thinking heartbeat: must NOT immediately settle.
        beat(h, 'worker', false, true, { blocked: false })
        await settle()
        expect(h.sent).toEqual([])

        // Only after a full fresh idle window does it settle if no turn resumes.
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - 1_000)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        h.advance(2_000)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
    })

    it('clears the away clock when a worker returns mid-turn, so a second disconnect gets a full grace period', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Working...'])

        // First disconnect starts the away clock.
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        expect(h.sent).toEqual([])

        // Worker reconnects mid-turn (thinking: true) 5 minutes later.
        h.advance(5 * MINUTE)
        beat(h, 'worker', true, true)
        await settle()
        expect(h.sent).toEqual([])

        // Worker disconnects a second time 30 minutes after the FIRST disconnect: must NOT expire immediately.
        h.advance(RECEIPT_AWAY_GRACE_MS)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        expect(h.sent).toEqual([])

        // Only after a full grace period from the SECOND disconnect does it settle.
        h.advance(RECEIPT_AWAY_GRACE_MS - MINUTE)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        h.advance(2 * MINUTE)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
    })
})

/** A Claude-shaped assistant row, as the CLI relays it. */
function claudeAssistantRow(text: string) {
    return { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } }, meta: { sentFrom: 'cli' } }
}

/** What the Claude CLI relays when the SDK echoes a prompt the hub delivered (it runs with `--replay-user-messages`). */
function claudePromptEcho(text: string) {
    return { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'cli', isTranscriptEcho: true } }
}

describe('computeSessionReceiptOutcome: a Claude worker', () => {
    function outcome(transcript: unknown[]) {
        const h = makeHarness()
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, 1_000)
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 1_050)
        // Stamped as the hub stamps them: an echo when it arrives, everything else at its own time.
        transcript.forEach((row, index) => h.store.messages.addMessage('worker', row, undefined, null, 1_100 + index))
        return computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true })
    }

    // Claude replays the prompt as a user row right after the task. Taken for a later prompt, it ended every turn
    // before the first word of the answer.
    it("replays the prompt as a user row right after the task: that is not a later prompt, and the reply after it is found", () => {
        expect(outcome([claudePromptEcho('the task'), claudeAssistantRow('Fixed: the off-by-one in parse.')]))
            .toEqual({ type: 'replied', text: 'Fixed: the off-by-one in parse.' })
    })

    it('the same with tool calls before the final answer', () => {
        const toolCall = { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } } }, meta: { sentFrom: 'cli' } }
        const toolResult = { role: 'agent', content: { type: 'output', data: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] } } }, meta: { sentFrom: 'cli' } }
        expect(outcome([claudePromptEcho('the task'), claudeAssistantRow('Let me look.'), toolCall, toolResult, claudeAssistantRow('Done: fixed.')]))
            .toEqual({ type: 'replied', text: 'Done: fixed.' })
    })

    it('and a prompt the worker itself took later still ends the turn there', () => {
        const laterPrompt = { role: 'user', content: { type: 'text', text: 'and also this' }, meta: { sentFrom: 'cli' } }
        expect(outcome([claudePromptEcho('the task'), claudeAssistantRow('First answer.'), laterPrompt, claudeAssistantRow('Second answer.')]))
            .toEqual({ type: 'replied', text: 'First answer.' })
    })
})

describe('SessionReceiptService: quiet since the take, and a child merged mid-delivery', () => {
    it('a worker that was already idle when it took the message, and never showed work, is reported once it has been quiet since the take', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        // The message is queued while the worker is still on an earlier turn.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, h.now())
        h.service.register('worker', request())
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])

        // That turn over, the worker takes the message a second later, answers without ever reporting a turn, and stays idle.
        h.advance(1_000)
        const takenAt = h.now()
        h.store.messages.markMessagesInvoked('worker', ['task-1'], takenAt)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Finished quietly.' } }, undefined, null, takenAt + 500)
        // Not yet: the quiet period runs from the take, and one second of it is still ahead.
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - 1_000)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        // The next look is set for the moment the quiet period is over, not for the next slow re-check.
        expect(h.pendingTimers()).toEqual([1_000])
        h.advance(2_000)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished quietly.')
    })

    it('a worker merged into another while its reply is on its way: the link names the survivor, and nothing is left waiting', async () => {
        let releaseWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { releaseWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker-old')
        childTakes(h, 'worker-old', 'task-1', ['Done.'])
        const receipt = h.service.register('worker-old', request())
        beat(h, 'worker-old', true)
        beat(h, 'worker-old', false)
        await settle()
        expect(h.wakes).toEqual(['home'])

        // Merged while the wake is in flight.
        session(h, 'worker-new')
        h.store.sessionReceipts.transfer('worker-old', 'worker-new')
        h.service.followMergedSession('worker-old', 'worker-new')

        h.sessions.get('home')!.active = true
        releaseWake(true)
        await settle()

        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('/sessions/worker-new')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        const watched = (h.service as unknown as { watched: Map<string, Set<string>> }).watched
        expect([...watched.keys()]).toEqual([])
    })
})
