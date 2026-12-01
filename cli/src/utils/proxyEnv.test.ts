import { describe, expect, it } from 'vitest';
import { configureCodexProxy, ensureAgyProxy, ensureLoopbackProxyBypass } from './proxyEnv';

describe('ensureLoopbackProxyBypass', () => {
    it('adds loopback hosts when NO_PROXY is unset', () => {
        const env: NodeJS.ProcessEnv = {};
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    });

    it('preserves existing entries and appends missing loopback hosts', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'npmjs.org' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('npmjs.org,localhost,127.0.0.1,::1');
    });

    it('does not duplicate already-present hosts', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'LOCALHOST, 127.0.0.1' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('LOCALHOST,127.0.0.1,::1');
    });

    it('reads lowercase no_proxy when NO_PROXY is unset', () => {
        const env: NodeJS.ProcessEnv = { no_proxy: 'example.com,localhost,127.0.0.1,::1' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('example.com,localhost,127.0.0.1,::1');
    });

    it('leaves a wildcard NO_PROXY untouched', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: '*' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('*');
        expect(env.no_proxy).toBeUndefined();
    });
});

describe('ensureAgyProxy', () => {
    it('uses the local Clash HTTP proxy by default', () => {
        const env: NodeJS.ProcessEnv = {};
        ensureAgyProxy(env);
        expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7897');
        expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
        expect(env.ALL_PROXY).toBe('http://127.0.0.1:7897');
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    });

    it('preserves an existing proxy and fills the standard variants', () => {
        const env: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://127.0.0.1:9000' };
        ensureAgyProxy(env);
        expect(env.HTTP_PROXY).toBe('http://127.0.0.1:9000');
        expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:9000');
        expect(env.ALL_PROXY).toBe('http://127.0.0.1:9000');
        expect(env.http_proxy).toBe('http://127.0.0.1:9000');
    });
});

describe('configureCodexProxy', () => {
    it('uses port 7897 and preserves host-specific exclusions', () => {
        const env: NodeJS.ProcessEnv = {
            HTTPS_PROXY: 'http://127.0.0.1:9999', http_proxy: 'http://127.0.0.1:8080', no_proxy: '*,packages.internal'
        };
        configureCodexProxy(env);
        expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
        expect(env.http_proxy).toBe('http://127.0.0.1:7897');
        expect(env.all_proxy).toBe('http://127.0.0.1:7897');
        expect(env.NO_PROXY).toBe('packages.internal,localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe(env.NO_PROXY);
    });

    it('applies the Runner default and lets CLI options override it', () => {
        const env: NodeJS.ProcessEnv = { HAPI_CODEX_PROXY_PORT: '1080' };
        configureCodexProxy(env);
        expect(env.HTTP_PROXY).toBe('http://127.0.0.1:1080');
        configureCodexProxy(env, 8888);
        expect(env.HTTP_PROXY).toBe('http://127.0.0.1:8888');
    });

    it.each([undefined, null])('disables inherited proxies with a direct setting (%s)', port => {
        const env: NodeJS.ProcessEnv = {
            HAPI_CODEX_PROXY_PORT: port === null ? '7897' : 'off', HTTP_PROXY: 'http://127.0.0.1:7897',
            HTTPS_PROXY: 'http://127.0.0.1:7897', ALL_PROXY: 'http://127.0.0.1:7897',
            http_proxy: 'http://127.0.0.1:7897', https_proxy: 'http://127.0.0.1:7897', all_proxy: 'http://127.0.0.1:7897'
        };
        configureCodexProxy(env, port);
        expect(env).toEqual({ HAPI_CODEX_PROXY_PORT: port === null ? '7897' : 'off', NO_PROXY: '*', no_proxy: '*' });
    });

    it('reports an invalid Runner port', () => {
        expect(() => configureCodexProxy({ HAPI_CODEX_PROXY_PORT: '65536' })).toThrow('HAPI_CODEX_PROXY_PORT');
    });
});
