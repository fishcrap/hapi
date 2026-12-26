import type { Database } from 'bun:sqlite'

import { isObject } from '@hapi/protocol'
import { hasConversationMessageContent } from '@hapi/protocol/messages'
import { decodeMessageContent, encodeMessageContent } from './contentCodec'
import { prepareCached } from './statementCache'

import type { StoredMessage } from './types'
import {
    addMessage,
    upsertToolCallMessage,
    getLiveToolWork,
    syncNativeQueuedMessage,
    addImportedMessage,
    cancelQueuedMessage,
    deleteLiveReasoningSnapshots,
    deleteQueuedMessageById,
    claimIndeterminateMessage,
    lookupQueuedMessage,
    getMessages,
    getMessageByLocalId,
    getFirstMessages,
    getDeliverableMessagesAfter,
    getMessagesByPosition,
    getMessagesAfterPosition,
    getNewestMessagePosition,
    getMessageEpoch,
    getMessageRewriteEpoch,
    bumpMessageEpoch,
    getLocalMessageStates,
    getUninvokedLocalMessages,
    getMatureScheduledMessages,
    getImmediateQueuedLocalMessages,
    countFutureScheduledBySessionIds,
    countFutureScheduledLocalMessages,
    minFutureScheduledAtBySessionIds,
    countMessages,
    markMessagesInvoked,
    markMessagesSwept,
    markMessagesIndeterminate,
    markDispatchingMessagesIndeterminate,
    setMessagesDeliveryState,
    markUninvokedImmediateMessages,
    mergeSessionMessages,
    moveUninvokedScheduledMessages,
    moveUninvokedMessages,
    type CopyStoredMessageInput,
    copyMessageToSession as copyStoredMessageToSession,
    copyMessagesToSession as copyStoredMessagesToSession,
    addMessageSweepingLiveSnapshots,
    deleteLiveTextSnapshots,
    getAllMessages,
    getInvokedMessages,
    getMessagesAfterSeq,
    getMessagesPage,
    getMaxSeq,
    getMinSeq,
    getMessageSeqById,
    getMessageById,
    truncateMessagesFromLocalId,
    truncateOpenCodeRewind,
    type CancelQueuedMessageResult,
    type LookupQueuedMessageResult,
    type LocalMessageState,
    type MessagePosition,
    type UpsertToolCallResult,
    type AddMessageSweepResult,
} from './messages'
import {
    hasPotentiallyIncompleteMessageContent,
    indexMessageContent,
    searchMessageContent,
    searchMessageContentInSession,
    type MessageContentSearchMatch,
    type SessionMessageContentSearchResult
} from './messageContentSearch'

// Keep identifiers only. Older clients and windows that outlive the log
// still use the full authoritative page.
const WINDOW_CHANGE_LIMIT = 256

