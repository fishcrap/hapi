import { readAgentProxyPort } from '@/persistence';
import { ensureLoopbackProxyBypass } from './proxyEnv';

const PROXY_ENV_KEYS = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
] as const;

function setLocalProxy(env: NodeJS.ProcessEnv, port: number): void {
    for (const key of PROXY_ENV_KEYS) env[key] = `http://127.0.0.1:${port}`;
    // An inherited wildcard would disable the selected proxy for every host.
    env.NO_PROXY = (env.NO_PROXY ?? env.no_proxy ?? '')
        .split(',')
        .filter(entry => entry.trim() !== '*')
        .join(',');
    ensureLoopbackProxyBypass(env);
}

export function ensureAgyProxy(env: NodeJS.ProcessEnv): void {
    const port = readAgentProxyPort();
    if (port !== undefined) {
        setLocalProxy(env, port);
        return;
    }

    const proxy = PROXY_ENV_KEYS
        .map((key) => env[key]?.trim())
        .find((value): value is string => Boolean(value));
    if (!proxy) return;

    for (const key of PROXY_ENV_KEYS) {
        if (!env[key]?.trim()) {
            env[key] = proxy;
        }
    }
    ensureLoopbackProxyBypass(env);
}

export function parseProxyPort(value: string | undefined, option: string): number {
    const port = Number(value);
    if (!value || !/^\d+$/.test(value) || port < 1 || port > 65535) {
        throw new Error(`${option} requires a port between 1 and 65535`);
    }
    return port;
}

export function configureCodexProxy(env: NodeJS.ProcessEnv, proxyPort?: number | null): void {
    let port = proxyPort;
    if (port === undefined) {
        const configuredPort = env.HAPI_CODEX_PROXY_PORT?.trim();
        port = configuredPort === 'off' ? null
            : configuredPort ? parseProxyPort(configuredPort, 'HAPI_CODEX_PROXY_PORT')
            : readAgentProxyPort();
    }

    if (port === null) {
        for (const key of PROXY_ENV_KEYS) delete env[key];
        env.NO_PROXY = env.no_proxy = '*';
    } else if (port !== undefined) {
        setLocalProxy(env, port);
    }
}
