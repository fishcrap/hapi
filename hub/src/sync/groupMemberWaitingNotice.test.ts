import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import {
    buildGroupMemberWaitingLocalId,
    formatGroupMemberWaitingMessage,
    GroupMemberWaitingNoticeService,
    isGroupMemberWaitingLocalId,
    MEMBER_WAITING_NOTICE_DELAY_MS,
    type MemberWaitingSessionView
} from './groupMemberWaitingNotice'

type Harness = {
    store: Store
    sessions: Map<string, MemberWaitingSessionView>
    sent: Array<{ sessionId: string; text: string; localId: string }>
    /** Every send the service asked for, counted before the store's own idempotency. */
    readonly attempts: number
    wakes: string[]
    wakeImpl: (sessionId: string) => boolean | Promise<boolean>
    service: GroupMemberWaitingNoticeService
    /** A hub restart: a new service over the same store, with nothing remembered in memory. */
    restart(): void
    advance(ms: number): void
    now(): number
    addSession(id: string, overrides?: Partial<MemberWaitingSessionView>): MemberWaitingSessionView
}

function makeHarness(options: {
    delayMs?: number
    wake?: (sessionId: string) => boolean | Promise<boolean>
    dbPath?: string
} = {}): Harness {
    const store = new Store(options.dbPath ?? ':memory:')
    const sessions = new Map<string, MemberWaitingSessionView>()
    const sent: Harness['sent'] = []
    const attempts = { count: 0 }
    const wakes: string[] = []
    let now = 1_000_000
    const harness: Harness = {
        store,
        sessions,
        sent,
        get attempts() { return attempts.count },
        wakes,
        wakeImpl: options.wake ?? (() => true),
        service: null as unknown as GroupMemberWaitingNoticeService,
        restart: () => undefined,
        advance(ms: number) {
            now += ms
        },
        now() {
            return now
        },
        addSession(id: string, overrides: Partial<MemberWaitingSessionView> = {}) {
            store.sessions.getOrCreateSession(
                id,
                { path: '/repo', flavor: 'claude', ...overrides.metadata, name: overrides.metadata?.name ?? id },
                null,
                overrides.namespace ?? 'default',
                undefined,
                undefined,
                undefined,
                id
            )
            const view: MemberWaitingSessionView = {
                id,
                namespace: 'default',
                active: true,
                updatedAt: now,
                metadata: { name: id },
                agentState: null,
                ...overrides
            }
            sessions.set(id, view)
            return view
        }
    }
    const deps = {
        store,
        getSession: (id: string) => sessions.get(id) ?? null,
        getSessions: () => [...sessions.values()],
        wake: async (id: string) => {
            wakes.push(id)
            return harness.wakeImpl(id)
        },
        sendMessage: async (sessionId: string, payload: { text: string; localId: string; memberWaitingFor: string }) => {
            attempts.count++
            const delivery = store.addMessageForCurrentSession(
                sessionId, {
                    role: 'user', content: { type: 'text', text: payload.text }, meta: { memberWaitingFor: payload.memberWaitingFor }
                }, payload.localId
            )
            if (delivery.inserted) sent.push({ sessionId: delivery.sessionId, text: payload.text, localId: payload.localId })
        },
        delayMs: options.delayMs ?? MEMBER_WAITING_NOTICE_DELAY_MS,
        now: () => now
    }
    harness.service = new GroupMemberWaitingNoticeService(deps)
    harness.restart = () => { harness.service = new GroupMemberWaitingNoticeService(deps) }
    return harness
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('GroupMemberWaitingNoticeService', () => {
    it('formats permission and input notices with member link, request id, and approval boundary', () => {
        const perm = formatGroupMemberWaitingMessage({
            memberSessionId: 'm-1',
            memberName: 'api worker',
            request: { id: 'perm-1', kind: 'permission', tool: 'Bash' }
        })
        expect(perm).toContain('[hapi notice]')
        expect(perm).toContain('"[api worker](/sessions/m-1)"')
        expect(perm).toContain('permission for Bash')
        expect(perm).toContain('perm-1')
        expect(perm).toContain('cannot answer it here')
        // It can be read after the request was answered, so it does not state it as fact.
        expect(perm).toContain('Check the request ID with inspect_peer')

        const ask = formatGroupMemberWaitingMessage({
            memberSessionId: 'm-2',
            memberName: 'ui worker',
            request: { id: 'ask-9', kind: 'input', tool: 'AskUserQuestion' }
        })
        expect(ask).toContain('an answer (AskUserQuestion)')
        expect(ask).toContain('ask-9')

        const localId = buildGroupMemberWaitingLocalId('m-1', 'perm-1')
        expect(isGroupMemberWaitingLocalId(localId)).toBe(true)
        expect(isGroupMemberWaitingLocalId('ping-peer-1')).toBe(false)
    })

    it('posts one notice into the leader once a member has waited past the delay, and never duplicates', async () => {
        const h = makeHarness({ delayMs: 60_000 })
        h.addSession('leader-1', { metadata: { name: 'Release leader' } })
        h.addSession('member-1', {
            metadata: { name: 'Fix auth', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: { command: 'rm' }, createdAt: h.now() } } }
        })

        // Before the delay elapses: nothing sent.
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)

        h.advance(59_999)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)

        // At delay: one notice lands in the leader.
        h.advance(1)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]).toMatchObject({
            sessionId: 'leader-1',
            localId: buildGroupMemberWaitingLocalId('member-1', 'perm-1')
        })
        expect(h.sent[0]!.text).toContain('"[Fix auth](/sessions/member-1)"')
        expect(h.sent[0]!.text).toContain('Bash')
        expect(h.sent[0]!.text).toContain('perm-1')

        // Subsequent sweeps (and even a brand-new service instance simulating hub restart) do not duplicate.
        h.advance(120_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)

        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })

    it('does not notify when the request is answered before the delay elapses', async () => {
        const h = makeHarness({ delayMs: 60_000 })
        h.addSession('leader-1')
        const member = h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Write', arguments: {}, createdAt: h.now() } } }
        })
        h.service.observe('member-1')
        h.advance(20_000)
        member.agentState = { requests: {} }
        h.service.observe('member-1')
        h.advance(60_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)
    })

    it('re-checks after waking an inactive leader: skips if the request was answered mid-wake, and follows a resumed leader id', async () => {
        // Case A: request cleared while wake is in flight → must NOT post a stale notice.
        let resolveWake!: (v: boolean) => void
        const h1 = makeHarness({
            delayMs: 1_000,
            wake: () => new Promise<boolean>((resolve) => { resolveWake = resolve })
        })
        h1.addSession('leader-1', { active: false })
        const m1 = h1.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h1.now() - 5_000 } } }
        })
        h1.service.sweep()
        expect(h1.wakes).toEqual(['leader-1'])
        m1.agentState = { requests: {} }
        resolveWake(true)
        await flush()
        expect(h1.sent).toHaveLength(0)

        // Case B: wake resumes leader under a new id (`leader-2`) and updates member.groupLeaderId → posts to leader-2.
        const h2 = makeHarness({ delayMs: 1_000 })
        h2.addSession('leader-1', { active: false })
        const m2 = h2.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-2': { tool: 'Bash', arguments: {}, createdAt: h2.now() - 5_000 } } }
        })
        h2.wakeImpl = async () => {
            h2.addSession('leader-2', { active: true })
            h2.sessions.delete('leader-1')
            m2.metadata = { ...m2.metadata, groupLeaderId: 'leader-2' }
            return true
        }
        h2.service.sweep()
        await flush()
        expect(h2.wakes).toEqual(['leader-1'])
        expect(h2.sent).toHaveLength(1)
        expect(h2.sent[0]!.sessionId).toBe('leader-2')
    })

    it('backs off when waking the leader fails and retries immediately when a machine comes back', async () => {
        let canWake = false
        const h = makeHarness({ delayMs: 1_000, wake: () => canWake })
        h.addSession('leader-1', { active: false })
        h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })

        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual(['leader-1'])
        expect(h.sent).toHaveLength(0)

        // 5 s later: still backed off, does not hammer wake.
        h.advance(5_000)
        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual(['leader-1'])

        // Machine reconnects → retryDeferred clears backoff and succeeds.
        canWake = true
        h.service.retryDeferred()
        await flush()
        expect(h.wakes).toEqual(['leader-1', 'leader-1'])
        expect(h.sent).toHaveLength(1)
    })

    it('ignores ungrouped sessions, inactive members, archived leaders, and cross-namespace leaders', async () => {
        const h = makeHarness({ delayMs: 1_000 })
        const old = h.now() - 5_000
        h.addSession('archived-leader', { active: false, metadata: { name: 'Archived', lifecycleState: 'archived' } })
        h.addSession('other-ns-leader', { namespace: 'other', metadata: { name: 'Other NS' } })
        h.addSession('ungrouped', { agentState: { requests: { r1: { tool: 'Bash', arguments: {}, createdAt: old } } } })
        h.addSession('inactive-member', {
            active: false,
            metadata: { name: 'Dead', groupLeaderId: 'archived-leader' },
            agentState: { requests: { r2: { tool: 'Bash', arguments: {}, createdAt: old } } }
        })
        h.addSession('member-of-archived', {
            metadata: { name: 'Orphan', groupLeaderId: 'archived-leader' },
            agentState: { requests: { r3: { tool: 'Bash', arguments: {}, createdAt: old } } }
        })
        h.addSession('member-cross-ns', {
            namespace: 'default',
            metadata: { name: 'Cross', groupLeaderId: 'other-ns-leader' },
            agentState: { requests: { r4: { tool: 'Bash', arguments: {}, createdAt: old } } }
        })

        h.service.sweep()
        await flush()
        expect(h.wakes).toHaveLength(0)
        expect(h.sent).toHaveLength(0)
    })

    it('falls back to first-observed time when a request has no createdAt, without resetting on updatedAt bumps', async () => {
        const h = makeHarness({ delayMs: 60_000 })
        h.addSession('leader-1')
        const m = h.addSession('member-1', {
            metadata: { name: 'Legacy', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-legacy': { tool: 'Bash', arguments: {} } } }
        })

        h.service.observe('member-1')
        h.advance(30_000)
        m.updatedAt = h.now()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(0)

        h.advance(30_000)
        m.updatedAt = h.now()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]!.localId).toBe(buildGroupMemberWaitingLocalId('member-1', 'perm-legacy'))
    })

    it('does not post again in this process when the notice is removed from the leader while the request stays pending', async () => {
        const h = makeHarness({ delayMs: 1_000 })
        h.addSession('leader-1')
        h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)

        // The user cancels the queued notice (a rewind removes it the same way).
        const db = (h.store as unknown as { db: import('bun:sqlite').Database }).db
        db.prepare('DELETE FROM messages WHERE session_id = ? AND local_id = ?').run('leader-1', buildGroupMemberWaitingLocalId('member-1', 'perm-1'))

        h.advance(5_000)
        h.service.sweep()
        await flush()
        const member = h.sessions.get('member-1')!
        member.active = false
        h.service.observe(member.id)
        h.service.sweep()
        member.active = true
        h.advance(5_000)
        h.service.observe(member.id)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })

    it('follows a leader that an OpenCode /clear continues in a replacement session, without re-posting', async () => {
        const h = makeHarness({ delayMs: 1_000 })
        // The clear is reserved: the old row is still the live session, and a message for it lands on the replacement.
        h.addSession('leader-1', {
            metadata: { name: 'Leader', opencodeClearOperation: { replacementSessionId: 'leader-2', state: 'reserved' } }
        })
        h.addSession('leader-2', { active: false, metadata: { name: 'Leader' } })
        h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })

        h.service.sweep()
        await flush()
        expect(h.sent.map((entry) => entry.sessionId)).toEqual(['leader-2'])
        // Every sweep looks again, and finds the notice where it landed.
        h.advance(5_000)
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        // So does a hub that restarted, which has nothing in memory: the message is the record. It is not
        // asked for again every sweep, which is what looking on the old row would make happen.
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.attempts).toBe(1)
        expect(h.wakes).toEqual([])

        // The clear completed: the old row is archived, the leader carries on in the replacement.
        const old = h.sessions.get('leader-1')!
        old.active = false
        old.metadata = {
            name: 'Leader',
            lifecycleState: 'archived',
            supersededBySessionId: 'leader-2',
            opencodeClearOperation: { replacementSessionId: 'leader-2', state: 'completed' }
        }
        h.sessions.get('leader-2')!.active = true
        h.sessions.get('member-1')!.agentState = {
            requests: { 'perm-2': { tool: 'Write', arguments: {}, createdAt: h.now() - 5_000 } }
        }
        h.service.sweep()
        await flush()
        expect(h.sent.map((entry) => [entry.sessionId, entry.localId])).toEqual([
            ['leader-2', buildGroupMemberWaitingLocalId('member-1', 'perm-1')],
            ['leader-2', buildGroupMemberWaitingLocalId('member-1', 'perm-2')]
        ])
    })

    it('does not alert for an asynchronous question that lets the member keep working', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('leader', { active: false })
        h.addSession('member', {
            metadata: { groupLeaderId: 'leader' },
            agentState: { requests: { q: { tool: 'request_user_input', arguments: { isBlocking: false } } } }
        })
        h.service.observe('member')
        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual([])
        expect(h.sent).toEqual([])
    })

    it('rejects cross-namespace and cyclic redirects before waking or sending', async () => {
        for (const badTarget of ['other', 'leader', 'middle', 'missing']) {
            const h = makeHarness({ delayMs: 0 })
            h.addSession('leader', { active: false, metadata: { supersededBySessionId: 'middle' } })
            h.addSession('middle', { active: false, metadata: { supersededBySessionId: badTarget } })
            h.addSession('other', { active: false, namespace: 'other' })
            h.addSession('member', {
                metadata: { groupLeaderId: 'leader' },
                agentState: { requests: { req: { tool: 'Bash', arguments: {} } } }
            })
            h.service.sweep()
            await flush()
            expect(h.wakes).toEqual([])
            expect(h.attempts).toBe(0)
            expect(() => h.store.addMessageForCurrentSession('leader', { role: 'user' }, 'invalid')).toThrow()
            expect(h.store.messages.getMessages('other')).toEqual([])
        }
    })

    it('wakes the latest leader after two clears and checks consumed notices on older rows after restart', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('leader', { active: false, metadata: { lifecycleState: 'archived', supersededBySessionId: 'second' } })
        h.addSession('second', { active: false, metadata: { lifecycleState: 'archived', supersededBySessionId: 'latest' } })
        h.addSession('latest', { active: false })
        const id = buildGroupMemberWaitingLocalId('member', 'seen')
        h.store.messages.addMessage('leader', { role: 'user', content: { type: 'text', text: 'old notice' } }, id)
        h.store.messages.markMessagesInvoked('leader', [id], h.now())
        h.addSession('member', {
            metadata: { groupLeaderId: 'leader' },
            agentState: { requests: { seen: { tool: 'Read', arguments: {} }, fresh: { tool: 'Edit', arguments: {} } } }
        })
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual(['latest'])
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]).toMatchObject({ sessionId: 'latest', localId: buildGroupMemberWaitingLocalId('member', 'fresh') })
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.attempts).toBe(1)
    })

    it('finds an already consumed notice in the native history of a retired leader after restart', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('current')
        h.addSession('history')
        h.addSession('middle', { metadata: { supersededBySessionId: 'current' } })
        h.addSession('another', { namespace: 'other' })
        h.addSession('member', {
            metadata: { groupLeaderId: 'current' },
            agentState: { requests: {
                seen: { tool: 'Read', arguments: {} }, earlier: { tool: 'Read', arguments: {} }, fresh: { tool: 'Edit', arguments: {} }
            } }
        })
        h.store.sessionRedirects.record('old', 'history', 'default', { messageTargetId: 'current' })
        for (const [location, request] of [['history', 'seen'], ['middle', 'earlier'], ['another', 'fresh']]) {
            const id = buildGroupMemberWaitingLocalId('member', request)
            h.store.messages.addMessage(location, { role: 'user', content: { type: 'text', text: 'notice' } }, id)
            h.store.messages.markMessagesInvoked(location, [id], h.now())
        }
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent.map(msg => msg.localId)).toEqual([buildGroupMemberWaitingLocalId('member', 'fresh')])
    })

    it('deduplicates an inherited request after member id rotation and restart', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('leader')
        const member = h.addSession('old', {
            metadata: { groupLeaderId: 'leader' }, agentState: { requests: { q: { tool: 'Read', arguments: {} } } }
        })
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        h.sessions.delete('old')
        h.store.sessions.deleteSession('old', 'default')
        h.addSession('current', { metadata: member.metadata, agentState: member.agentState })
        h.store.sessionRedirects.record('old', 'current', 'default')
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.attempts).toBe(1)
        h.store.messages.markMessagesInvoked('leader', [h.sent[0]!.localId], h.now())
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })

    it('remembers the consumed notice after deleting the old leader transcript and restarting', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('old')
        h.addSession('current')
        const member = h.addSession('member', {
            metadata: { groupLeaderId: 'old' },
            agentState: { requests: { q: { tool: 'Read', arguments: {}, createdAt: 1 } } }
        })
        h.service.sweep()
        await flush()
        h.store.messages.markMessagesInvoked('old', [h.sent[0]!.localId], h.now())
        h.store.retireSession('old', 'default')
        h.sessions.delete('old')
        member.metadata = { groupLeaderId: 'current' }
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
        expect(h.store.messages.hasConsumedSystemMessage('other', h.sent[0]!.localId)).toBe(false)
    })

    it.each([false, true])('notifies once per request when the same member reuses an id (restart: %s)', async restart => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('leader')
        const state = (createdAt: number) => ({ requests: { q: { tool: 'Read', arguments: {}, createdAt } } })
        const member = h.addSession('member', { metadata: { groupLeaderId: 'leader' }, agentState: state(1) })
        for (const createdAt of [1, 2, 3]) {
            member.agentState = state(createdAt)
            h.service.sweep()
            await flush()
            expect(h.sent).toHaveLength(createdAt)
            h.store.messages.markMessagesInvoked('leader', [h.sent.at(-1)!.localId], h.now())
            if (restart) h.restart()
            h.service.sweep()
            await flush()
            expect(h.sent).toHaveLength(createdAt)
        }
        expect(new Set(h.sent.map(item => item.localId)).size).toBe(3)
    })

    it('recognizes a new instance of the same tool after member rotation', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('leader')
        const add = (id: string, createdAt: number) => h.addSession(id, {
            metadata: { groupLeaderId: 'leader' },
            agentState: { requests: { q: { tool: 'Read', arguments: { path: id }, createdAt } } }
        })
        add('old', 1)
        h.service.sweep()
        await flush()
        h.store.messages.markMessagesInvoked('leader', [h.sent[0]!.localId], h.now())
        h.sessions.delete('old')
        h.store.sessions.deleteSession('old', 'default')
        add('new', 2)
        h.store.sessionRedirects.record('old', 'new', 'default')
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent.map(m => m.localId)).toEqual(['old', 'new'].map(id => buildGroupMemberWaitingLocalId(id, 'q')))
    })

    it.each([true, false])('notifies a new member when a different tool reuses a request id (consumed: %s)', async consumed => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('leader')
        const add = (id: string, tool: string) => h.addSession(id, {
            metadata: { groupLeaderId: 'leader' }, agentState: { requests: { q: { tool, arguments: {} } } }
        })
        add('old', 'Read')
        h.service.sweep()
        await flush()
        if (consumed) h.store.messages.markMessagesInvoked('leader', [h.sent[0]!.localId], h.now())
        h.sessions.delete('old')
        h.store.sessions.deleteSession('old', 'default')
        add('current', 'Write')
        h.store.sessionRedirects.record('old', 'current', 'default')
        if (consumed) h.restart()
        h.service.sweep()
        await flush()
        expect(h.sent.map(msg => msg.localId)).toEqual(['old', 'current'].map(id => buildGroupMemberWaitingLocalId(id, 'q')))
        expect(h.sent[1]?.text).toContain('permission for Write')
        h.restart()
        h.service.sweep()
        await flush()
        expect(h.attempts).toBe(2)
    })

    it('retries a queued notice after disconnect without inserting another copy, even after restart', async () => {
        const h = makeHarness({ delayMs: 0 })
        const leader = h.addSession('leader')
        h.addSession('worker', { metadata: { groupLeaderId: 'leader' }, agentState: { requests: { q: { tool: 'Read', arguments: {} } } } })
        h.service.sweep()
        await flush()
        leader.active = false
        h.wakeImpl = () => false
        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual(['leader'])
        h.service.sweep()
        await flush()
        expect(h.wakes).toHaveLength(1)
        h.restart()
        h.wakeImpl = () => { leader.active = true; return true }
        h.service.retryDeferred()
        await flush()
        expect(h.wakes).toEqual(['leader', 'leader'])
        expect(h.attempts).toBe(1)
        h.store.messages.markMessagesInvoked('leader', [h.sent[0]!.localId], h.now())
        leader.active = false
        h.restart()
        h.service.retryDeferred()
        await flush()
        expect(h.wakes).toHaveLength(2)
        expect(h.attempts).toBe(1)
    })

    it('does not resume a reserved replacement when the source has missed a heartbeat', async () => {
        const h = makeHarness({ delayMs: 0 })
        h.addSession('old', { active: false, metadata: { opencodeClearOperation: { state: 'reserved', replacementSessionId: 'reserved' } } })
        h.addSession('reserved', { active: false })
        h.addSession('member', { metadata: { groupLeaderId: 'old' }, agentState: { requests: { q: { tool: 'Read', arguments: {} } } } })
        h.service.sweep()
        await flush()
        expect(h.wakes).toEqual([])
        expect(h.sent).toEqual([])
    })

    it('follows a completed clear through a durable merge without crossing namespaces or looping', async () => {
        for (const [target, ns, expected] of [['current', 'default', 1], ['current', 'other', 0], ['old', 'default', 0]] as const) {
            const h = makeHarness({ delayMs: 0 })
            h.addSession('old', { active: false, metadata: { supersededBySessionId: 'merged', lifecycleState: 'archived' } })
            h.addSession('current', { active: false })
            h.store.sessionRedirects.record('merged', target, ns)
            h.addSession('member', { metadata: { groupLeaderId: 'old' }, agentState: { requests: { q: { tool: 'Read', arguments: {} } } } })
            h.service.sweep()
            await flush()
            expect(h.wakes).toEqual(expected ? ['current'] : [])
            expect(h.sent.map(item => item.sessionId)).toEqual(expected ? ['current'] : [])
        }
    })

    it('leaves no backoff behind when the request is answered while a failed wake is out', async () => {
        let resolveWake!: (value: boolean) => void
        const h = makeHarness({ delayMs: 1_000, wake: () => new Promise<boolean>((resolve) => { resolveWake = resolve }) })
        h.addSession('leader-1', { active: false })
        const member = h.addSession('member-1', {
            metadata: { name: 'Worker', groupLeaderId: 'leader-1' },
            agentState: { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        })
        h.service.sweep()
        member.agentState = { requests: {} }
        h.service.observe('member-1')
        resolveWake(false)
        await flush()
        expect(h.sent).toHaveLength(0)

        // The same request id is raised again later, and has waited long enough: it is a new request,
        // not one still in backoff for the failure above.
        h.wakeImpl = () => true
        h.advance(1_000)
        member.agentState = { requests: { 'perm-1': { tool: 'Bash', arguments: {}, createdAt: h.now() - 5_000 } } }
        h.service.sweep()
        await flush()
        expect(h.sent).toHaveLength(1)
    })
})
