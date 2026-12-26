import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const { dir } = vi.hoisted(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os') as typeof import('node:os')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pathJoin } = require('node:path') as typeof import('node:path')
    return { dir: mkdtempSync(pathJoin(tmpdir(), 'hapi-cli-settings-')) }
})

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: dir,
        settingsFile: join(dir, 'settings.json'),
        privateKeyFile: join(dir, 'access.key'),
        runnerStateFile: join(dir, 'runner.state.json'),
        runnerLockFile: join(dir, 'runner.state.json.lock'),
        logsDir: join(dir, 'logs'),
    },
}))

import { readAgentProxyPort, updateSettings } from './persistence'

afterEach(() => {
    rmSync(join(dir, 'settings.json'), { force: true })
    rmSync(join(dir, 'settings.json.lock'), { force: true })
})

describe('updateSettings', () => {
    it('rejects corrupt settings.json and leaves the original bytes intact', async () => {
        const settingsFile = join(dir, 'settings.json')
        writeFileSync(settingsFile, '{not-json')

        await expect(
            updateSettings((current) => ({ ...current, apiUrl: 'http://should-not-write' }))
        ).rejects.toThrow()

        expect(readFileSync(settingsFile, 'utf8')).toBe('{not-json')
    })
})

describe('readAgentProxyPort', () => {
    it('disables the local proxy for absent and null settings', () => {
        expect(readAgentProxyPort()).toBeUndefined()
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({ agentProxyPort: null }))
        expect(readAgentProxyPort()).toBeUndefined()
    })

    it('reads the port from local settings and preserves it across settings updates', async () => {
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({ agentProxyPort: 7897 }))
        await updateSettings(current => ({ ...current, apiUrl: 'http://localhost:3006' }))
        expect(readAgentProxyPort()).toBe(7897)
    })

    it('reports an invalid port', () => {
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({ agentProxyPort: 65536 }))
        expect(() => readAgentProxyPort()).toThrow('settings.json agentProxyPort')
    })
})
