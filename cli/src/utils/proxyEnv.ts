/**
 * Loopback proxy bypass.
 *
 * The CLI talks to itself and to local agents over loopback HTTP (hook
 * forwarder -> hook server, control client -> runner, claude -> local MCP
 * server). Bun's fetch AND its node:http implementation honor the
 * HTTP_PROXY/HTTPS_PROXY env vars, so when the user's shell exports a proxy
 * (e.g. Surge/Clash with `HTTP_PROXY=http://127.0.0.1:1080`) without
 * excluding localhost in NO_PROXY, every loopback request is routed through
 * the proxy — which may forward "127.0.0.1" to a remote node where nothing
 * is listening. Symptom: SessionStart hooks never arrive, transcripts never
 * sync, web UI stays empty.
 *
 * Fix: make sure NO_PROXY always covers loopback. Children (claude, runner,
 * hook-forwarder) inherit the patched env, so their loopback traffic is
 * covered too. Non-loopback traffic keeps using the configured proxy.
 */

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

const PROXY_ENV_KEYS = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
] as const;

const DEFAULT_LOCAL_PROXY_PORT = 7897;

export function ensureLoopbackProxyBypass(env: NodeJS.ProcessEnv = process.env): void {
    const existing = env.NO_PROXY ?? env.no_proxy ?? '';
    const entries = existing
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);

    const present = new Set(entries.map((entry) => entry.toLowerCase()));
    if (present.has('*')) {
        return;
    }

    for (const host of LOOPBACK_HOSTS) {
        if (!present.has(host)) {
            entries.push(host);
        }
    }

    const merged = entries.join(',');
    env.NO_PROXY = merged;
    env.no_proxy = merged;
}

/**
 * Give AGY a usable local proxy when the shell has no proxy configured.
 * AGY uses HTTPS requests for its Google endpoints, so the proxy URL is
 * intentionally an HTTP URL for both HTTP_PROXY and HTTPS_PROXY.
 */
export function ensureAgyProxy(env: NodeJS.ProcessEnv = process.env): void {
    const configuredProxy = PROXY_ENV_KEYS
        .map((key) => env[key]?.trim())
        .find((value): value is string => Boolean(value));
    const proxy = configuredProxy ?? `http://127.0.0.1:${DEFAULT_LOCAL_PROXY_PORT}`;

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
            : parseProxyPort(configuredPort || String(DEFAULT_LOCAL_PROXY_PORT), 'HAPI_CODEX_PROXY_PORT');
    }

    if (port === null) {
        for (const key of PROXY_ENV_KEYS) delete env[key];
        env.NO_PROXY = env.no_proxy = '*';
        return;
    }

    for (const key of PROXY_ENV_KEYS) env[key] = `http://127.0.0.1:${port}`;
    // An inherited wildcard would disable the selected proxy for every host.
    env.NO_PROXY = (env.NO_PROXY ?? env.no_proxy ?? '')
        .split(',')
        .filter(entry => entry.trim() !== '*')
        .join(',');
    ensureLoopbackProxyBypass(env);
}
