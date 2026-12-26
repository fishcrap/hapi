import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import type { SessionReceipt, SessionReceiptKind, SessionReceiptOutcome, SessionReceiptState } from '@hapi/protocol'
import { prepareCached } from './statementCache'

/**
 * Receipts: "when this session's turn ends, post its reply back into that
 * one". Registered by the session that sent the message (ping_peer /
 * spawn_peer with `replyVia: 'hub'`), kept by the hub until delivered, so
 * the reply survives the sender's process exiting, a runner restart and a
 * hub restart. The hub owns the waiting; nothing here polls the model.
 */

export type StoredSessionReceipt = SessionReceipt & {
    /** Persisted once the child's reply is settled so delivery retries survive a hub restart. */
    outcome: SessionReceiptOutcome | null
    /** Frozen when the original turn settles. Later steers belong to a different turn. */
    steerIds?: string[]
    /** A task and its correction may be awaiting the same physical reply. */
    deliveryReceiptId?: string
}

type DbReceiptRow = {
    id: string
    child_session_id: string
    parent_session_id: string
    task_local_id: string
    kind: string
    state: string
    created_at: number
    delivered_at: number | null
    outcome_json: string | null
}

const RECEIPT_COLUMNS = 'id, child_session_id, parent_session_id, task_local_id, kind, state, created_at, delivered_at, outcome_json'

