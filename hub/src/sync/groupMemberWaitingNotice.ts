import { createHash } from 'node:crypto'
import { computePendingRequests, type AgentState, type PendingRequest } from '@hapi/protocol'
import { stripTerminalControls } from '@hapi/protocol/peerDisplayTitle'
import type { Store } from '../store'
import { clearInProgress, resolveMessageTargetChain } from '../store/messageTarget'

/**
 * Group-member waiting notices: when a member session has been blocked on a
 * permission or question request for a while, the hub posts one short notice
 * into its group leader's session (waking the leader if inactive).
 *
 * The approval itself stays in the member's session — the leader only relays
 * which session the user needs to open and cannot answer the request.
 *
 * Each notice is posted with a deterministic
 * `localId` (scoped to the request instance if an id is reused), so looking that
 * up in the leader's transcript prevents a second notice, across hub restarts
 * and leader session merges too. Deleting history preserves these keys
 * against the member. In this process a notice also counts as
 * posted when its message is gone from the transcript, so one the user
 * cancelled from the queue is not posted again while the request stays pending.
 */

export const GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX = 'hapi-member-waiting:'

/** How long a member's request must stay pending before notifying its leader. */
export const MEMBER_WAITING_NOTICE_DELAY_MS = 60_000

const RETRY_BASE_MS = 15_000
const RETRY_MAX_MS = 300_000

export function buildGroupMemberWaitingLocalId(memberSessionId: string, requestId: string): string {
    return `${GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX}${memberSessionId}:${requestId}`
}

export function isGroupMemberWaitingLocalId(localId: string | null | undefined): boolean {
    return typeof localId === 'string' && localId.startsWith(GROUP_MEMBER_WAITING_LOCAL_ID_PREFIX)
}

export function formatGroupMemberWaitingMessage(options: {
    memberSessionId: string
    memberName: string
    request: Pick<PendingRequest, 'id' | 'kind' | 'tool'>
}): string {
    const label = stripTerminalControls(options.memberName).slice(0, 120).replace(/[\[\]\\]/g, '\\$&')
    const link = `"[${label}](/sessions/${encodeURIComponent(options.memberSessionId)})"`
    const tool = stripTerminalControls(options.request.tool)
    const requestId = stripTerminalControls(options.request.id)
    const what = options.request.kind === 'input'
        ? `an answer (${tool})`
        : `permission for ${tool}`
    return `[hapi notice] Member ${link} has been waiting on ${what} (request ${requestId}). `
        + 'Check the request ID with inspect_peer. If still pending, tell the user which session to open. '
        + 'You cannot answer it here.'
}

export type MemberWaitingSessionView = {
    id: string
    namespace: string
    active: boolean
    updatedAt: number
    metadata?: {
        name?: string | null
        groupLeaderId?: string | null
        lifecycleState?: string | null
        supersededBySessionId?: string | null
        opencodeClearOperation?: { replacementSessionId?: string; state?: string } | null
    } | null
    agentState?: AgentState | null
}

export type GroupMemberWaitingNoticeDeps = {
    store: Pick<Store, 'messages' | 'sessionRedirects'>
    getSession: (sessionId: string) => MemberWaitingSessionView | null
    getSessions: () => readonly MemberWaitingSessionView[]
    /** Resume the leader if inactive; false when that could not be done right now. */
    wake: (sessionId: string) => Promise<boolean>
    sendMessage: (sessionId: string, payload: { text: string; localId: string; memberWaitingFor: string }) => Promise<void>
    delayMs?: number
    now?: () => number
    log?: (message: string, detail: Record<string, unknown>) => void
}

type EligibleNotice = {
    member: MemberWaitingSessionView
    /** Start a write at the original id so SQLite revalidates every redirect. */
    leader: MemberWaitingSessionView
    wakeId: string | null
    queued: boolean
    request: PendingRequest
    memberWaitingFor: string
    localId: string
}

function blockingRequests(session: MemberWaitingSessionView): PendingRequest[] {
    return computePendingRequests(session.agentState, session.updatedAt, Number.MAX_SAFE_INTEGER)
        .filter(request => !request.nonBlocking)
}

// Runners can reuse request ids, even in the same session. Do not include
// permission arguments or the mutable display fallback for missing createdAt.
function noticeSubject(member: MemberWaitingSessionView, request: PendingRequest): string {
    const raised = member.agentState?.requests?.[request.id]?.createdAt
    return JSON.stringify([request.kind, request.tool, raised ?? null])
}

function noticeKey(member: MemberWaitingSessionView, request: PendingRequest, id = member.id): string {
    return id + ':' + JSON.stringify([request.id, noticeSubject(member, request)])
}

