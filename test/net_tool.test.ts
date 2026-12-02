import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Downloader } from '../src/net_tool';

test('downloader retries interrupted bodies and does not retry 404s', async () => {
    let flakyRequests = 0;
    let missingRequests = 0;
    const server = http.createServer((req, res) => {
        if (req.url === '/flaky.js') {
            flakyRequests += 1;
            if (flakyRequests <= 2) {
                res.writeHead(200, { 'Content-Type': 'application/javascript' });
                res.write('partial');
                setTimeout(() => res.destroy(), 10);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end('window.__flaky = true;');
            return;
        }
        if (req.url === '/missing.js') {
            missingRequests += 1;
            res.writeHead(404);
            res.end();
            return;
        }
        res.writeHead(500);
        res.end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法获取测试服务器地址');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chunkinfofinder-test-'));

    try {
        const downloader = new Downloader(0);
        const files = await downloader.downloadAll([
            `${baseUrl}/flaky.js`,
            `${baseUrl}/missing.js`
        ], {}, dir, 2);

        assert.ok(flakyRequests >= 3);
        assert.equal(missingRequests, 1);
        assert.deepEqual(files, ['flaky.js']);
        assert.equal(await fs.readFile(path.join(dir, 'flaky.js'), 'utf8'), 'window.__flaky = true;');
        await assert.rejects(fs.access(path.join(dir, 'flaky.js.tmp')));
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('source maps resolve relative to the downloaded JavaScript URL', async () => {
    const server = http.createServer((req, res) => {
        if (req.url === '/js/app.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end('window.__app = true;\n//# sourceMappingURL=../maps/app.js.map');
            return;
        }
        if (req.url === '/maps/app.js.map') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                version: 3,
                sources: ['webpack:///src/app.js'],
                sourcesContent: ['window.__source = true;'],
                names: [],
                mappings: ''
            }));
            return;
        }
        res.writeHead(404);
        res.end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('无法获取测试服务器地址');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chunkinfofinder-map-test-'));

    try {
        const downloader = new Downloader(0);
        const files = await downloader.downloadAll([
            `http://127.0.0.1:${address.port}/js/app.js`
        ], {}, dir, 1);

        assert.deepEqual(files, ['js_app.js']);
        assert.equal(
            await fs.readFile(path.join(dir, 'src', 'src_app.js'), 'utf8'),
            'window.__source = true;'
        );
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await fs.rm(dir, { recursive: true, force: true });
    }
});
