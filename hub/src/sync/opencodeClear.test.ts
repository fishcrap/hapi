import { describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SyncEngine, type SyncEvent } from './syncEngine'

function createEngine(onCliEmit?: (payload: unknown) => void, store = new Store(':memory:')) {
    const engine = new SyncEngine(store, {
        of: () => ({ to: () => ({ emit: (_event: string, payload: unknown) => onCliEmit?.(payload) }) })
    } as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.getOrCreateMachine(
        'machine-1',
        { host: 'host', platform: 'linux', happyCliVersion: 'test' },
        null,
        'default'
    )
    return { store, engine }
}

function createClearSource(engine: SyncEngine, metadata: Record<string, unknown> = {}) {
    return engine.getOrCreateSession('clear-source', {
        path: '/tmp/project',
        host: 'host',
        machineId: 'machine-1',
        flavor: 'opencode',
        lifecycleState: 'archived',
        archiveReason: 'Cleared by /clear',
        preferredPermissionMode: 'yolo',
        opencodeSessionId: 'native-source-must-not-resume',
        ...metadata
    }, null, 'default', 'opencode/model', 'effort-x', 'high')
}


function currentReplacementId(engine: SyncEngine, sessionId: string): string {
    const id = engine.getSessionByNamespace(sessionId, 'default')?.metadata?.opencodeClearOperation?.replacementSessionId
    if (!id) throw new Error('clear reservation missing')
    return id
}

function setSpawn(engine: SyncEngine, spawnSession: ReturnType<typeof mock>) {
    ;(engine as unknown as { rpcGateway: { spawnSession: typeof spawnSession } }).rpcGateway.spawnSession = spawnSession
}

function liveSource(engine: SyncEngine) {
    const source = engine.getOrCreateSession('active-source', {
        path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner',
        name: 'Worker', opencodeSessionId: 'native-id'
    }, null, 'default')
    engine.handleSessionAlive({ sid: source.id, time: Date.now() })
    return source.id
}

function reserve(engine: SyncEngine, id: string) {
    const result = engine.reserveOpenCodeClearSession(id, 'default')
    if (result.type !== 'success') throw new Error(result.message)
    return result.sessionId
}

function patchMetadata(engine: SyncEngine, store: Store, id: string, fields: Record<string, unknown>) {
    const row = engine.getSession(id)!
    const result = store.sessions.updateSessionMetadata(id, { ...row.metadata, ...fields }, row.metadataVersion, 'default')
    expect(result.result).toBe('success')
    ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(id)
}

async function finishClear(engine: SyncEngine, store: Store, source: string, replacement: string) {
    expect(engine.confirmOpenCodeClearCleanup(source, 'default', replacement).type).toBe('success')
    engine.handleSessionEnd({ sid: source, time: Date.now(), reason: 'cleared' })
    patchMetadata(engine, store, source, { lifecycleState: 'archived', archiveReason: 'Cleared by /clear' })
    setSpawn(engine, mock(async () => ({ type: 'success' as const, sessionId: replacement })))
    await expect(engine.clearOpenCodeSession(source, 'default')).resolves.toEqual({ type: 'success', sessionId: replacement })
    engine.handleSessionAlive({ sid: replacement, time: Date.now() })
}

describe('SyncEngine.clearOpenCodeSession', () => {
    it.each(['complete', 'abort'])('cancels a reserved task through the original id before clear %s', async action => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            const target = reserve(engine, source)
            const localId = 'ping-peer-cancel'
            await engine.sendMessage(source, { localId, text: 'do not replay' })
            const row = store.messages.getMessageByLocalId(target, localId)!
            const key = action === 'complete' ? row.id : localId
            expect(await engine.cancelQueuedMessage(source, key)).toEqual({ status: 'cancelled', localId })
            if (action === 'complete') await finishClear(engine, store, source, target)
            else expect(engine.abortOpenCodeClearSession(source, 'default', target).type).toBe('success')
            for (const id of [source, target]) {
                expect(store.messages.lookupQueuedMessage(id, localId).status).toBe('absent')
            }
        } finally { engine.stop(); store.close() }
    })

    it('preserves the first peer task when a different sender reuses its id across clear', async () => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            for (const id of ['first', 'other']) {
                store.sessions.getOrCreateSession(id, { path: '/tmp' }, null, 'default', undefined, undefined, undefined, id)
            }
            const localId = 'ping-peer-reused'
            const send = (peerCallerSessionId: string) => engine.sendMessage(source, {
                localId, text: 'same question', peerCallerSessionId
            })
            await send('first')
            const target = reserve(engine, source)
            await send('first')
            await expect(send('other')).rejects.toThrow('different peer task')
            expect(store.messages.countMessages(target)).toBe(0)
            await finishClear(engine, store, source, target)
            expect(store.messages.getAllMessages(target)).toMatchObject([
                { localId, content: { meta: { peerCallerSessionId: 'first' } } }
            ])
        } finally { engine.stop() }
    })

    it('refuses an ambiguous legacy collision before moving any queue row or watch', async () => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            const target = reserve(engine, source)
            const id = 'ping-peer-same'
            for (const sid of [source, target]) store.messages.addMessage(sid, {
                role: 'user', content: { type: 'text', text: 'question' }, meta: { peerCallerSessionId: sid }
            }, id)
            const receipt = store.sessionReceipts.insert({
                childSessionId: source, parentSessionId: source, taskLocalId: id, kind: 'turn_end', now: Date.now()
            })
            expect(engine.sessionReceipts.taskSessions(source, id)).toEqual([source, target])
            expect(() => store.moveOpenCodeQueue(source, target, 'default')).toThrow('different peer task')
            expect(() => store.messages.mergeSessionMessages(source, target)).toThrow('different peer task')
            expect(store.sessionReceipts.get(receipt.id)?.childSessionId).toBe(source)
            expect(store.messages.countMessages(source)).toBe(1)
            expect(store.messages.countMessages(target)).toBe(1)
        } finally { engine.stop() }
    })

    it('holds REST backfill until earlier queued inputs are moved into delivery order', async () => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            await engine.sendMessage(source, { text: 'first', localId: 'ping-peer-a' })
            const target = reserve(engine, source)
            store.messages.addMessage(target, { role: 'agent', content: { type: 'text', text: 'boot' } })
            await engine.sendMessage(source, { text: 'second', localId: 'ping-peer-b' })
            const read = () => engine.getDeliverableMessagesAfter(target, { afterSeq: 1, limit: 200, now: Date.now() })
            expect(read()).toEqual([])
            await finishClear(engine, store, source, target)
            expect(read().map(m => m.localId)).toEqual(['ping-peer-a', 'ping-peer-b'])
        } finally { engine.stop() }
    })

    it('publishes the new group owner and permits deleting the successor before the archive', async () => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            const member = engine.getOrCreateSession('member', {
                host: 'host', path: '/tmp', flavor: 'codex', groupLeaderId: source
            }, null, 'default')
            const target = reserve(engine, source)
            const seen: string[] = []
            engine.subscribe(event => {
                if (event.type === 'session-updated' && event.sessionId === member.id) {
                    seen.push(engine.getSession(member.id)?.metadata?.groupLeaderId ?? '')
                }
            })
            await finishClear(engine, store, source, target)
            expect(seen).toContain(target)
            expect(store.sessions.getSession(member.id)?.metadata).toMatchObject({ groupLeaderId: target })
            engine.handleSessionEnd({ sid: target, time: Date.now(), reason: 'error' })
            await engine.deleteSession(target)
            await engine.deleteSession(source)
            expect(store.sessions.getSession(source)).toBeNull()
            expect(store.sessionRedirects.resolveForMessages(source, 'default')).toBeNull()
        } finally { engine.stop() }
    })

    it('blocks deletion and both terminal resume paths after an unconfirmed replacement writes a native id', async () => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            const target = reserve(engine, source)
            engine.getSession(source)!.active = false
            await expect(engine.deleteSession(source)).rejects.toThrow('OpenCode /clear')
            await expect(engine.deleteSession(target)).rejects.toThrow('OpenCode /clear')
            patchMetadata(engine, store, target, { opencodeSessionId: 'native-replacement' })
            patchMetadata(engine, store, source, {
                opencodeClearOperation: { state: 'failed', replacementSessionId: target, updatedAt: Date.now() }
            })
            for (const id of [source, target]) {
                expect(engine.resolveLocalResumeTarget(id, 'default')).toMatchObject({ code: 'resume_unavailable' })
                expect(await engine.prepareLocalResume(id, 'default')).toMatchObject({ code: 'resume_unavailable' })
            }
            expect(engine.listLocalResumableSessions('default')).toEqual([])
            expect(store.isOpenCodeClearDeliveryGated(target)).toBe(true)
        } finally { engine.stop() }
    })

    it('publishes only a completed replacement, including when the runner connects before the link', async () => {
        const { engine, store } = createEngine()
        try {
            const source = liveSource(engine)
            const visible: string[] = []
            engine.subscribe(event => {
                if (event.type === 'session-added' || event.type === 'session-updated') visible.push(event.sessionId)
            })
            const aborted = reserve(engine, source)
            expect(engine.abortOpenCodeClearSession(source, 'default', aborted).type).toBe('success')
            const current = reserve(engine, source)
            engine.handleSessionAlive({ sid: current, time: Date.now() })
            expect(visible).not.toContain(aborted)
            expect(visible).not.toContain(current)
            await finishClear(engine, store, source, current)
            expect(visible.filter(id => id === current).length).toBeGreaterThan(0)
            expect(visible).not.toContain(aborted)
        } finally { engine.stop() }
    })

    it('retires legacy aborted rows before a new reservation can overwrite the source record', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-clear-'))
        const path = join(dir, 'legacy.sqlite')
        const legacy = new Store(path)
        const op = { state: 'aborted', replacementSessionId: 'old', updatedAt: Date.now() }
        const meta = { path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner' }
        legacy.sessions.getOrCreateSession('source', { ...meta, opencodeClearOperation: op }, null, 'default',
            undefined, undefined, undefined, 'source')
        legacy.sessions.getOrCreateSession('opencode-clear-replacement:old', meta, null, 'default',
            undefined, undefined, undefined, 'old')
        legacy.sessions.getOrCreateSession('opencode-clear-replacement:forgotten', meta, null, 'default',
            undefined, undefined, undefined, 'forgotten')
        legacy.close()
        const { engine, store } = createEngine(undefined, new Store(path))
        try {
            engine.handleSessionAlive({ sid: 'source', time: Date.now() })
            expect(reserve(engine, 'source')).not.toBe('old')
            expect(store.isOpenCodeClearDeliveryGated('old')).toBe(true)
            expect(store.isOpenCodeClearDeliveryGated('forgotten')).toBe(true)
            expect(engine.getSession('old')?.metadata?.opencodeClearAborted).toBe(true)
        } finally {
            engine.stop()
            store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('does not treat a queued message or a tag alone as evidence of a completed replacement', async () => {
        const { engine, store } = createEngine()
        try {
            const id = 'unlinked'
            engine.getOrCreateSession('opencode-clear-replacement:' + id, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default', undefined, undefined, undefined, id)
            await engine.sendMessage(id, { text: 'question', localId: 'queued' })
            const spawn = mock(async () => ({ type: 'success' as const, sessionId: id }))
            setSpawn(engine, spawn)
            expect(store.isCompletedOpenCodeReplacement(id, 'default')).toBe(false)
            expect(await engine.reopenSession(id, 'default')).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(spawn).not.toHaveBeenCalled()
        } finally { engine.stop() }
    })

    it.each(['queued', 'deleted-source', 'indeterminate', 'invoked', 'transcript'] as const)(
        'only fresh-starts a completed replacement with replayable input (%s)', async state => {
            const { engine, store } = createEngine()
            try {
                const source = liveSource(engine)
                const target = reserve(engine, source)
                const localId = 'hapi-member-waiting:member:request'
                await engine.sendMessage(source, { text: 'request', localId, sentFrom: 'hapi-system' })
                await finishClear(engine, store, source, target)
                engine.handleSessionEnd({ sid: target, time: Date.now(), reason: 'error' })
                if (state === 'deleted-source') await engine.deleteSession(source)
                if (state === 'invoked') store.messages.markMessagesInvoked(target, [localId], Date.now())
                if (state === 'indeterminate') store.messages.markMessagesIndeterminate(target, [localId])
                if (state === 'transcript') store.messages.addMessage(target, { role: 'agent', content: { type: 'text', text: 'reply' } })
                engine.getMachineByNamespace('machine-1', 'default')!.active = true
                const spawn = mock(async () => {
                    engine.handleSessionAlive({ sid: target, time: Date.now() })
                    return { type: 'success' as const, sessionId: target }
                })
                setSpawn(engine, spawn)
                const reopened = await engine.reopenSession(target, 'default')
                if (state === 'queued' || state === 'deleted-source') {
                    expect(reopened.type).toBe('success')
                    expect(spawn).toHaveBeenCalledTimes(1)
                    expect(store.messages.lookupQueuedMessage(target, localId).status).toBe('queued')
                } else {
                    expect(reopened).toMatchObject({ type: 'error', code: 'resume_unavailable' })
                    expect(spawn).not.toHaveBeenCalled()
                }
            } finally { engine.stop() }
        }
    )

    it.each(['complete', 'abort'] as const)('keeps peer receipts with the queued prompts on clear %s', async action => {
        const { engine, store } = createEngine()
        try {
            const parent = engine.getOrCreateSession('parent', { path: '/tmp/project', host: 'host', flavor: 'codex' }, null, 'default')
            engine.handleSessionAlive({ sid: parent.id, time: Date.now() })
            const source = liveSource(engine)
            const ask = async (taskLocalId: string) => {
                await engine.sendMessage(source, { text: 'question', localId: taskLocalId, peerCallerSessionId: parent.id })
                const worker = engine.sessionReceipts.taskSessions(source, taskLocalId)[0]!
                return engine.sessionReceipts.register(worker, { parentSessionId: parent.id, taskLocalId, kind: 'turn_end' })
            }
            const before = await ask('ping-peer-before')
            const target = reserve(engine, source)
            const during = await ask('ping-peer-during')
            expect(before.childSessionId).toBe(source)
            expect(during.childSessionId).toBe(target)
            if (action === 'complete') await finishClear(engine, store, source, target)
            else expect(engine.abortOpenCodeClearSession(source, 'default', target).type).toBe('success')
            const worker = action === 'complete' ? target : source
            for (const receipt of [before, during]) {
                expect(store.sessionReceipts.get(receipt.id)?.childSessionId).toBe(worker)
                store.recordMessagesConsumed(worker, [receipt.taskLocalId], Date.now(), 'default')
                store.messages.addMessage(worker, { role: 'agent', content: { type: 'text', text: 'Answer ' + receipt.taskLocalId } })
                store.messages.addMessage(worker, { role: 'agent', content: { type: 'event', data: { type: 'ready' } } })
                engine.sessionReceipts.onTurnEndMarker(worker)
                await Bun.sleep(0)
                expect(store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
            }
            const replies = store.messages.getAllMessages(parent.id).filter(row => row.localId?.startsWith('hapi-receipt:'))
            expect(replies).toHaveLength(2)
            expect(JSON.stringify(replies[0]?.content)).toContain('Answer ping-peer-before')
            expect(JSON.stringify(replies[1]?.content)).toContain('Answer ping-peer-during')
        } finally { engine.stop() }
    })


    it.each(['resume', 'reopen'] as const)('allows %s after a failed native cleanup aborts clear', async (action) => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`abort-${action}`, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            const abortedMetadata = engine.getSessionByNamespace(source.id, 'default')!.metadata!
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            const ended = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, abortedMetadata, ended.metadataVersion, 'default')
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)
            setSpawn(engine, mock(async () => ({ type: 'success' as const, sessionId: source.id })))
            const result = action === 'resume'
                ? await engine.resumeSession(source.id, 'default')
                : await engine.reopenSession(source.id, 'default')
            expect(result).not.toMatchObject({ type: 'error', code: 'resume_unavailable' })
        } finally { engine.stop() }
    })
    it.each(['resume', 'reopen'] as const)('refuses direct %s of a reserved target until clear finishes', async action => {
        const { engine, store } = createEngine()
        try {
            const source = engine.getOrCreateSession('reserved-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const id = reserved.sessionId
            const spawn = mock(async () => ({ type: 'success' as const, sessionId: id }))
            setSpawn(engine, spawn)
            const result = action === 'resume'
                ? await engine.resumeSession(id, 'default')
                : await engine.reopenSession(id, 'default')
            expect(result).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(spawn).not.toHaveBeenCalled()
            expect(store.isOpenCodeClearDeliveryGated(id)).toBe(true)
        } finally { engine.stop() }
    })

    it.each(['resume', 'reopen'] as const)('keeps abandoned targets unavailable to %s after a new reservation', async action => {
        const { engine, store } = createEngine()
        try {
            const source = engine.getOrCreateSession('repeated-clear', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const first = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (first.type !== 'success') throw new Error('reservation failed')
            expect(engine.abortOpenCodeClearSession(source.id, 'default', first.sessionId).type).toBe('success')
            const second = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (second.type !== 'success') throw new Error('retry failed')
            const spawn = mock(async () => ({ type: 'success' as const, sessionId: first.sessionId }))
            setSpawn(engine, spawn)
            const result = action === 'resume'
                ? await engine.resumeSession(first.sessionId, 'default')
                : await engine.reopenSession(first.sessionId, 'default')
            expect(result).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(spawn).not.toHaveBeenCalled()
            expect(store.isOpenCodeClearDeliveryGated(first.sessionId)).toBe(true)
            expect(engine.getSessionByNamespace(first.sessionId, 'default')?.metadata?.opencodeClearAborted).toBe(true)
        } finally { engine.stop() }
    })

    it('keeps a reserved notice reachable when the original leader misses a heartbeat and native dedup runs', async () => {
        const { engine, store } = createEngine()
        try {
            const metadata = {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode',
                startedBy: 'runner', opencodeSessionId: 'same-native'
            }
            const original = engine.getOrCreateSession('original', metadata, null, 'default')
            const member = engine.getOrCreateSession('member', {
                path: '/tmp/project', host: 'host', groupLeaderId: original.id
            }, null, 'default')
            const cache = (engine as unknown as { sessionCache: import('./sessionCache').SessionCache }).sessionCache
            engine.handleSessionAlive({ sid: original.id, time: Date.now() })
            const reservation = engine.reserveOpenCodeClearSession(original.id, 'default')
            if (reservation.type !== 'success') throw new Error('reservation failed')
            const id = 'hapi-member-waiting:' + member.id + ':request'
            await engine.sendMessage(original.id, { text: 'waiting', localId: id, sentFrom: 'hapi-system' })
            await engine.sendMessage(original.id, { text: 'human', localId: 'web-1' })
            cache.getSession(original.id)!.active = false
            const next = engine.getOrCreateSession('new-native', metadata, null, 'default')
            cache.getSession(next.id)!.active = true
            await cache.deduplicateByAgentSessionId(next.id)
            expect(cache.getSession(original.id)?.metadata?.opencodeClearOperation?.state).toBe('reserved')
            expect(store.isOpenCodeClearDeliveryGated(reservation.sessionId)).toBe(true)
            expect(store.messages.lookupQueuedMessage(reservation.sessionId, id).status).toBe('queued')
            expect(engine.abortOpenCodeClearSession(original.id, 'default', reservation.sessionId).type).toBe('success')
            await cache.deduplicateByAgentSessionId(next.id)
            expect(cache.getSession(member.id)?.metadata?.groupLeaderId).toBe(next.id)
            expect(store.messages.getAllMessages(next.id).map(row => row.localId)).toEqual([id, 'web-1'])
            expect(store.messages.getAllMessages(reservation.sessionId)).toHaveLength(0)
        } finally { engine.stop() }
    })

    it('durably reserves a replacement while the source is active and reuses it after archival', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('active-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            expect(reserved.type).toBe('success')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            expect(typeof reserved.sessionId).toBe('string')
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation).toMatchObject({
                replacementSessionId: reserved.sessionId, state: 'reserved'
            })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            const metadataBeforeEnd = engine.getSessionByNamespace(source.id, 'default')!.metadata!
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            const storedAfterEnd = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, { ...metadataBeforeEnd, lifecycleState: 'archived', archiveReason: 'Cleared by /clear' }, storedAfterEnd.metadataVersion, 'default')
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({ type: 'success', sessionId: reserved.sessionId })
        } finally { engine.stop() }
    })

    it('transfers a running attached job to the clear replacement so source id PATCHes land', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('job-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const upserted = store.sessionJobs.upsert(source.id, 'beets', {
                label: 'beets import',
                status: 'running',
                remaining: 11
            })
            expect(upserted.outcome).toBe('upserted')
            const runId = upserted.outcome === 'upserted' ? upserted.job.runId : undefined
            expect(runId).toBeTruthy()

            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            expect(reserved.type).toBe('success')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({
                type: 'success'
            })
            const metadataBeforeEnd = engine.getSessionByNamespace(source.id, 'default')!.metadata!
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            const storedAfterEnd = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(
                source.id,
                { ...metadataBeforeEnd, lifecycleState: 'archived', archiveReason: 'Cleared by /clear' },
                storedAfterEnd.metadataVersion,
                'default'
            )
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)

            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({
                type: 'success',
                sessionId: reserved.sessionId
            })

            expect(store.sessionJobs.getPrimaryRunning(source.id)).toBeNull()
            expect(store.sessionJobs.getPrimaryRunning(reserved.sessionId)?.key).toBe('beets')
            expect(engine.resolveAttachedJobSessionId(source.id, 'default')).toBe(reserved.sessionId)

            const ownerId = engine.resolveAttachedJobSessionId(source.id, 'default')
            const patched = store.sessionJobs.patch(ownerId, 'beets', {
                remaining: 4,
                expectedRunId: runId
            })
            expect(patched.outcome).toBe('patched')
            expect(store.sessionJobs.get(reserved.sessionId, 'beets')?.remaining).toBe(4)
        } finally { engine.stop() }
    })

    it('atomically redirects messages arriving after reservation to the replacement', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('active-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'late immediate', localId: 'late-immediate' })
            await engine.sendMessage(source.id, { text: 'late scheduled', localId: 'late-scheduled', scheduledAt: Date.now() + 60_000 })
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(reserved.sessionId).map((m) => m.localId)).toEqual(['late-immediate', 'late-scheduled'])
        } finally { engine.stop() }
    })

    it('preserves FIFO from a source prompt before reservation to a redirected target prompt', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('reservation-boundary-fifo', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            store.messages.addMessage(source.id, { text: 'A before reservation' }, 'fifo-a')
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'B after reservation', localId: 'fifo-b' })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            setSpawn(engine, mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string })))

            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()

            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => message.localId)).toEqual(['fifo-a', 'fifo-b'])
            expect(store.messages.getAllMessages(source.id)).toEqual([])
        } finally { engine.stop() }
    })

    it('gates replacement delivery during spawn and releases finalized FIFO after linking', async () => {
        const emitted: Array<{ body?: { message?: { localId?: string | null } } }> = []
        const { store, engine } = createEngine((payload) => emitted.push(payload as typeof emitted[number]))
        try {
            const source = engine.getOrCreateSession('spawn-delivery-gate', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            emitted.length = 0
            store.messages.addMessage(source.id, { text: 'A before reservation' }, 'gated-a')
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'B after reservation', localId: 'gated-b' })
            store.messages.addMessage(reserved.sessionId, { text: 'mature but gated' }, 'gated-scheduled', Date.now() - 1)
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            let releaseSpawn!: () => void
            let spawnStarted = false
            const spawnWait = new Promise<void>((resolve) => { releaseSpawn = resolve })
            setSpawn(engine, mock(async (...args: unknown[]) => {
                spawnStarted = true
                await spawnWait
                return { type: 'success' as const, sessionId: args[12] as string }
            }))

            const reconcile = (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            while (!spawnStarted) await Promise.resolve()
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(true)
            engine.handleSessionAlive({ sid: reserved.sessionId, time: Date.now() })
            engine.handleSessionAlive({ sid: reserved.sessionId, time: Date.now() + 1 })
            ;(engine as unknown as { messageService: { releaseMatureScheduledMessages(now: number): void } })
                .messageService.releaseMatureScheduledMessages(Date.now())
            expect(emitted.filter((update) => update.body?.message)).toEqual([])

            releaseSpawn()
            await reconcile
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(false)
            expect(emitted.filter((update) => update.body?.message).map((update) => update.body?.message?.localId)).toEqual([
                'gated-a', 'gated-b', 'gated-scheduled'
            ])
        } finally { engine.stop() }
    })

    it.each([
        ['supersededBySessionId', 'foreign'],
        ['opencodeClearOperation', 'foreign'],
        ['supersededBySessionId', 'missing'],
        ['opencodeClearOperation', 'missing']
    ] as const)('fails closed for a forged %s redirect to a %s target', async (field, targetKind) => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`forged-${field}-${targetKind}`, {
                path: '/tmp/project', host: 'host', flavor: 'opencode'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const targetId = `target-${field}-${targetKind}`
            if (targetKind === 'foreign') {
                engine.getOrCreateSession(`foreign-${field}`, { path: '/tmp/foreign', host: 'host' }, null, 'other', undefined, undefined, undefined, targetId)
            }
            const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
            const redirect = field === 'supersededBySessionId'
                ? { supersededBySessionId: targetId }
                : { opencodeClearOperation: { replacementSessionId: targetId, state: 'reserved', updatedAt: Date.now() } }
            store.sessions.updateSessionMetadata(source.id, {
                ...(stored.metadata as Record<string, unknown>), ...redirect
            }, stored.metadataVersion, 'default')
            const events: SyncEvent[] = []
            engine.subscribe((event) => events.push(event))

            await expect(engine.sendMessage(source.id, { text: 'must not cross namespace', localId: 'forged-local' })).rejects.toThrow(
                'redirect target is unavailable'
            )

            expect(store.messages.getAllMessages(source.id)).toEqual([])
            if (targetKind === 'foreign') expect(store.messages.getAllMessages(targetId)).toEqual([])
            expect(events).not.toContainEqual(expect.objectContaining({ type: 'message-received' }))
        } finally { engine.stop() }
    })

    it.each(['supersededBySessionId', 'opencodeClearOperation'] as const)(
        'allows a same-namespace %s redirect',
        async (field) => {
            const { store, engine } = createEngine()
            try {
                const source = engine.getOrCreateSession(`same-namespace-${field}`, { path: '/tmp/project', host: 'host' }, null, 'default')
                const target = engine.getOrCreateSession(`same-target-${field}`, { path: '/tmp/project', host: 'host' }, null, 'default')
                const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
                const redirect = field === 'supersededBySessionId'
                    ? { supersededBySessionId: target.id }
                    : { opencodeClearOperation: { replacementSessionId: target.id, state: 'reserved', updatedAt: Date.now() } }
                store.sessions.updateSessionMetadata(source.id, {
                    ...(stored.metadata as Record<string, unknown>), ...redirect
                }, stored.metadataVersion, 'default')
                await engine.sendMessage(source.id, { text: 'same namespace', localId: `same-${field}` })
                expect(store.messages.getAllMessages(source.id)).toEqual([])
                expect(store.messages.getAllMessages(target.id)).toEqual([
                    expect.objectContaining({ localId: `same-${field}`, invokedAt: null })
                ])
            } finally { engine.stop() }
        }
    )

    it('recovers cleanup-confirmed clear when the CLI dies before writing archive metadata', async () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('crashed-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                lifecycleState: 'archived', archiveReason: 'Cleared by /clear', supersededBySessionId: reserved.sessionId
            })
            expect(spawnSession).toHaveBeenCalledTimes(1)
        } finally { engine.stop() }
    })

    it('recovers a persisted pending spawn with the exact replacement identity after restart', async () => {
        const { engine } = createEngine()
        try {
            const replacementSessionId = 'pending-before-spawn'
            const source = createClearSource(engine, {
                opencodeClearOperation: {
                    replacementSessionId,
                    state: 'pending',
                    updatedAt: Date.now()
                }
            })
            const spawnSession = mock(async (...args: unknown[]) => ({
                type: 'success' as const,
                sessionId: args[12] as string
            }))
            setSpawn(engine, spawnSession)

            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()

            expect(spawnSession).toHaveBeenCalledTimes(1)
            expect(spawnSession.mock.calls[0]?.[12]).toBe(replacementSessionId)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                supersededBySessionId: replacementSessionId,
                opencodeClearOperation: { replacementSessionId, state: 'completed' }
            })
        } finally { engine.stop() }
    })

    it('safely aborts an inactive unconfirmed reservation and restores held messages', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('unconfirmed-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'held during lost response', localId: 'lost-response-held' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(spawnSession).not.toHaveBeenCalled()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'lost-response-held', invokedAt: null })
            ])
            expect((engine as unknown as { isOpenCodeClearSource(session: unknown): boolean }).isOpenCodeClearSource(
                engine.getSessionByNamespace(source.id, 'default')!
            )).toBe(false)
        } finally { engine.stop() }
    })

    it('does not treat heartbeat expiry as process-death proof for a live reservation', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('heartbeat-expired-reservation', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() - 120_000 })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'still owned', localId: 'still-owned' })
            const cached = engine.getSessionByNamespace(source.id, 'default') as unknown as { activeAt: number }
            cached.activeAt = Date.now() - 120_000
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)
            ;(engine as unknown as { expireInactive(): void }).expireInactive()
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(engine.getSessionByNamespace(source.id, 'default')?.active).toBe(false)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('reserved')
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(spawnSession).not.toHaveBeenCalled()
            const gateway = (engine as unknown as { rpcGateway: { stopRunnerSession: ReturnType<typeof mock> } }).rpcGateway
            gateway.stopRunnerSession = mock(async () => 'still_alive' as const)
            await expect(engine.resumeSession(source.id, 'default')).resolves.toMatchObject({ type: 'error', code: 'resume_unavailable' })
            gateway.stopRunnerSession = mock(async () => 'already_gone' as const)
            expect(await (engine as unknown as { recoverInactiveReservedClear(session: unknown, namespace: string): Promise<boolean> })
                .recoverInactiveReservedClear(engine.getSessionByNamespace(source.id, 'default')!, 'default')).toBe(true)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            expect((engine as unknown as { isOpenCodeClearSource(session: unknown): boolean }).isOpenCodeClearSource(
                engine.getSessionByNamespace(source.id, 'default')!
            )).toBe(false)
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'still-owned', invokedAt: null })
            ])
        } finally { engine.stop() }
    })

    it.each(['confirm', 'reactivate'] as const)('does not abort when %s wins during StopSession await', async (winner) => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`stop-race-${winner}`, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const cached = engine.getSessionByNamespace(source.id, 'default') as unknown as { activeAt: number }
            cached.activeAt = Date.now() - 120_000
            ;(engine as unknown as { expireInactive(): void }).expireInactive()
            let release!: () => void
            const stop = new Promise<void>((resolve) => { release = resolve })
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession = mock(async () => {
                await stop
                return 'already_gone' as const
            })
            const recovery = (engine as unknown as { recoverInactiveReservedClear(session: unknown, namespace: string): Promise<boolean> })
                .recoverInactiveReservedClear(engine.getSessionByNamespace(source.id, 'default')!, 'default')
            await Promise.resolve()
            if (winner === 'confirm') {
                expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            } else {
                engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            }
            release()
            expect(await recovery).toBe(false)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state)
                .toBe(winner === 'confirm' ? 'cleanup-confirmed' : 'reserved')
        } finally { engine.stop() }
    })

    it('rejects a delayed cleanup confirmation after explicit exit owns the abort', () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('confirm-after-exit', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            const original = store.abortOpenCodeClearOperation.bind(store)
            store.abortOpenCodeClearOperation = (() => ({ result: 'error' as const })) as typeof original
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('abort-needed')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('abort-needed')
        } finally { engine.stop() }
    })

    it('rejects a delayed cleanup-failure abort after cleanup confirmation', () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('abort-after-confirm', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('cleanup-confirmed')
        } finally { engine.stop() }
    })

    it('does not confirm a stale reservation identity', () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('stale-confirm-identity', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, {
                ...(stored.metadata as Record<string, unknown>),
                opencodeClearOperation: { replacementSessionId: 'new-owner', state: 'reserved', updatedAt: Date.now() }
            }, stored.metadataVersion, 'default')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'error' })
            const persisted = store.sessions.getSessionByNamespace(source.id, 'default')?.metadata as Record<string, unknown>
            expect(persisted.opencodeClearOperation).toMatchObject({
                replacementSessionId: 'new-owner', state: 'reserved'
            })
        } finally { engine.stop() }
    })

    it('treats a lost cleanup-confirm success response as an idempotent retry', () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('lost-confirm-response', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const original = store.transitionOpenCodeClearOperation.bind(store)
            let loseResponse = true
            store.transitionOpenCodeClearOperation = ((...args: Parameters<typeof original>) => {
                const result = original(...args)
                if (loseResponse && result.result === 'success') {
                    loseResponse = false
                    return { result: 'version-mismatch' as const }
                }
                return result
            }) as typeof store.transitionOpenCodeClearOperation
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toEqual({
                type: 'success', sessionId: reserved.sessionId
            })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toEqual({
                type: 'success', sessionId: reserved.sessionId
            })
        } finally { engine.stop() }
    })

    it('treats a lost abort success response as an idempotent retry', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('lost-abort-response', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'restore once', localId: 'restore-once' })
            const original = store.abortOpenCodeClearOperation.bind(store)
            let loseResponse = true
            store.abortOpenCodeClearOperation = ((...args: Parameters<typeof original>) => {
                const result = original(...args)
                if (loseResponse && result.result === 'success') {
                    loseResponse = false
                    return { result: 'version-mismatch' as const }
                }
                return result
            }) as typeof store.abortOpenCodeClearOperation
            const replacementId = currentReplacementId(engine, source.id)
            expect(engine.getSessionByNamespace(replacementId, 'default')?.hasConversationContent).toBe(true)
            expect(engine.abortOpenCodeClearSession(source.id, 'default', replacementId)).toEqual({ type: 'success', sessionId: source.id })
            expect(engine.getSessionByNamespace(source.id, 'default')?.hasConversationContent).toBe(true)
            expect(engine.getSessionByNamespace(replacementId, 'default')?.hasConversationContent).toBe(false)
            expect(engine.abortOpenCodeClearSession(source.id, 'default', replacementId)).toEqual({ type: 'success', sessionId: source.id })
            expect(engine.getSessionByNamespace(replacementId, 'default')?.hasConversationContent).toBe(false)
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'restore-once', invokedAt: null })
            ])
        } finally { engine.stop() }
    })

    it.each(['confirm', 'abort'] as const)('does not let delayed reservation A %s mutate reservation B', (callback) => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`stale-a-${callback}`, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const first = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (first.type !== 'success') throw new Error('first reservation failed')
            expect(engine.abortOpenCodeClearSession(source.id, 'default', first.sessionId)).toMatchObject({ type: 'success' })
            const second = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (second.type !== 'success') throw new Error('second reservation failed')
            const result = callback === 'confirm'
                ? engine.confirmOpenCodeClearCleanup(source.id, 'default', first.sessionId)
                : engine.abortOpenCodeClearSession(source.id, 'default', first.sessionId)
            expect(result).toMatchObject({ type: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation).toMatchObject({
                replacementSessionId: second.sessionId,
                state: 'reserved'
            })
        } finally { engine.stop() }
    })

    it('aborts a reservation after native cleanup failure and restores held rows to the source', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('abort-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'held', localId: 'held' })
            expect(store.messages.getAllMessages(reserved.sessionId)).toHaveLength(1)
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(true)
            expect(engine.getSessionByNamespace(source.id, 'default')?.hasConversationContent).toBe(false)
            expect(engine.getSessionByNamespace(reserved.sessionId, 'default')?.hasConversationContent).toBe(true)
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toEqual({ type: 'success', sessionId: source.id })
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(true)
            expect(store.isOpenCodeClearDeliveryGated(source.id)).toBe(false)
            expect(engine.getSessionByNamespace(source.id, 'default')?.hasConversationContent).toBe(true)
            expect(engine.getSessionByNamespace(reserved.sessionId, 'default')?.hasConversationContent).toBe(false)
            expect(store.messages.getAllMessages(source.id).map((m) => m.localId)).toEqual(['held'])
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            expect((engine as unknown as { isOpenCodeClearSource(session: unknown): boolean }).isOpenCodeClearSource(
                engine.getSessionByNamespace(source.id, 'default')!
            )).toBe(false)
        } finally { engine.stop() }
    })

    it('durably retries an explicit-exit abort after a metadata write failure', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('abort-retry-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner',
                lifecycleState: 'archived', archiveReason: 'Archived before clear abort'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'restore atomically', localId: 'atomic-held' })
            const original = store.abortOpenCodeClearOperation.bind(store)
            let fail = true
            store.abortOpenCodeClearOperation = ((...args: Parameters<typeof original>) => {
                if (fail) return { result: 'not-found' as const }
                return original(...args)
            }) as typeof store.abortOpenCodeClearOperation
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('abort-needed')
            fail = false
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'atomic-held', invokedAt: null })
            ])
        } finally { engine.stop() }
    })

    it('re-reserves an aborted operation with a fresh durable identity', () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('retry-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const first = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (first.type !== 'success') throw new Error('reservation failed')
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            const second = engine.reserveOpenCodeClearSession(source.id, 'default')
            expect(second).toMatchObject({ type: 'success', sessionId: expect.any(String) })
            if (second.type !== 'success') throw new Error('re-reservation failed')
            expect(second.sessionId).not.toBe(first.sessionId)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation).toMatchObject({
                replacementSessionId: second.sessionId, state: 'reserved'
            })
        } finally { engine.stop() }
    })
    it.each(['resume', 'reopen'] as const)('blocks %s of an archived clear source before spawning', async (action) => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            const result = action === 'resume'
                ? await engine.resumeSession(source.id, 'default')
                : await engine.reopenSession(source.id, 'default')

            expect(result).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(spawnSession).not.toHaveBeenCalled()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                lifecycleState: 'archived',
                archiveReason: 'Cleared by /clear'
            })
        } finally {
            engine.stop()
        }
    })

    it('persists a preallocated replacement before spawning, preserving launch settings but never native source identity', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            let operationAtSpawn: { replacementSessionId: string } | undefined
            const spawnSession = mock(async (...args: unknown[]) => {
                operationAtSpawn = engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation
                return {
                    type: 'success' as const,
                    sessionId: args[12] as string
                }
            })
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toMatchObject({
                type: 'success',
                sessionId: expect.any(String)
            })
            const replacementSessionId = spawnSession.mock.calls[0]?.[12] as string
            expect(replacementSessionId).toEqual(expect.any(String))
            expect(operationAtSpawn?.replacementSessionId).toBe(replacementSessionId)
            expect(replacementSessionId).not.toBe(source.id)
            expect(spawnSession).toHaveBeenCalledWith(
                'machine-1',
                '/tmp/project',
                'opencode',
                'opencode/model',
                'high',
                false,
                undefined,
                undefined,
                undefined,
                'effort-x',
                'yolo',
                undefined,
                replacementSessionId,
                undefined,
                undefined,
                // startingMode — not applicable to an OpenCode clear replacement
                undefined,
                // forkSession / reservedSessionId — clear uses reopen existingSessionId
                undefined,
                undefined,
                // resumeSessionAt — Claude-only history flag (drops guard not emitted)
                undefined
            )
            expect(engine.getSessionByNamespace(replacementSessionId, 'default')?.metadata).toMatchObject({
                flavor: 'opencode',
                path: '/tmp/project'
            })
            expect(engine.getSessionByNamespace(replacementSessionId, 'default')?.metadata?.opencodeSessionId).toBeUndefined()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                supersededBySessionId: replacementSessionId
            })
        } finally {
            engine.stop()
        }
    })

    it('reserves an independent replacement row for each cleared source', async () => {
        const { engine } = createEngine()
        try {
            const first = createClearSource(engine)
            const second = engine.getOrCreateSession('another-clear-source', {
                path: '/tmp/another-project', host: 'host', machineId: 'machine-1', flavor: 'opencode',
                lifecycleState: 'archived', archiveReason: 'Cleared by /clear'
            }, null, 'default')
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)

            const firstResult = await engine.clearOpenCodeSession(first.id, 'default')
            const secondResult = await engine.clearOpenCodeSession(second.id, 'default')
            expect(firstResult).toMatchObject({ type: 'success' })
            expect(secondResult).toMatchObject({ type: 'success' })
            if (firstResult.type !== 'success' || secondResult.type !== 'success') throw new Error('expected successful clears')
            expect(firstResult.sessionId).not.toBe(secondResult.sessionId)
        } finally {
            engine.stop()
        }
    })

    it('retries a failed spawn against the same durable replacement id', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            const firstSpawn = mock(async () => ({ type: 'error' as const, message: 'runner unavailable' }))
            setSpawn(engine, firstSpawn)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toMatchObject({
                type: 'error', code: 'spawn_failed'
            })

            const pendingId = engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.replacementSessionId
            expect(pendingId).toEqual(expect.any(String))
            if (!pendingId) throw new Error('expected durable replacement id')
            const secondSpawn = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, secondSpawn)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({
                type: 'success', sessionId: pendingId
            })
            expect(secondSpawn.mock.calls[0]?.[12]).toBe(pendingId)
        } finally {
            engine.stop()
        }
    })

    it('returns the durable replacement to a reconnecting clear source without spawning again', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine, { supersededBySessionId: 'already-fresh' })
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({
                type: 'success', sessionId: 'already-fresh'
            })
            expect(spawnSession).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('refuses source metadata that points to a machine outside its namespace', async () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('cross-namespace-clear', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode',
                lifecycleState: 'archived', archiveReason: 'Cleared by /clear'
            }, null, 'other')
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'other')).resolves.toMatchObject({
                type: 'error', code: 'clear_unavailable'
            })
            expect(spawnSession).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('moves pending scheduled prompts to the replacement before it links the archived source', async () => {
        const { store, engine } = createEngine()
        try {
            const source = createClearSource(engine)
            const events: Array<{ type: string, sessionId?: string }> = []
            engine.subscribe((event) => events.push(event))
            const scheduled = store.messages.addMessage(source.id, { text: 'send later' }, 'scheduled-clear', Date.now() + 60_000)
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)

            const result = await engine.clearOpenCodeSession(source.id, 'default')
            expect(result).toMatchObject({ type: 'success' })
            if (result.type !== 'success') throw new Error('expected successful clear')
            expect(store.messages.getAllMessages(source.id)).not.toEqual(expect.arrayContaining([
                expect.objectContaining({ id: scheduled.id })
            ]))
            expect(store.messages.getAllMessages(result.sessionId)).toEqual(expect.arrayContaining([
                expect.objectContaining({ id: scheduled.id, localId: 'scheduled-clear', invokedAt: null })
            ]))
            expect(events).toContainEqual(expect.objectContaining({ type: 'messages-invalidated', sessionId: source.id }))
            expect(events).toContainEqual(expect.objectContaining({ type: 'messages-invalidated', sessionId: result.sessionId }))
        } finally {
            engine.stop()
        }
    })

    it('moves every held prompt to the replacement without falsely consuming it', async () => {
        const { store, engine } = createEngine()
        try {
            const source = createClearSource(engine)
            store.messages.addMessage(source.id, { text: 'rejected immediate' }, 'immediate-after-clear')
            store.messages.addMessage(source.id, { text: 'scheduled transfer' }, 'scheduled-after-clear', Date.now() + 60_000)
            const events: Array<{ type: string, sessionId?: string, localIds?: string[] }> = []
            engine.subscribe((event) => events.push(event))
            setSpawn(engine, mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string })))

            const result = await engine.clearOpenCodeSession(source.id, 'default')
            if (result.type !== 'success') throw new Error('expected successful clear')

            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(result.sessionId)).toEqual(expect.arrayContaining([
                expect.objectContaining({ localId: 'immediate-after-clear', invokedAt: null }),
                expect.objectContaining({ localId: 'scheduled-after-clear', invokedAt: null })
            ]))
            expect(events).not.toContainEqual(expect.objectContaining({ type: 'messages-consumed' }))
        } finally {
            engine.stop()
        }
    })

    it('keeps the replacement copy when source and target share a queued localId', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('duplicate-held-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            store.messages.addMessage(reserved.sessionId, { text: 'authoritative retry' }, 'duplicate-local-id')
            store.messages.addMessage(source.id, { text: 'stale source copy' }, 'duplicate-local-id')
            store.messages.addMessage(source.id, { text: 'unique immediate' }, 'unique-immediate')
            store.messages.addMessage(source.id, { text: 'unique scheduled' }, 'unique-scheduled', Date.now() + 60_000)
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            setSpawn(engine, mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string })))

            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()

            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => ({
                localId: message.localId,
                text: (message.content as { text: string }).text,
                invokedAt: message.invokedAt
            }))).toEqual([
                { localId: 'duplicate-local-id', text: 'authoritative retry', invokedAt: null },
                { localId: 'unique-immediate', text: 'unique immediate', invokedAt: null },
                { localId: 'unique-scheduled', text: 'unique scheduled', invokedAt: null }
            ])
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.supersededBySessionId).toBe(reserved.sessionId)
        } finally { engine.stop() }
    })

    it('refuses before spawning while the source is still active', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toMatchObject({
                type: 'error', code: 'clear_unavailable'
            })
            expect(spawnSession).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })
})