export class GroupMemberWaitingNoticeService {
    private disposed = false
    private readonly firstSeenAt = new Map<string, number>()
    // An enqueued notice can still need a wake. If it disappears, respect
    // the user's cancellation or rewind for the lifetime of this request.
    private readonly enqueued = new Set<string>()
    private readonly settled = new Set<string>()
    private readonly retryAfter = new Map<string, number>()
    private readonly failures = new Map<string, number>()
    private readonly inFlight = new Set<string>()

    constructor(private readonly deps: GroupMemberWaitingNoticeDeps) {}

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private delayMs(): number {
        return this.deps.delayMs ?? MEMBER_WAITING_NOTICE_DELAY_MS
    }

    /** Record newly-seen pending requests on one session and clear any that resolved. */
    observe(sessionId: string): void {
        const session = this.deps.getSession(sessionId)
        const now = this.now()
        const prefix = `${sessionId}:`
        if (!session || !session.metadata?.groupLeaderId) {
            this.pruneWithPrefix(prefix)
            return
        }
        const pending = blockingRequests(session)
        const liveKeys = new Set<string>()
        for (const req of pending) {
            const key = noticeKey(session, req)
            liveKeys.add(key)
            // A heartbeat gap does not end an outstanding request. Keep its
            // cancellation and delivery state, but do not wake anyone.
            if (!session.active) continue
            if (!this.firstSeenAt.has(key)) this.firstSeenAt.set(key, now)
            this.maybeDeliver(session, req, now)
        }
        for (const key of [...this.firstSeenAt.keys()]) {
            if (key.startsWith(prefix) && !liveKeys.has(key) && !this.inFlight.has(key)) {
                this.forgetKey(key)
            }
        }
    }

    /** Periodic scan (piggybacked on SyncEngine's 5s inactivity tick). */
    sweep(): void {
        const now = this.now()
        const liveKeys = new Set<string>()
        for (const session of this.deps.getSessions()) {
            const leaderId = session.metadata?.groupLeaderId?.trim()
            if (!leaderId || leaderId === session.id) continue
            const pending = blockingRequests(session)
            for (const req of pending) {
                const key = noticeKey(session, req)
                liveKeys.add(key)
                if (!session.active) continue
                if (!this.firstSeenAt.has(key)) this.firstSeenAt.set(key, now)
                this.maybeDeliver(session, req, now)
            }
        }
        for (const key of [...this.firstSeenAt.keys()]) {
            if (!liveKeys.has(key) && !this.inFlight.has(key)) {
                this.forgetKey(key)
            }
        }
    }

    /** A machine came back online: clear retry backoff and scan immediately. */
    retryDeferred(): void {
        this.retryAfter.clear()
        this.failures.clear()
        this.sweep()
    }

    dispose(): void {
        this.disposed = true
        this.firstSeenAt.clear()
        this.enqueued.clear()
        this.settled.clear()
        this.retryAfter.clear()
        this.failures.clear()
        this.inFlight.clear()
    }

    private pruneWithPrefix(prefix: string): void {
        for (const key of [...this.firstSeenAt.keys()]) {
            if (key.startsWith(prefix) && !this.inFlight.has(key)) {
                this.forgetKey(key)
            }
        }
    }

    private forgetKey(key: string): void {
        this.firstSeenAt.delete(key)
        this.enqueued.delete(key)
        this.settled.delete(key)
        this.retryAfter.delete(key)
        this.failures.delete(key)
    }

