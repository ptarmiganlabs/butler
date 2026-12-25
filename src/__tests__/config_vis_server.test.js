/**
 * Tests that the config visualisation server, as built by app.js, serves the files its page needs.
 *
 * The files are requested from the real server, so that an upgrade of @fastify/static that changes how
 * Butler has to use it makes these tests fail.
 */

import { jest, describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appBasePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const configVisDir = path.join(appBasePath, 'static', 'configvis');
// Hidden files, such as macOS' .DS_Store, are not part of the page and are not served
const configVisFiles = fs.readdirSync(configVisDir).filter((file) => !file.startsWith('.'));

const settings = {
    'Butler.anonTelemetry': false,
    'Butler.configVisualisation.enable': true,
    'Butler.configVisualisation.obfuscate': false,
    'Butler.restServerConfig.enable': false,
};

const securityHeaders = {
    'x-frame-options': 'SAMEORIGIN',
    'x-content-type-options': 'nosniff',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'cross-origin-embedder-policy': 'require-corp',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'no-store',
};

describe('Config visualisation server', () => {
    let servers;
    let configVisServer;
    let startupErrors;

    beforeAll(async () => {
        const mockGlobals = {
            appBasePath,
            appVersion: '1.2.3',
            config: {
                has: (key) => key in settings,
                get: (key) => settings[key],
                toJSON: () => ({ Butler: { logLevel: 'info' } }),
            },
            options: { qsConnection: false },
            logger: { debug: jest.fn(), error: jest.fn(), info: jest.fn(), verbose: jest.fn(), warn: jest.fn(), silly: jest.fn() },
            getErrorMessage: (err) => err?.message || String(err),
            getLoggingLevel: () => 'info',
            initHostInfo: async () => ({
                id: 'test',
                isRunningInDocker: false,
                node: {},
                si: { os: {}, system: {}, cpu: {}, memory: {} },
            }),
            initInfluxDB: async () => {},
            loadApprovedDirectories: async () => {},
        };
        await jest.unstable_mockModule('../globals.js', () => ({ default: mockGlobals }));

        const build = (await import('../app.js')).default;
        servers = await build();
        configVisServer = servers.configVisServer;

        // Jest clears the mocks before each test, so keep what was logged during startup
        startupErrors = [...mockGlobals.logger.error.mock.calls];
    });

    afterAll(async () => {
        await Promise.all(Object.values(servers ?? {}).map((server) => server.close()));
    });

    test('starts without errors', () => {
        expect(startupErrors).toEqual([]);
    });

    test('renders the page with the config', async () => {
        const res = await configVisServer.inject('/');

        expect(res.statusCode).toBe(200);
        expect(res.headers).toMatchObject(securityHeaders);
        expect(res.body).toContain('logLevel');
    });

    test('has every file that the page loads', () => {
        const page = fs.readFileSync(path.join(configVisDir, 'index.html'), 'utf8');
        const loaded = [...page.matchAll(/\s(?:src|href)="(?!https?:)([^"]+)"/g)].map((match) => match[1]);

        expect(loaded.length).toBeGreaterThan(0);
        expect(configVisFiles).toEqual(expect.arrayContaining(loaded));
    });

    test.each(configVisFiles)('serves %s with the security headers', async (file) => {
        const res = await configVisServer.inject(`/${file}`);

        expect(res.statusCode).toBe(200);
        expect(res.headers).toMatchObject(securityHeaders);
        expect(res.rawPayload.equals(fs.readFileSync(path.join(configVisDir, file)))).toBe(true);
    });

    test('answers 404 for a file that does not exist', async () => {
        const res = await configVisServer.inject('/nothing.js');

        expect(res.statusCode).toBe(404);
    });

    test.each(['/%2e%2e%2flogo.svg', '/..%5clogo.svg'])('does not serve files outside its directory: %s', async (url) => {
        const res = await configVisServer.inject(url);

        expect(fs.existsSync(path.join(configVisDir, '..', 'logo.svg'))).toBe(true);
        expect([403, 404]).toContain(res.statusCode);
    });
});