export class MessageStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    private tracksWindows = false

    // The cursor alone misses tool ticks and edits to queued messages. Track
    // changed IDs transactionally for windows a web client has actually read.
    // A delete or move invalidates the entire chain, as does restarting the Hub.
    getWindowVersion(sessionId: string): string {
        if (!this.tracksWindows) {
            const recordChange = `
                UPDATE message_window_tags SET revision = revision + 1 WHERE session_id = NEW.session_id;
                INSERT INTO message_window_changes (session_id, revision, message_id)
                    SELECT session_id, revision, NEW.id FROM message_window_tags WHERE session_id = NEW.session_id;
                DELETE FROM message_window_changes WHERE session_id = NEW.session_id AND revision <= (
                    SELECT revision - ${WINDOW_CHANGE_LIMIT} FROM message_window_tags WHERE session_id = NEW.session_id
                );
            `
            this.db.exec(`
                CREATE TEMP TABLE IF NOT EXISTS message_window_tags (
                    session_id TEXT PRIMARY KEY, tag TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
                ) WITHOUT ROWID;
                CREATE TEMP TABLE IF NOT EXISTS message_window_changes (
                    session_id TEXT NOT NULL, revision INTEGER NOT NULL, message_id TEXT NOT NULL,
                    PRIMARY KEY(session_id, revision)
                ) WITHOUT ROWID;
                CREATE TEMP TRIGGER IF NOT EXISTS clear_window_changes AFTER DELETE ON message_window_tags
                BEGIN DELETE FROM message_window_changes WHERE session_id = OLD.session_id; END;
                CREATE TEMP TRIGGER IF NOT EXISTS track_window_insert AFTER INSERT ON main.messages
                WHEN EXISTS (SELECT 1 FROM message_window_tags WHERE session_id = NEW.session_id)
                BEGIN ${recordChange} END;
                CREATE TEMP TRIGGER IF NOT EXISTS track_window_update AFTER UPDATE ON main.messages
                WHEN OLD.session_id = NEW.session_id AND OLD.id = NEW.id
                    AND EXISTS (SELECT 1 FROM message_window_tags WHERE session_id = NEW.session_id)
                BEGIN ${recordChange} END;
                CREATE TEMP TRIGGER IF NOT EXISTS invalidate_window_move AFTER UPDATE OF session_id, id ON main.messages
                WHEN OLD.session_id != NEW.session_id OR OLD.id != NEW.id
                BEGIN DELETE FROM message_window_tags WHERE session_id IN (OLD.session_id, NEW.session_id); END;
                CREATE TEMP TRIGGER IF NOT EXISTS invalidate_window_delete AFTER DELETE ON main.messages
                BEGIN DELETE FROM message_window_tags WHERE session_id = OLD.session_id; END;
            `)
            this.tracksWindows = true
        }
        // data_version also invalidates tags when another connection commits.
        const read = prepareCached(this.db, `
            SELECT tag || '.' || data_version || '.' || revision AS version
            FROM message_window_tags, pragma_data_version WHERE session_id = ?
        `)
        const cached = read.get(sessionId) as { version: string } | null
        if (cached) return cached.version
        prepareCached(this.db, 'INSERT INTO message_window_tags (session_id, tag) VALUES (?, hex(randomblob(16)))').run(sessionId)
        return (read.get(sessionId) as { version: string }).version
    }

    // null means we cannot prove continuity. An empty array proves that the
    // cursor page already delivered every change.
    getWindowChanges(sessionId: string, since: string, current: string, delivered: ReadonlySet<string>): StoredMessage[] | null {
        const prefix = current.slice(0, current.lastIndexOf('.') + 1)
        if (!since.startsWith(prefix)) return null
        const start = Number(since.slice(prefix.length))
        const count = Number(current.slice(prefix.length)) - start
        if (!Number.isSafeInteger(start) || start < 0 || count <= 0 || count > WINDOW_CHANGE_LIMIT) return null
        const rows = prepareCached(this.db, `
            SELECT message_id FROM message_window_changes WHERE session_id = ? AND revision > ?
        `).all(sessionId, start) as { message_id: string }[]
        if (rows.length !== count) return null
        const changed = new Set(rows.map(row => row.message_id).filter(id => !delivered.has(id)))
        if (changed.size > 64) return null
        const updates: StoredMessage[] = []
        for (const id of changed) {
            const message = this.getMessageById(sessionId, id)
            if (!message) return null
            updates.push(message)
        }
        return updates
    }

    truncateOpenCodeRewind(sessionId: string, cutoffSeq: number, boundaryId: string): number {
        return truncateOpenCodeRewind(this.db, sessionId, cutoffSeq, boundaryId)
    }

    addMessage(sessionId: string, content: unknown, localId?: string, scheduledAt?: number | null, createdAt?: number, receivedAt?: number): StoredMessage {
        return addMessage(this.db, sessionId, content, localId, scheduledAt, createdAt, receivedAt)
    }
    addMessageSweepingLiveSnapshots(
        sessionId: string,
        content: unknown,
        localId?: string,
        scheduledAt?: number | null,
        createdAt?: number
    ): AddMessageSweepResult {
        return addMessageSweepingLiveSnapshots(this.db, sessionId, content, localId, scheduledAt, createdAt)
    }

    deleteLiveTextSnapshots(sessionId: string, streamId: string, keepMessageId?: string): number {
        return deleteLiveTextSnapshots(this.db, sessionId, streamId, keepMessageId)
    }

    upsertToolCallMessage(sessionId: string, content: unknown, callId: string, localId?: string, createdAt?: number): UpsertToolCallResult {
        return upsertToolCallMessage(this.db, sessionId, content, callId, localId, createdAt)
    }

    /** Whether the session tail still holds unsettled tool work (see
     *  getLiveToolWork in messages.ts for the liveness contract). */
    getLiveToolWork(sessionId: string): boolean {
        return getLiveToolWork(this.db, sessionId)
    }

    syncNativeQueuedMessage(sessionId: string, localId: string, text: string): StoredMessage {
        return syncNativeQueuedMessage(this.db, sessionId, localId, text)
    }

    deleteLiveReasoningSnapshots(sessionId: string, streamId: string, keepMessageId?: string): number {
        return deleteLiveReasoningSnapshots(this.db, sessionId, streamId, keepMessageId)
    }

    addImportedMessage(sessionId: string, content: unknown, localId: string, createdAt: number): { message: StoredMessage; inserted: boolean } {
        return addImportedMessage(this.db, sessionId, content, localId, createdAt)
    }

    copyMessageToSession(
        sessionId: string,
        message: CopyStoredMessageInput
    ): StoredMessage {
        // 中文注释：重复会话合并时需要保留源消息的时间戳和排队信息，因此走专门的复制入口而不是普通 addMessage。
        return copyStoredMessageToSession(this.db, sessionId, message)
    }

    copyMessagesToSession(
        sessionId: string,
        messages: CopyStoredMessageInput[]
    ): number {
        return copyStoredMessagesToSession(this.db, sessionId, messages)
    }

    getAllMessages(sessionId: string): StoredMessage[] {
        return getAllMessages(this.db, sessionId)
    }

    getInvokedMessages(sessionId: string): StoredMessage[] {
        return getInvokedMessages(this.db, sessionId)
    }

    getMessagesAfterSeq(sessionId: string, afterSeq: number): StoredMessage[] {
        return getMessagesAfterSeq(this.db, sessionId, afterSeq)
    }

    getMessagesPage(sessionId: string, afterSeq: number, limit: number): StoredMessage[] {
        return getMessagesPage(this.db, sessionId, afterSeq, limit)
    }

    getMaxSeq(sessionId: string): number {
        return getMaxSeq(this.db, sessionId)
    }

    getMinSeq(sessionId: string): number | null {
        return getMinSeq(this.db, sessionId)
    }

    getSeqById(sessionId: string, messageId: string): number | null {
        return getMessageSeqById(this.db, sessionId, messageId)
    }

    /** Mark an imported copy as history without destroying its import anchor. */
    markTranscriptEcho(sessionId: string, messageId: string): void {
        const row = this.getMessageById(sessionId, messageId)
        if (!row || !isObject(row.content) || row.content.role !== 'user') return
        const meta = isObject(row.content.meta) ? row.content.meta : {}
        if (meta.isTranscriptEcho === true || meta.sentFrom !== 'cli') return
        const encoded = encodeMessageContent({ ...row.content, meta: { ...meta, isTranscriptEcho: true } })
        prepareCached(this.db, 'UPDATE messages SET content = ? WHERE session_id = ? AND id = ?')
            .run(encoded, sessionId, messageId)
        bumpMessageEpoch(this.db, sessionId)
    }

    /** Synthetic replay times can land after a newer turn. For native
     * backfill, keep earlier progress and only move output that crossed
     * a prompt or ready marker. A Desktop import has no per-item times.
     * Preserve creation/arrival evidence and keep the search index in sync.
     * Both callers hold the transaction that commits the recovered rows. */
    positionRecoveredTurn(sessionId: string, inputId: string, imported: string[], source: 'desktop' | 'replay'): boolean {
        const prompt = this.getMessageByLocalId(sessionId, inputId)
        if (prompt?.invokedAt == null || !isObject(prompt.content) || prompt.content.role !== 'user') return false
        const rows = imported.flatMap(id => {
            const row = this.getMessageByLocalId(sessionId, id)
            if (row?.invokedAt == null || !isObject(row.content)) return []
            return source === 'desktop' || row.content.role === 'agent' ? [row] : []
        })
        if (!rows.length) return false
        const ids = new Set(rows.map(row => row.id))
        let at = prompt.invokedAt
        let before = prompt.seq
        if (source === 'replay') {
            // Socket.IO can flush a later input ACK before the reconnect
            // handler has any opportunity to recover the previous answer.
            let cursor = { at, seq: before }
            search: while (true) {
                const page = this.getMessagesAfterPosition(sessionId, 200, cursor)
                for (const row of page) {
                    cursor = { at: row.invokedAt ?? row.createdAt, seq: row.seq }
                    if (ids.has(row.id)) return false // already in its own turn
                    if (row.invokedAt == null) continue
                    const content = isObject(row.content) ? row.content : {}
                    const body = isObject(content.content) ? content.content : {}
                    if ((content.role === 'user' && !(isObject(content.meta) && content.meta.isTranscriptEcho === true))
                        || (body.type === 'event' && isObject(body.data) && body.data.type === 'ready')) break search
                    at = row.invokedAt
                    before = row.seq
                }
                if (page.length < 200) return false
            }
        }
        const tied = prepareCached(this.db, `
            SELECT id FROM messages WHERE session_id = ? AND COALESCE(invoked_at, created_at) = ?
              AND invoked_at IS NOT NULL AND seq > ? ORDER BY seq
        `).all(sessionId, at, before) as { id: string }[]
        if (rows.every((row, i) => tied[i]?.id === row.id)) return false
        let seq = this.getMaxSeq(sessionId)
        const update = prepareCached(this.db, 'UPDATE messages SET invoked_at = ?, seq = ? WHERE session_id = ? AND id = ?')
        const trailing = tied.filter(row => !ids.has(row.id)).map(row => this.getMessageById(sessionId, row.id)!)
        for (const message of [...rows, ...trailing]) {
            update.run(at, ++seq, sessionId, message.id)
            indexMessageContent(this.db, { ...message, seq, invokedAt: at })
        }
        bumpMessageEpoch(this.db, sessionId)
        return true
    }

    getMessageByLocalId(sessionId: string, localId: string): StoredMessage | null {
        return getMessageByLocalId(this.db, sessionId, localId)
    }

    getMessageById(sessionId: string, messageId: string): StoredMessage | null {
        return getMessageById(this.db, sessionId, messageId)
    }

    getMessages(sessionId: string, limit: number = 200): StoredMessage[] {
        return getMessages(this.db, sessionId, limit)
    }

    /** Notice and receipt ids embed a globally unique member or receipt.
     * A consumed row may remain in any intermediate transcript after clears
     * or merges. Only a row inside the same namespace is delivery proof. */
    hasConsumedSystemMessage(namespace: string, localId: string): boolean {
        return !!prepareCached(this.db, `
            SELECT 1 FROM messages m JOIN sessions s ON s.id = m.session_id
            WHERE m.local_id = ? AND m.local_id GLOB 'hapi-*' AND m.invoked_at IS NOT NULL
              AND s.namespace = ?
            UNION ALL
            SELECT 1 FROM retired_member_notices n JOIN sessions s ON s.id = n.member_id
            WHERE n.local_id = ? AND s.namespace = ? LIMIT 1
        `).get(localId, namespace, localId, namespace)
    }

    /** Scope a prior member's notice to the request it actually reported. */
    memberWaitingFor(namespace: string, localId: string): string | undefined {
        const row = prepareCached(this.db, `
            SELECT m.content FROM messages m JOIN sessions s ON s.id = m.session_id
            WHERE m.local_id = ? AND m.local_id GLOB 'hapi-*' AND s.namespace = ? LIMIT 1
        `).get(localId, namespace) as { content: string | Uint8Array } | null
        if (!row) {
            const retained = prepareCached(this.db, `
                SELECT n.subject FROM retired_member_notices n JOIN sessions s ON s.id = n.member_id
                WHERE n.local_id = ? AND s.namespace = ? LIMIT 1
            `).get(localId, namespace) as { subject: string | null } | undefined
            return retained?.subject ?? undefined
        }
        const content = decodeMessageContent(row.content)
        return isObject(content) && isObject(content.meta) && typeof content.meta.memberWaitingFor === 'string'
            ? content.meta.memberWaitingFor : undefined
    }

    getFirstMessages(sessionId: string, limit: number = 50): StoredMessage[] {
        return getFirstMessages(this.db, sessionId, limit)
    }

    getDeliverableMessagesAfter(sessionId: string, afterSeq: number, now: number, limit: number = 200): StoredMessage[] {
        return getDeliverableMessagesAfter(this.db, sessionId, afterSeq, now, limit)
    }

    getMessagesByPosition(sessionId: string, limit: number, before?: { at: number; seq: number }): StoredMessage[] {
        return getMessagesByPosition(this.db, sessionId, limit, before)
    }

    getMessagesAfterPosition(
        sessionId: string,
        limit: number,
        after: MessagePosition,
        until?: MessagePosition
    ): StoredMessage[] {
        return getMessagesAfterPosition(this.db, sessionId, limit, after, until)
    }

    getNewestMessagePosition(sessionId: string): MessagePosition | null {
        return getNewestMessagePosition(this.db, sessionId)
    }

    getMessageEpoch(sessionId: string): number {
        return getMessageEpoch(this.db, sessionId)
    }

    getMessageRewriteEpoch(sessionId: string, messageEpoch: number): number {
        return getMessageRewriteEpoch(this.db, sessionId, messageEpoch)
    }

    bumpMessageEpoch(sessionId: string): number {
        return bumpMessageEpoch(this.db, sessionId)
    }

    getLocalMessageStates(sessionId: string, localIds: string[]): LocalMessageState[] {
        return getLocalMessageStates(this.db, sessionId, localIds)
    }

    getUninvokedLocalMessages(sessionId: string, options?: { deliverableOnly?: boolean }): StoredMessage[] {
        return getUninvokedLocalMessages(this.db, sessionId, options)
    }

    getMatureScheduledMessages(beforeTime: number): StoredMessage[] {
        return getMatureScheduledMessages(this.db, beforeTime)
    }

    getImmediateQueuedLocalMessages(sessionId: string): StoredMessage[] {
        return getImmediateQueuedLocalMessages(this.db, sessionId)
    }

    countFutureScheduledLocalMessages(sessionId: string, now: number = Date.now()): number {
        return countFutureScheduledLocalMessages(this.db, sessionId, now)
    }

    countFutureScheduledBySessionIds(sessionIds: string[], now: number = Date.now()): Map<string, number> {
        return countFutureScheduledBySessionIds(this.db, sessionIds, now)
    }

    minFutureScheduledAtBySessionIds(sessionIds: string[], now: number = Date.now()): Map<string, number> {
        return minFutureScheduledAtBySessionIds(this.db, sessionIds, now)
    }

    // ponytail: scans through leading bookkeeping; index content if that prefix becomes costly.
    hasConversationContent(sessionId: string): boolean {
        const statement = prepareCached(
            this.db,
            'SELECT seq, content FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT 16'
        )
        let afterSeq = -1
        while (true) {
            const rows = statement.all(sessionId, afterSeq) as Array<{ seq: number; content: string | Uint8Array }>
            if (rows.length === 0) {
                return false
            }
            for (const row of rows) {
                if (hasConversationMessageContent(decodeMessageContent(row.content))) {
                    return true
                }
            }
            if (rows.length < 16) {
                return false
            }
            afterSeq = rows[rows.length - 1]!.seq
        }
    }

    countMessages(sessionId: string): number {
        return countMessages(this.db, sessionId)
    }

    searchContent(
        query: string,
        namespace: string,
        limit: number = 50,
        sessionIds?: readonly string[]
    ): MessageContentSearchMatch[] {
        return searchMessageContent(this.db, query, namespace, limit, sessionIds)
    }

    searchContentInSession(
        query: string,
        namespace: string,
        sessionId: string,
        limit: number = 500
    ): SessionMessageContentSearchResult {
        return searchMessageContentInSession(this.db, query, namespace, sessionId, limit)
    }

    hasPotentiallyIncompleteContent(
        namespace: string,
        query: string,
        sessionIds?: readonly string[]
    ): boolean {
        return hasPotentiallyIncompleteMessageContent(this.db, namespace, query, sessionIds)
    }

    cancelQueuedMessage(sessionId: string, messageId: string): CancelQueuedMessageResult {
        return cancelQueuedMessage(this.db, sessionId, messageId)
    }

    lookupQueuedMessage(sessionId: string, messageId: string): LookupQueuedMessageResult {
        return lookupQueuedMessage(this.db, sessionId, messageId)
    }

    deleteQueuedMessageById(sessionId: string, messageId: string): boolean {
        return deleteQueuedMessageById(this.db, sessionId, messageId)
    }

    claimIndeterminateMessage(sessionId: string, messageId: string): StoredMessage | null {
        return claimIndeterminateMessage(this.db, sessionId, messageId)
    }

    markMessagesSwept(sessionId: string, localIds: string[], sweptAt: number): number {
        return markMessagesSwept(this.db, sessionId, localIds, sweptAt)
    }

    markMessagesInvoked(
        sessionId: string,
        localIds: string[],
        invokedAt: number,
        options?: { agentDelivered?: boolean }
    ): number {
        return markMessagesInvoked(this.db, sessionId, localIds, invokedAt, options)
    }

    markDispatchingMessagesIndeterminate(sessionId: string): string[] {
        return markDispatchingMessagesIndeterminate(this.db, sessionId)
    }

    markMessagesIndeterminate(sessionId: string, localIds: string[]): number {
        return markMessagesIndeterminate(this.db, sessionId, localIds)
    }

    setMessagesDeliveryState(sessionId: string, localIds: string[], state: 'queued' | 'dispatching' | 'indeterminate'): number {
        return setMessagesDeliveryState(this.db, sessionId, localIds, state)
    }

    markUninvokedImmediateMessages(sessionId: string, invokedAt: number): string[] {
        return markUninvokedImmediateMessages(this.db, sessionId, invokedAt)
    }

    moveUninvokedScheduledMessages(fromSessionId: string, toSessionId: string): number {
        return moveUninvokedScheduledMessages(this.db, fromSessionId, toSessionId)
    }

    moveUninvokedMessages(fromSessionId: string, toSessionId: string): number {
        return moveUninvokedMessages(this.db, fromSessionId, toSessionId)
    }

    mergeSessionMessages(fromSessionId: string, toSessionId: string): { moved: number; oldMaxSeq: number; newMaxSeq: number } {
        return mergeSessionMessages(this.db, fromSessionId, toSessionId)
    }

    truncateMessagesFromLocalId(
        sessionId: string,
        localId: string,
        replacement: Array<{
            content: unknown
            localId?: string | null
            createdAt?: number
            invokedAt?: number | null
        }> = [],
        upToSeq?: number
    ): { deleted: number; inserted: number; epoch: number } {
        return truncateMessagesFromLocalId(this.db, sessionId, localId, replacement, upToSeq)
    }
}