export const SESSION_RECEIPTS_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS session_receipts (
        id TEXT PRIMARY KEY,
        child_session_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        task_local_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        outcome_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_receipts_child
        ON session_receipts(child_session_id, state);
    CREATE INDEX IF NOT EXISTS idx_session_receipts_parent
        ON session_receipts(parent_session_id, state);
`

function parseOutcome(parsed: Record<string, unknown>): SessionReceiptOutcome | null {
    if (parsed.type === 'replied' && typeof parsed.text === 'string') return { type: 'replied', text: parsed.text }
    if (parsed.type === 'no-reply') {
        return parsed.reason === 'mixed-batch' ? { type: 'no-reply', reason: 'mixed-batch' } : { type: 'no-reply' }
    }
    if (parsed.type === 'canceled') return { type: 'canceled' }
    if (parsed.type === 'died' && typeof parsed.reason === 'string') return { type: 'died', reason: parsed.reason }
    return null
}

export function toPublicSessionReceipt(receipt: StoredSessionReceipt): SessionReceipt {
    return {
        id: receipt.id,
        childSessionId: receipt.childSessionId,
        parentSessionId: receipt.parentSessionId,
        taskLocalId: receipt.taskLocalId,
        kind: receipt.kind,
        state: receipt.state,
        createdAt: receipt.createdAt,
        deliveredAt: receipt.deliveredAt
    }
}

export function toSessionReceipt(row: DbReceiptRow): SessionReceipt {
    return {
        id: row.id,
        childSessionId: row.child_session_id,
        parentSessionId: row.parent_session_id,
        taskLocalId: row.task_local_id,
        kind: row.kind as SessionReceiptKind,
        state: row.state as SessionReceiptState,
        createdAt: row.created_at,
        deliveredAt: row.delivered_at
    }
}

function toStoredSessionReceipt(row: DbReceiptRow): StoredSessionReceipt {
    const receipt = toSessionReceipt(row)
    if (row.outcome_json) {
        try {
            const parsed = JSON.parse(row.outcome_json) as Record<string, unknown>
            return {
                ...receipt,
                outcome: parseOutcome(parsed),
                ...(Array.isArray(parsed.steerIds) && parsed.steerIds.every(id => typeof id === 'string')
                    ? { steerIds: parsed.steerIds as string[] } : {}),
                ...(typeof parsed.deliveryReceiptId === 'string' ? { deliveryReceiptId: parsed.deliveryReceiptId } : {})
            }
        } catch {
            // Corrupt JSON falls back to recomputing from the transcript.
        }
    }
    return { ...receipt, outcome: null }
}

export class SessionReceiptStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    /** Merges transfer both references before deleting the old row. Any
     * reference still left at deletion belongs to the retiring instance.
     * A later session may reuse its id, even in another namespace. */
    initializeOwnership(): void {
        this.db.exec(`
            CREATE TEMP TRIGGER invalidate_deleted_session_receipts BEFORE DELETE ON main.sessions
            BEGIN
                UPDATE session_receipts SET state = 'failed'
                WHERE (child_session_id = OLD.id OR parent_session_id = OLD.id)
                  AND state IN ('pending','delivering','delivered');
            END;
            UPDATE session_receipts SET state = 'failed'
            WHERE state IN ('pending','delivering','delivered') AND NOT EXISTS (
                SELECT 1 FROM sessions p JOIN sessions c ON c.namespace = p.namespace
                WHERE p.id = session_receipts.parent_session_id AND c.id = session_receipts.child_session_id
            );
        `)
    }

    /** A session id can be recycled between the task POST and the optional
     * receipt POST. Keep an opaque instance key on the prompt. Its owner
     * follows real merges and clears, and deletion revokes the key by FK. */
    callerInstance(parentId: string): string {
        const existing = prepareCached(this.db, 'SELECT id FROM peer_caller_instances WHERE session_id = ? LIMIT 1')
            .get(parentId) as { id: string } | null
        if (existing) return existing.id
        const id = randomUUID()
        prepareCached(this.db, 'INSERT INTO peer_caller_instances(id, session_id) VALUES (?, ?)').run(id, parentId)
        return id
    }

    resolveCaller(instance: string): string | null {
        const row = prepareCached(this.db, 'SELECT session_id FROM peer_caller_instances WHERE id = ?')
            .get(instance) as { session_id: string } | null
        return row?.session_id ?? null
    }

    /** Revalidate after async wake, translation and retry boundaries. */
    canDeliver(id: string, parentId: string): boolean {
        return !!prepareCached(this.db, `
            SELECT 1 FROM session_receipts r
            JOIN sessions p ON p.id = r.parent_session_id
            JOIN sessions c ON c.id = r.child_session_id AND c.namespace = p.namespace
            WHERE r.id = ? AND p.id = ? AND r.state IN ('pending','delivering','delivered')
        `).get(id, parentId)
    }

    private byId(id: string): DbReceiptRow | undefined {
        return prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts WHERE id = ?`
        ).get(id) as DbReceiptRow | undefined
    }

    get(id: string): StoredSessionReceipt | null {
        const row = this.byId(id)
        return row ? toStoredSessionReceipt(row) : null
    }

    /**
     * The receipt already answering the same message, if one exists: waiting,
     * mid-delivery, or already delivered. A delivered one stays for as long
     * as its task message is in the transcript, so a registration sent again
     * (after a lost response, or much later) finds it instead of starting a
     * second reply.
     */
    findLive(childSessionId: string, parentSessionId: string, taskLocalId: string): StoredSessionReceipt | null {
        const row = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE child_session_id = ? AND parent_session_id = ? AND task_local_id = ?
               AND state IN ('pending', 'delivering', 'delivered')
             ORDER BY created_at DESC LIMIT 1`
        ).get(childSessionId, parentSessionId, taskLocalId) as DbReceiptRow | undefined
        return row ? toStoredSessionReceipt(row) : null
    }

    recipientsForTask(childId: string, localId: string): string[] {
        const rows = prepareCached(this.db, `
            SELECT DISTINCT parent_session_id FROM session_receipts
            WHERE child_session_id = ? AND task_local_id = ?
        `).all(childId, localId) as { parent_session_id: string }[]
        return rows.map(row => row.parent_session_id)
    }

    insert(input: {
        childSessionId: string
        parentSessionId: string
        taskLocalId: string
        kind: SessionReceiptKind
        now: number
    }): StoredSessionReceipt {
        const id = randomUUID()
        prepareCached(this.db,
            `INSERT INTO session_receipts
                (id, child_session_id, parent_session_id, task_local_id, kind, state, created_at, delivered_at, outcome_json)
             VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`
        ).run(id, input.childSessionId, input.parentSessionId, input.taskLocalId, input.kind, input.now)
        const created = this.byId(id)
        if (!created) throw new Error('session receipt row missing after insert')
        return toStoredSessionReceipt(created)
    }

    /**
     * Persist the settled reply outcome before the first delivery/wake attempt.
     * First-write-wins so a later turn on the child cannot overwrite an
     * already-settled reply waiting for the parent to come back online.
     */
    recordOutcome(
        id: string,
        outcome: SessionReceiptOutcome,
        turn?: { steerIds: string[]; sameParent: (parentId: string) => boolean }
    ): boolean {
        // Every request in a corrected or batched turn sees the same final continuation row,
        // including when the turn produced no text. A separate turn has a
        // different row even if it eventually replies with the same words.
        const lastSteer = turn?.steerIds.at(-1)
        const candidates = lastSteer ? prepareCached(this.db, `
            SELECT peer.parent_session_id, COALESCE(json_extract(peer.outcome_json, '$.deliveryReceiptId'), peer.id) AS owner
            FROM session_receipts self JOIN session_receipts peer
              ON peer.child_session_id = self.child_session_id
            WHERE self.id = ? AND peer.id <> self.id AND peer.state IN ('pending', 'delivering', 'delivered')
              AND CASE WHEN json_valid(peer.outcome_json) THEN json_extract(peer.outcome_json, '$.steerIds[#-1]') END = ?
        `).all(id, lastSteer) as { parent_session_id: string; owner: string }[] : []
        const prior = candidates.find(candidate => turn?.sameParent(candidate.parent_session_id))
        const stored = {
            ...outcome,
            ...(turn?.steerIds.length ? { steerIds: turn.steerIds } : {}),
            ...(prior ? { deliveryReceiptId: prior.owner } : {})
        }
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET outcome_json = ?
             WHERE id = ? AND state IN ('pending', 'delivering') AND outcome_json IS NULL`
        ).run(JSON.stringify(stored), id)
        return result.changes > 0
    }

    listPendingForChild(childSessionId: string): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE child_session_id = ? AND state = 'pending' ORDER BY created_at ASC`
        ).all(childSessionId) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** Receipts already delivered for this child, created since `since`: a later turn may have more to say. */
    listDeliveredForChild(childSessionId: string, since: number): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE child_session_id = ? AND state = 'delivered' AND created_at >= ? ORDER BY created_at ASC`
        ).all(childSessionId, since) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** Every receipt already delivered and created since `since`. */
    listDelivered(since: number): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE state = 'delivered' AND created_at >= ? ORDER BY created_at ASC`
        ).all(since) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** The reply a delivered receipt last reported, replaced once a follow-up with a newer one went out. */
    updateDeliveredOutcome(id: string, outcome: SessionReceiptOutcome): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET outcome_json = json_patch(
                CASE WHEN json_valid(outcome_json) THEN outcome_json ELSE '{}' END, ?
             ) WHERE id = ? AND state = 'delivered'`
        ).run(JSON.stringify(outcome), id)
        return result.changes > 0
    }

    listPendingForParent(parentSessionId: string): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE parent_session_id = ? AND state = 'pending' ORDER BY created_at ASC`
        ).all(parentSessionId) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /**
     * Every receipt not settled yet, waiting or mid-delivery; read once at
     * hub start. A row left in `delivering` belongs to a process that died
     * while sending, so the start-up sweep has to see it to settle it.
     */
    listUnsettled(): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts WHERE state IN ('pending', 'delivering') ORDER BY created_at ASC`
        ).all() as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** Children a parent is still waiting on, newest first. */
    listPendingChildSessions(parentSessionId: string): string[] {
        const rows = prepareCached(this.db,
            `SELECT child_session_id FROM session_receipts
             WHERE parent_session_id = ? AND state IN ('pending', 'delivering') ORDER BY created_at DESC`
        ).all(parentSessionId) as Array<{ child_session_id: string }>
        return rows.map((row) => row.child_session_id)
    }

    /** Sessions still waiting on this child. */
    listPendingParentSessions(childSessionId: string): string[] {
        const rows = prepareCached(this.db,
            `SELECT DISTINCT parent_session_id FROM session_receipts
             WHERE child_session_id = ? AND state IN ('pending', 'delivering')`
        ).all(childSessionId) as Array<{ parent_session_id: string }>
        return rows.map((row) => row.parent_session_id)
    }

    /** Compare-and-set out of `pending`: two racing triggers deliver once. */
    claim(id: string): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'delivering' WHERE id = ? AND state = 'pending'`
        ).run(id)
        return result.changes > 0
    }

    /** Give a claimed receipt back, e.g. the parent's machine is offline. */
    release(id: string): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'pending' WHERE id = ? AND state = 'delivering'`
        ).run(id)
        return result.changes > 0
    }

    markDelivered(id: string, now: number): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'delivered', delivered_at = ? WHERE id = ? AND state = 'delivering'`
        ).run(now, id)
        return result.changes > 0
    }

    /**
     * Record that the reply went out, from whichever unsettled state the row
     * is in: for a previous attempt that persisted the message and then died
     * or failed before recording it (the message itself is the proof).
     */
    settleDelivered(id: string, now: number): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'delivered', delivered_at = ? WHERE id = ? AND state IN ('pending', 'delivering')`
        ).run(now, id)
        return result.changes > 0
    }

    /** Settle without a message (parent gone, or waited too long). */
    markUndeliverable(id: string, state: 'failed' | 'expired', now: number): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = ?, delivered_at = ? WHERE id = ? AND state IN ('pending', 'delivering')`
        ).run(state, now, id)
        return result.changes > 0
    }

    /**
     * Deletes receipts settled before `cutoff`. A delivered receipt stays as
     * long as its task message is still in the transcript so replaying
     * registration for that task returns the existing delivered receipt instead
     * of posting a second one.
     */
    deleteSettledBefore(cutoff: number): number {
        const result = prepareCached(this.db,
            `DELETE FROM session_receipts
             WHERE (state IN ('failed', 'expired') AND created_at < ?)
                OR (
                    state = 'delivered'
                    AND delivered_at < ?
                    AND NOT EXISTS (
                        SELECT 1 FROM messages m
                        WHERE m.session_id = session_receipts.child_session_id
                          AND m.local_id = session_receipts.task_local_id
                    )
                )`
        ).run(cutoff, cutoff)
        return result.changes
    }

    recoverMovedTask(id: string, fromId: string, toId: string): boolean {
        return prepareCached(this.db, `
            UPDATE session_receipts SET child_session_id = ?
            WHERE id = ? AND child_session_id = ? AND state = 'pending' AND outcome_json IS NULL
        `).run(toId, id, fromId).changes === 1
    }

    /** Only tasks that will actually move on clear/abort change workers.
     * Invoked tasks and their follow-ups still belong to the old transcript. */
    moveQueuedTasks(fromId: string, toId: string): void {
        prepareCached(this.db, `
            UPDATE session_receipts SET child_session_id = ?
            WHERE child_session_id = ? AND state = 'pending' AND outcome_json IS NULL
              AND task_local_id IN (
                SELECT local_id FROM messages WHERE session_id = ? AND invoked_at IS NULL
              )
        `).run(toId, fromId, fromId)
    }

    transferParent(fromId: string, toId: string): number {
        prepareCached(this.db, 'UPDATE peer_caller_instances SET session_id = ? WHERE session_id = ?').run(toId, fromId)
        return prepareCached(this.db,
            'UPDATE session_receipts SET parent_session_id = ? WHERE parent_session_id = ?'
        ).run(toId, fromId).changes
    }

    /** Desktop consolidation copies rows, whereas native merges move them.
     * Rebind the physical ids used for settled steer/answer deduplication
     * before deleting the source, preserving any shared delivery id. */
    private rebindCopiedSteers(fromId: string, toId: string): void {
        const rows = prepareCached(this.db, `
            SELECT id, outcome_json FROM session_receipts
            WHERE child_session_id = ? AND json_valid(outcome_json) AND instr(outcome_json, '"steerIds"') > 0
        `).all(fromId) as { id: string; outcome_json: string }[]
        if (!rows.length) return
        const find = prepareCached(this.db, `
            SELECT dst.id FROM messages src JOIN messages dst
            ON dst.session_id = ? AND dst.local_id = src.local_id WHERE src.session_id = ? AND src.id = ?
        `)
        for (const row of rows) {
            const data = JSON.parse(row.outcome_json) as { steerIds?: string[] }
            if (!Array.isArray(data.steerIds) || !data.steerIds.every(id => typeof id === 'string')) continue
            const mapped = data.steerIds.map(id =>
                (find.get(toId, fromId, id) as { id: string } | null)?.id ?? id)
            if (mapped.some((id, i) => id !== data.steerIds![i])) {
                prepareCached(this.db, 'UPDATE session_receipts SET outcome_json = ? WHERE id = ?')
                    .run(JSON.stringify({ ...data, steerIds: mapped }), row.id)
            }
        }
    }

    /** A merged-away session's receipts follow it to the surviving row. */
    transfer(fromSessionId: string, toSessionId: string, parentTargetId = toSessionId): number {
        this.rebindCopiedSteers(fromSessionId, toSessionId)
        const child = prepareCached(this.db,
            `UPDATE session_receipts SET child_session_id = ? WHERE child_session_id = ?`
        ).run(toSessionId, fromSessionId)
        return child.changes + this.transferParent(fromSessionId, parentTargetId)
    }
}
