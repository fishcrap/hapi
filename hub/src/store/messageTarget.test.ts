import { describe, expect, it } from 'bun:test'
import { messageReplacementId } from './messageTarget'

describe('messageReplacementId', () => {
    it('keeps a message on its session unless an OpenCode /clear moved it to a replacement', () => {
        expect(messageReplacementId(null)).toBeNull()
        expect(messageReplacementId('not an object')).toBeNull()
        expect(messageReplacementId({})).toBeNull()
        // Reserved or under way: what is sent to the old row from now on lands on the replacement.
        expect(messageReplacementId({ opencodeClearOperation: { replacementSessionId: 'r', state: 'reserved' } })).toBe('r')
        // Aborted: nothing moved.
        expect(messageReplacementId({ opencodeClearOperation: { replacementSessionId: 'r', state: 'aborted' } })).toBeNull()
        // Completed: the replacement is named on its own, whatever became of the operation record.
        expect(messageReplacementId({ supersededBySessionId: 'r', opencodeClearOperation: { replacementSessionId: 'r', state: 'completed' } })).toBe('r')
        expect(messageReplacementId({ supersededBySessionId: 'r', opencodeClearOperation: { replacementSessionId: 'r', state: 'aborted' } })).toBe('r')
    })
})
