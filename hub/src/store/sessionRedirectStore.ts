import type { Database } from 'bun:sqlite'

const MAX_REDIRECT_HOPS = 32

/**
 * Durable `old session id → surviving session id` pointers written when a
 * merge deletes a session row. Lets links, peer references and `--existing-
 * session-id` reopens of a merged-away id keep resolving after the row is gone.
 *
 * Rows are path-compressed on write (every pointer targets a live row at the
 * time it is written), so resolution is normally a single hop.
 */
export class SessionRedirectStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    /** Record that `oldId` was merged into `newId` (both in `namespace`). */
    record(
        oldId: string,
        newId: string,
        namespace: string,
        options: { now?: number; messageTargetId?: string } = {}
    ): void {
        if (oldId === newId) return
        const { now = Date.now(), messageTargetId = newId } = options
        this.db.transaction(() => {
            // A completed /clear can give the conversation and its old native
            // transcript different owners. Compress each path independently:
            // moving the history again must not move the conversation with it.
            this.db.prepare(`
                UPDATE session_redirects
                SET message_target_id = ?
                WHERE namespace = ? AND COALESCE(message_target_id, new_id) = ?
            `).run(messageTargetId, namespace, oldId)
            this.db.prepare(
                'UPDATE session_redirects SET new_id = ? WHERE new_id = ? AND namespace = ?'
            ).run(newId, oldId, namespace)
            // The survivor is a live row; a stale pointer away from it would be
            // shadowed anyway, and could form a cycle if it is merged back later.
            this.db.prepare(
                'DELETE FROM session_redirects WHERE old_id = ? AND namespace = ?'
            ).run(newId, namespace)
            this.db.prepare(`
                INSERT INTO session_redirects (old_id, new_id, message_target_id, namespace, created_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(old_id) DO UPDATE SET
                    new_id = excluded.new_id,
                    message_target_id = excluded.message_target_id,
                    namespace = excluded.namespace,
                    created_at = excluded.created_at
            `).run(oldId, newId, messageTargetId === newId ? null : messageTargetId, namespace, now)
        })()
    }

    /**
     * Follow redirects from `sessionId` within `namespace`. Returns the final
     * target id, or null when `sessionId` has no redirect in this namespace.
     * The caller still has to check that the returned row exists.
     */
    resolve(sessionId: string, namespace: string): string | null {
        const stmt = this.db.prepare(
            'SELECT new_id FROM session_redirects WHERE old_id = ? AND namespace = ?'
        )
        let current = sessionId
        let resolved: string | null = null
        const visited = new Set<string>([sessionId])
        for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
            const row = stmt.get(current, namespace) as { new_id: string } | null
            if (!row || visited.has(row.new_id)) break
            visited.add(row.new_id)
            current = row.new_id
            resolved = current
        }
        return resolved
    }

    /** For message routing and caller identity only. Ordinary links follow resolve(). */
    resolveForMessages(sessionId: string, namespace: string): string | null {
        const row = this.db.prepare(`
            SELECT COALESCE(message_target_id, new_id) AS target FROM session_redirects
            WHERE old_id = ? AND namespace = ?
              AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = ?)
        `).get(sessionId, namespace, sessionId) as { target: string } | null
        return row?.target ?? null
    }

    /** Consumed messages stay with the old native history across /clear. */
    separateHistories(sessionId: string, namespace: string): string[] {
        const rows = this.db.prepare(`
            SELECT DISTINCT r.new_id FROM session_redirects r
            JOIN sessions s ON s.id = r.new_id AND s.namespace = r.namespace
            WHERE r.namespace = ? AND r.message_target_id = ? AND r.new_id != r.message_target_id
              AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = r.old_id)
        `).all(namespace, sessionId) as Array<{ new_id: string }>
        return rows.map(row => row.new_id)
    }

    /** Existing rows win over historical redirects when an id is reused. */
    mergedSources(sessionId: string, namespace: string): string[] {
        const rows = this.db.prepare(`
            SELECT old_id FROM session_redirects r
            WHERE r.namespace = ? AND r.new_id = ?
              AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = r.old_id)
        `).all(namespace, sessionId) as Array<{ old_id: string }>
        return rows.map(row => row.old_id)
    }

    /** Drop redirects that lead to `sessionId` (used when that session is deleted for good). */
    deleteTargeting(sessionId: string, namespace: string): void {
        this.db.prepare(
            'DELETE FROM session_redirects WHERE new_id = ? AND namespace = ?'
        ).run(sessionId, namespace)
    }
}
