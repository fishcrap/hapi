import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

/**
 * Session groups name their leader by row id. `mergeSessions` deletes the
 * source row (resume of an inactive session, agent-id dedup), so the group
 * must follow the surviving row.
 */
function setup() {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
    const make = (tag: string, groupLeaderId?: string) => cache.getOrCreateSession(
        tag,
        { path: '/tmp/project', host: 'localhost', flavor: 'claude', ...(groupLeaderId ? { groupLeaderId } : {}) },
        null,
        'default'
    )
    const leaderOf = (sessionId: string) =>
        (store.sessions.getSessionByNamespace(sessionId, 'default')?.metadata as { groupLeaderId?: string } | null)
            ?.groupLeaderId
    return { store, cache, make, leaderOf }
}

describe('mergeSessions keeps session groups together', () => {
    it('retains the completed clear destination when native dedup removes the original leader', async () => {
        const { store, cache, make, leaderOf } = setup()
        const current = make('current')
        const old = cache.getOrCreateSession('old', {
            path: '/tmp/project', host: 'localhost', flavor: 'opencode', supersededBySessionId: current.id
        }, null, 'default')
        const worker = make('worker', old.id)
        const survivor = make('native-survivor')
        const receipt = store.sessionReceipts.insert({
            childSessionId: worker.id, parentSessionId: old.id, taskLocalId: 'one', kind: 'turn_end', now: Date.now()
        })
        await cache.mergeSessions(old.id, survivor.id, 'default')
        expect(leaderOf(worker.id)).toBe(current.id)
        expect(cache.getSession(worker.id)?.metadata?.groupLeaderId).toBe(current.id)
        expect(store.sessionReceipts.get(receipt.id)?.parentSessionId).toBe(current.id)
        expect(store.sessionRedirects.resolve(old.id, 'default')).toBe(survivor.id)
        expect(cache.resolveSessionAccessFollowingRedirects(old.id, 'default')).toMatchObject({ ok: true, sessionId: survivor.id })
        expect(cache.resolveSessionAccessFollowingRedirects(old.id, 'default', 'messages')).toMatchObject({ ok: true, sessionId: current.id })
    })

    it.each([false, true])('preserves the logical route after deleting intermediate history (dedup first: %s)', async dedup => {
        const { store, cache, make, leaderOf } = setup()
        const current = make('current')
        const cleared = (tag: string, successor: string) => cache.getOrCreateSession(tag, {
            path: '/tmp/project', host: 'localhost', flavor: 'opencode', supersededBySessionId: successor
        }, null, 'default')
        const middle = cleared('middle', current.id)
        const old = cleared('old', middle.id)
        const member = make('member', old.id)
        const receipt = store.sessionReceipts.insert({
            childSessionId: member.id, parentSessionId: old.id, taskLocalId: 'task', kind: 'turn_end', now: Date.now()
        })
        const history = make('history')
        store.sessionRedirects.record('alias', middle.id, 'default')
        if (dedup) await cache.mergeSessions(middle.id, history.id, 'default')
        await cache.deleteSession(dedup ? history.id : middle.id)
        for (const id of [middle.id, 'alias']) {
            expect(store.sessionRedirects.resolve(id, 'default')).toBeNull()
            expect(store.sessionRedirects.resolveForMessages(id, 'default')).toBe(current.id)
            expect(store.sessionRedirects.resolveForMessages(id, 'other')).toBeNull()
        }
        const resumed = make('resumed-old')
        await cache.mergeSessions(old.id, resumed.id, 'default')
        expect(leaderOf(member.id)).toBe(current.id)
        expect(store.sessionReceipts.get(receipt.id)?.parentSessionId).toBe(current.id)
        expect(store.sessionRedirects.resolve(old.id, 'default')).toBe(resumed.id)
        await cache.deleteSession(current.id)
        expect(store.sessionRedirects.resolveForMessages(old.id, 'default')).toBeNull()
        expect(store.sessionRedirects.resolve(old.id, 'default')).toBe(resumed.id)
    })

    it('keeps members and pending replies when archived clear history is explicitly deleted', async () => {
        const { store, cache, make, leaderOf } = setup()
        const current = make('current')
        const old = cache.getOrCreateSession('old', {
            path: '/tmp/project', host: 'localhost', flavor: 'opencode', supersededBySessionId: current.id
        }, null, 'default')
        const member = make('member', old.id)
        const receipt = store.sessionReceipts.insert({
            childSessionId: member.id, parentSessionId: old.id, taskLocalId: 'task', kind: 'turn_end', now: Date.now()
        })
        await cache.deleteSession(old.id)
        expect(leaderOf(member.id)).toBe(current.id)
        expect(cache.getSession(member.id)?.metadata?.groupLeaderId).toBe(current.id)
        expect(store.sessionReceipts.get(receipt.id)).toMatchObject({ parentSessionId: current.id, state: 'pending' })
        expect(store.sessionRedirects.resolveForMessages(old.id, 'default')).toBe(current.id)
    })

    it('aborts deletion if a live member cannot be moved to the clear successor', async () => {
        const { store, cache, make, leaderOf } = setup()
        const current = make('current')
        const old = cache.getOrCreateSession('old', {
            path: '/tmp/project', host: 'localhost', flavor: 'opencode', supersededBySessionId: current.id
        }, null, 'default')
        const first = make('first', old.id)
        const second = make('second', old.id)
        const update = store.sessions.updateSessionMetadata.bind(store.sessions)
        store.sessions.updateSessionMetadata = (...args) => args[0] === second.id
            ? { result: 'error' } : update(...args)
        await expect(cache.deleteSession(old.id)).rejects.toThrow('group membership')
        expect(leaderOf(first.id)).toBe(old.id)
        expect(leaderOf(second.id)).toBe(old.id)
        expect(store.sessions.getSession(old.id)).not.toBeNull()
        expect(cache.getSession(first.id)?.metadata?.groupLeaderId).toBe(old.id)
    })

    it('does not transfer a group to native history if the clear successor cannot be verified', async () => {
        const { cache, make, leaderOf } = setup()
        const old = cache.getOrCreateSession('old', {
            path: '/tmp/project', host: 'localhost', flavor: 'opencode', supersededBySessionId: 'missing'
        }, null, 'default')
        const member = make('member', old.id)
        await cache.mergeSessions(old.id, make('history').id, 'default')
        expect(cache.getSession(old.id)).toBeDefined()
        expect(leaderOf(member.id)).toBe(old.id)
    })

    it('keeps the complete clear chain when the middle row and then both destinations rotate', async () => {
        const { store, cache, make, leaderOf } = setup()
        const latest = make('latest')
        const cleared = (tag: string, successor: string) => cache.getOrCreateSession(tag, {
            path: '/tmp/project', host: 'localhost', flavor: 'opencode', supersededBySessionId: successor
        }, null, 'default')
        const middle = cleared('middle', latest.id)
        const first = cleared('first', middle.id)
        const worker = make('worker', middle.id)
        const survivor = make('native-history')
        const newer = make('new-history')
        const current = make('new-leader')
        store.sessionRedirects.record('former-middle', middle.id, 'default')
        await cache.mergeSessions(middle.id, survivor.id, 'default')
        expect(store.getMessageTargetChain(first.id)?.map(row => row.id)).toEqual([first.id, latest.id])
        expect(leaderOf(worker.id)).toBe(latest.id)
        await cache.mergeSessions(survivor.id, newer.id, 'default')
        await cache.mergeSessions(latest.id, current.id, 'default')
        for (const id of [middle.id, 'former-middle']) {
            expect(store.sessionRedirects.resolve(id, 'default')).toBe(newer.id)
            expect(store.sessionRedirects.resolveForMessages(id, 'default')).toBe(current.id)
            expect(store.sessionRedirects.resolveForMessages(id, 'other')).toBeNull()
        }
        expect(store.addMessageForCurrentSession(first.id, { role: 'user' }, 'notice').sessionId).toBe(current.id)
        expect(leaderOf(worker.id)).toBe(current.id)
    })

    it('keeps a replaced member in its group', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)
        const resumed = make('member-resumed')

        await cache.mergeSessions(member.id, resumed.id, 'default')

        expect(leaderOf(resumed.id)).toBe(leader.id)
        expect(cache.getSession(resumed.id)?.metadata?.groupLeaderId).toBe(leader.id)
    })

    it('moves the members of a replaced leader to the surviving row', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const memberA = make('member-a', leader.id)
        const memberB = make('member-b', leader.id)
        const outsider = make('outsider', 'another-leader')
        const resumed = make('leader-resumed')

        await cache.mergeSessions(leader.id, resumed.id, 'default')

        expect(leaderOf(memberA.id)).toBe(resumed.id)
        expect(leaderOf(memberB.id)).toBe(resumed.id)
        expect(leaderOf(resumed.id)).toBeUndefined()
        expect(leaderOf(outsider.id)).toBe('another-leader')
    })

    it('reparents existing children when a surviving leader inherits the incoming membership', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('group')
        const member = make('member', leader.id)
        const survivor = make('other-leader')
        const child = make('child', survivor.id)
        await cache.mergeSessions(member.id, survivor.id, 'default')
        for (const id of [survivor.id, child.id]) {
            expect(leaderOf(id)).toBe(leader.id)
            expect(cache.getSession(id)?.metadata?.groupLeaderId).toBe(leader.id)
        }
    })

    it('keeps the original children as siblings when their leader merges into another group', async () => {
        const { cache, make, leaderOf } = setup()
        const old = make('old')
        const member = make('member', old.id)
        const leader = make('other-leader')
        const survivor = make('other-member', leader.id)
        await cache.mergeSessions(old.id, survivor.id, 'default')
        expect(leaderOf(member.id)).toBe(leader.id)
        expect(leaderOf(survivor.id)).toBe(leader.id)
        expect(cache.getSession(member.id)?.metadata?.groupLeaderId).toBe(leader.id)
    })

    it('keeps queue and receipts on the same row during resume scratchlist staging', async () => {
        const { store, cache, make } = setup()
        const source = make('source')
        const survivor = make('resumed')
        const parent = make('parent')
        store.scratchlist.create(source.id, 'scratch')
        const task = 'ping-peer-task'
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'work' } }, task)
        const receipt = store.sessionReceipts.insert({
            childSessionId: source.id, parentSessionId: parent.id, taskLocalId: task, kind: 'turn_end', now: Date.now()
        })
        const assertTogether = () => {
            const id = store.sessionReceipts.get(receipt.id)!.childSessionId
            expect(store.messages.lookupQueuedMessage(id, task).status).toBe('queued')
        }
        const merge = cache.mergeSessions(source.id, survivor.id, 'default')
        assertTogether()
        await merge
        assertTogether()
        expect(store.sessionReceipts.get(receipt.id)?.childSessionId).toBe(survivor.id)
    })

    it('makes a member that replaces its own leader the leader', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const heir = make('heir', leader.id)
        const sibling = make('sibling', leader.id)

        await cache.mergeSessions(leader.id, heir.id, 'default')

        expect(leaderOf(heir.id)).toBeUndefined()
        expect(leaderOf(sibling.id)).toBe(heir.id)
    })

    it('preserves a permission decision acknowledged while dedup stages attachments', async () => {
        const { cache, store } = setup()
        const metadata = { path: '/tmp/project', host: 'localhost', machineId: 'm1', flavor: 'codex', codexSessionId: 'shared' }
        const pending = { tool: 'Bash', arguments: {}, createdAt: 10 }
        const old = cache.getOrCreateSession('old', metadata, { requests: { q: pending } }, 'default')
        const current = cache.getOrCreateSession('current', metadata, null, 'default')
        cache.getSession(current.id)!.active = true
        const staging = cache as unknown as { stageScratchlistAttachments: (...args: string[]) => Promise<unknown> }
        const stage = staging.stageScratchlistAttachments.bind(cache)
        staging.stageScratchlistAttachments = async (...args) => {
            const staged = await stage(...args)
            const updated = store.sessions.updateSessionAgentState(old.id, {
                requests: {}, completedRequests: { q: { ...pending, status: 'approved', decision: 'approved', completedAt: 20 } }
            }, old.agentStateVersion, 'default')
            expect(updated.result).toBe('success')
            cache.refreshSession(old.id)
            return staged
        }
        await cache.deduplicateByAgentSessionId(current.id)
        expect(cache.getSession(old.id)).toBeUndefined()
        expect(store.sessions.getSession(current.id)?.agentState).toMatchObject({
            completedRequests: { q: { status: 'approved', decision: 'approved' } }
        })
    })

    it.each([false, true])('does not offer the retired worker’s permissions to a live runner (new request: %s)', async live => {
        const { cache, make, store } = setup()
        const leader = make('leader')
        const metadata = { path: '/tmp/project', host: 'localhost', machineId: 'm1', flavor: 'codex', codexSessionId: 'shared' }
        const pending = { tool: 'Bash', arguments: {}, createdAt: 10 }
        const old = cache.getOrCreateSession('old', { ...metadata, groupLeaderId: leader.id }, {
            requests: { stale: pending, reused: pending },
            completedRequests: { history: { ...pending, status: 'approved' } }
        }, 'default')
        const current = cache.getOrCreateSession('current', metadata, live ? {
            requests: { reused: { ...pending, createdAt: 20 } }
        } : null, 'default')
        cache.getSession(current.id)!.active = true
        await cache.deduplicateByAgentSessionId(current.id)
        expect(cache.getSession(old.id)).toBeUndefined()
        const state = cache.getSession(current.id)?.agentState
        expect(Object.keys(state?.requests ?? {})).toEqual(live ? ['reused'] : [])
        expect(state?.completedRequests?.stale).toMatchObject({ status: 'canceled', decision: 'abort' })
        expect(state?.completedRequests?.history?.status).toBe('approved')
        if (live) {
            expect(state?.requests?.reused?.createdAt).toBe(20)
            expect(state?.completedRequests?.reused).toBeUndefined()
        }
        expect(store.sessions.getSession(current.id)?.agentState).toMatchObject({ requests: state?.requests })
    })

    it('leaves the groups alone when the source row is kept', async () => {
        const { cache, make, leaderOf } = setup()
        const leader = make('leader')
        const member = make('member', leader.id)
        const other = make('other')

        await cache.mergeSessionHistory(leader.id, other.id, 'default')

        expect(leaderOf(member.id)).toBe(leader.id)
        expect(leaderOf(other.id)).toBeUndefined()
    })
})
