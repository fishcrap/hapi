import type { SessionRedirectStore } from './sessionRedirectStore'

/** A reserved target can hold queued messages. Only the clear workflow may start it. */
export function clearInProgress(session: {
    metadata?: { opencodeClearOperation?: { state?: string } | null } | null
}): boolean {
    const operation = session.metadata?.opencodeClearOperation
    return !!operation && operation.state !== 'completed' && operation.state !== 'aborted'
}

/**
 * The next session in an OpenCode clear operation. An OpenCode
 * `/clear` continues the session in a replacement row: from the moment one is
 * reserved, messages for the old id go to the replacement, and they keep
 * doing so once the clear completes. A clear that was aborted leaves them where
 * they were.
 */
export function messageReplacementId(metadata: unknown): string | null {
    if (typeof metadata !== 'object' || metadata === null) return null
    const { opencodeClearOperation, supersededBySessionId } = metadata as {
        opencodeClearOperation?: { replacementSessionId?: string; state?: string }
        supersededBySessionId?: string
    }
    const replacement = supersededBySessionId
        ?? (opencodeClearOperation?.state !== 'aborted' ? opencodeClearOperation?.replacementSessionId : undefined)
    return typeof replacement === 'string' && replacement.length > 0 ? replacement : null
}

type TargetSession = { id: string; namespace: string; metadata?: unknown }

/** A reservation accepts queued messages, but only a completed clear
 * transfers permanent ownership of jobs, members and peer callers. */
export function committedMessageTarget<T extends TargetSession>(chain: T[]): T | undefined {
    let target = chain[0]
    for (const next of chain.slice(1)) {
        const meta = target?.metadata as { supersededBySessionId?: string; opencodeClearOperation?: { state?: string } } | null
        if (!meta?.supersededBySessionId && meta?.opencodeClearOperation?.state !== 'completed') break
        target = next
    }
    return target
}

/**
 * Keep the original row and every successor for notice deduplication. Both
 * cache-side wake decisions and transactional writes validate the entire path.
 */
export function resolveMessageTargetChain<T extends TargetSession>(
    source: T,
    lookup: (id: string) => T | null | undefined,
    redirects: Pick<SessionRedirectStore, 'resolveForMessages'>
): T[] | null {
    const chain = [source]
    const seen = new Set([source.id])
    let current = source
    while (true) {
        const id = messageReplacementId(current.metadata)
        if (id === null) return chain
        if (seen.has(id)) return null
        // A native-session merge removes its source row. A live row always
        // takes precedence, even when it belongs to a different namespace.
        let next = lookup(id)
        if (!next) {
            const survivor = redirects.resolveForMessages(id, source.namespace)
            if (!survivor || seen.has(survivor)) return null
            next = lookup(survivor)
        }
        if (!next || next.namespace !== source.namespace) return null
        seen.add(id)
        seen.add(next.id)
        chain.push(next)
        current = next
    }
}
