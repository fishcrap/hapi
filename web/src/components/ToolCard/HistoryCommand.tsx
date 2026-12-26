import { useQuery } from '@tanstack/react-query'
import { isObject } from '@hapi/protocol'
import type { ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import type { ToolCallBlock } from '@/chat/types'
import { useTranslation } from '@/lib/use-translation'

function previewId(value: unknown): string | null {
    return isObject(value) && typeof value.__hapiHistoryId === 'string' ? value.__hapiHistoryId : null
}

export function hasCommandPreview(block: ToolCallBlock): boolean {
    return Boolean(previewId(block.tool.input) || previewId(block.tool.result))
}

// Only mounted for a deferred command when its details are actually visible.
// Never replace the summary in the history store or its persisted snapshot.
export function HistoryCommand(props: {
    api: ApiClient
    sessionId: string
    block: ToolCallBlock
    children: (block: ToolCallBlock) => ReactNode
}) {
    const { t } = useTranslation()
    const { block, api, sessionId } = props
    const input = previewId(block.tool.input)
    const output = previewId(block.tool.result)
    const query = useQuery({
        queryKey: ['history-command', sessionId, block.tool.id, input, output],
        staleTime: Infinity,
        gcTime: 60_000,
        retry: 1,
        queryFn: async ({ signal }) => {
            async function load(id: string, key: 'input' | 'output') {
                const detail = await api.getHistoryCommand(sessionId, id, signal)
                if (detail.key !== key || detail.callId !== block.tool.id) throw new Error('Command mismatch')
                return detail.body
            }
            return Promise.all([input && load(input, 'input'), output && load(output, 'output')])
        }
    })
    if (query.isError) {
        return <button type="button" className="p-3 text-[var(--app-link)]" onClick={() => void query.refetch()}>
            {t('button.retry')}
        </button>
    }
    if (!query.data) return <div className="p-3" role="status">{t('misc.loading')}</div>
    const [fullInput, fullResult] = query.data
    // A history page can begin with a result whose matching call is on
    // the preceding page. The reducer derives its input from that result.
    const original = block.tool.input
    const commandInput = !fullInput && fullResult && isObject(original) && isObject(block.tool.result)
        && typeof fullResult.command === 'string' && original.command === block.tool.result.command
        ? { ...original, command: fullResult.command, command_actions: fullResult.command_actions }
        : original
    return props.children({
        ...block,
        tool: { ...block.tool, input: fullInput ?? commandInput, result: fullResult ?? block.tool.result }
    })
}
