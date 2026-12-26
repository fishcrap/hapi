import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '../sync/syncEngine'
import { extractCodexGoalStatus, extractMessageEventType } from './eventParsing'

describe('extractCodexGoalStatus', () => {
    const content = (status: string, overrides: Record<string, unknown> = {}) => ({ role: 'agent', content: {
        type: 'codex', data: { type: 'thread_goal_updated', thread_id: 'root', goal: { status }, ...overrides }
    } })
    it('accepts structured root goals and explicit goal clearing', () => {
        expect(extractCodexGoalStatus(content('active'), 'root')).toBe('active')
        expect(extractCodexGoalStatus(content('active', { type: 'thread_goal_cleared' }), 'root')).toBeNull()
    })
    it('ignores child goals, other roots, and user-authored lookalikes', () => {
        expect(extractCodexGoalStatus(content('active', { scope_role: 'child' }), 'root')).toBeUndefined()
        expect(extractCodexGoalStatus(content('active', { scope: { role: 'child' } }), 'root')).toBeUndefined()
        expect(extractCodexGoalStatus(content('active', { thread_id: 'other' }), 'root')).toBeUndefined()
        expect(extractCodexGoalStatus({ ...content('active'), role: 'user' }, 'root')).toBeUndefined()
    })
    it('does not interpret malformed or plain text content as Goal state', () => {
        expect(extractCodexGoalStatus(content('active', { goal: {} }), 'root')).toBeUndefined()
        expect(extractCodexGoalStatus({ role: 'agent', content: { type: 'message', message: 'goal active' } }, 'root')).toBeUndefined()
    })
})

describe('extractMessageEventType', () => {
    it('returns the event type from a role-wrapped envelope', () => {
        const event: SyncEvent = {
            type: 'message-received',
            sessionId: 'session-1',
            message: {
                id: 'message-1',
                seq: 1,
                localId: null,
                createdAt: 0,
                content: {
                    role: 'agent',
                    content: {
                        id: 'event-1',
                        type: 'event',
                        data: { type: 'ready' }
                    },
                }
            }
        }

        expect(extractMessageEventType(event)).toBe('ready')
    })

    it('returns the event type from a direct envelope', () => {
        const event: SyncEvent = {
            type: 'message-received',
            sessionId: 'session-1',
            message: {
                id: 'message-2',
                seq: 2,
                localId: null,
                createdAt: 0,
                content: {
                    type: 'event',
                    data: { type: 'ready' }
                }
            }
        }

        expect(extractMessageEventType(event)).toBe('ready')
    })

    it('returns null when the envelope is missing', () => {
        const event: SyncEvent = {
            type: 'message-received',
            sessionId: 'session-1',
            message: {
                id: 'message-3',
                seq: 3,
                localId: null,
                createdAt: 0,
                content: {
                    role: 'agent',
                    content: {
                        type: 'text',
                        text: 'hello'
                    }
                }
            }
        }

        expect(extractMessageEventType(event)).toBeNull()
    })

    it('returns null for non-message events', () => {
        const event: SyncEvent = {
            type: 'session-updated',
            sessionId: 'session-1'
        }

        expect(extractMessageEventType(event)).toBeNull()
    })
})