    private waitingSince(member: MemberWaitingSessionView, request: PendingRequest, key: string, now: number): number {
        const seenAt = this.firstSeenAt.get(key) ?? now
        const rawCreatedAt = member.agentState?.requests?.[request.id]?.createdAt
        if (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt)) {
            return Math.min(rawCreatedAt, seenAt)
        }
        return seenAt
    }

    private maybeDeliver(member: MemberWaitingSessionView, request: PendingRequest, now: number): void {
        const key = noticeKey(member, request)
        if (this.inFlight.has(key) || this.settled.has(key)) return
        const retryAt = this.retryAfter.get(key)
        if (retryAt !== undefined && now < retryAt) return
        if (now - this.waitingSince(member, request, key, now) < this.delayMs()) return
        void this.deliver(member.id, request.id, key)
    }

    private resolveEligible(memberSessionId: string, requestId: string, key: string): EligibleNotice | null {
        const member = this.deps.getSession(memberSessionId)
        if (!member || !member.active) return null
        const leaderId = member.metadata?.groupLeaderId?.trim()
        if (!leaderId || leaderId === member.id) return null
        const leader = this.deps.getSession(leaderId)
        if (!leader || leader.namespace !== member.namespace) return null
        if (leader.metadata?.groupLeaderId) return null
        const chain = resolveMessageTargetChain(leader, id => this.deps.getSession(id), this.deps.store.sessionRedirects)
        if (!chain || chain.some(row => row.id === member.id || row.metadata?.groupLeaderId)) return null
        const target = chain[chain.length - 1]!
        if (target.metadata?.lifecycleState === 'archived') return null
        const request = blockingRequests(member).find(item => item.id === requestId)
        if (!request || noticeKey(member, request) !== key) return null
        const memberWaitingFor = noticeSubject(member, request)
        // A member's request may have moved to another session id. Consumed
        // notices stay in the old leader's history across /clear, but the
        // unconsumed queue travels to the new one.
        const sources = this.deps.store.sessionRedirects.mergedSources(member.id, member.namespace)
        const identities = [member.id, ...sources]
        const queuedBeforeMerge = identities.some(id => this.enqueued.has(noticeKey(member, request, id)))
        let queued = false
        let localId = buildGroupMemberWaitingLocalId(member.id, request.id)
        for (const id of identities) {
            const base = buildGroupMemberWaitingLocalId(id, request.id)
            const previous = this.deps.store.messages.memberWaitingFor(member.namespace, base)
            let noticeId = base
            if (previous !== memberWaitingFor) {
                const suffix = createHash('sha256').update(memberWaitingFor).digest('hex').slice(0, 16)
                const instance = base + ':' + suffix
                if (previous !== undefined || this.deps.store.messages.memberWaitingFor(member.namespace, instance) === memberWaitingFor) {
                    noticeId = instance
                }
            }
            if (id === member.id) localId = noticeId
            if (this.deps.store.messages.hasConsumedSystemMessage(member.namespace, noticeId)) {
                this.settled.add(key)
                return null
            }
            for (const row of chain) {
                const { status } = this.deps.store.messages.lookupQueuedMessage(row.id, noticeId)
                if (status === 'invoked') {
                    this.settled.add(key)
                    return null
                }
                if (status === 'dispatching' || status === 'indeterminate') return null
                if (status === 'queued') queued = true
            }
        }
        if (queued) {
            this.enqueued.add(key)
        } else if (queuedBeforeMerge) {
            this.settled.add(key)
            return null
        }
        const running = chain.some(row => row.active && !row.metadata?.supersededBySessionId)
        if (!running && chain.some(clearInProgress)) return null
        if (queued && running) return null
        return { member, leader, wakeId: running ? null : target.id, request, memberWaitingFor, localId, queued }
    }

    private recordBackoff(key: string, reason: string, memberSessionId: string, requestId: string): void {
        const count = (this.failures.get(key) ?? 0) + 1
        this.failures.set(key, count)
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.min(count - 1, 5)))
        this.retryAfter.set(key, this.now() + delay)
        this.deps.log?.('[group-member-waiting-notice] delivery deferred', {
            memberSessionId,
            requestId,
            reason,
            retryInMs: delay
        })
    }

    private async deliver(memberSessionId: string, requestId: string, key: string): Promise<void> {
        if (this.disposed || this.inFlight.has(key)) return
        this.inFlight.add(key)
        try {
            const initial = this.resolveEligible(memberSessionId, requestId, key)
            if (!initial) return
            if (initial.wakeId) {
                const woke = await this.deps.wake(initial.wakeId)
                if (!woke) {
                    this.deferOrFail(key, 'leader_not_active', memberSessionId, requestId)
                    return
                }
            }
            // A resumed runner replays the existing queue row itself. Keep
            // backoff if the runner immediately drops again before consuming.
            if (initial.queued) {
                this.retryAfter.set(key, this.now() + RETRY_BASE_MS)
                return
            }
            // Re-check after any await: the user may have answered the request meanwhile, the member may have
            // gone away, or the leader may have been replaced.
            if (this.disposed) return
            const live = initial.wakeId ? this.resolveEligible(memberSessionId, requestId, key) : initial
            if (!live || live.queued || (live.wakeId && live.wakeId !== initial.wakeId)) return
            const memberName = live.member.metadata?.name?.trim() || live.member.id.slice(0, 8)
            const text = formatGroupMemberWaitingMessage({
                memberSessionId: live.member.id,
                memberName,
                request: live.request
            })
            await this.deps.sendMessage(live.leader.id, { text, localId: live.localId, memberWaitingFor: live.memberWaitingFor })
            this.enqueued.add(key)
            this.retryAfter.delete(key)
            this.failures.delete(key)
        } catch (error) {
            this.deferOrFail(key, error instanceof Error ? error.message : String(error), memberSessionId, requestId)
        } finally {
            this.inFlight.delete(key)
        }
    }

    /**
     * A notice that could not go out is tried again later, unless the request was answered
     * meanwhile: then there is nothing left to try for, and nothing is kept for it.
     */
    private deferOrFail(key: string, reason: string, memberSessionId: string, requestId: string): void {
        const member = this.deps.getSession(memberSessionId)
        if (member && blockingRequests(member).some(request => noticeKey(member, request) === key)) {
            this.recordBackoff(key, reason, memberSessionId, requestId)
        } else {
            this.forgetKey(key)
        }
    }
}
