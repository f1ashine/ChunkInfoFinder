import assert from 'node:assert/strict';
import test from 'node:test';
import Site from '../src/site';

function createSite(): any {
    return Object.create(Site.prototype);
}

test('webpack chunks follow publicPath and runtime prefix', () => {
    const site = createSite();
    const content = `
        var jsonp = window["webpackJsonp"] = window["webpackJsonp"] || [];
        runtime.p = "/static/";
        runtime.u = function(chunkId) {
            return "js/" + ({}[chunkId] || chunkId) + "." + {
                "chunk-12345678": "abcdef12"
            }[chunkId] + ".js";
        };
    `;

    assert.deepEqual(site.getChunkLinks(content), ['/static/js/chunk-12345678.abcdef12.js']);
});

test('ordinary module strings are not treated as webpack chunks', () => {
    const site = createSite();
    const content = `
        var modules = {
            "./media-info.js": 20,
            "../core/transmuxer.js": 21,
            "./player/flv-player.js": 32
        };
        function require(id) { return modules[id]; }
    `;

    assert.deepEqual(site.getChunkLinks(content), []);
    site.packType = 1;
    assert.deepEqual(site.scanPath(content).map((item: any) => item.path), []);
});

test('vite imports include static, re-export and dynamic chunks', () => {
    const site = createSite();
    const content = `
        import "./vendor-react.js";
        export * from "./reexport.mjs";
        const lazy = () => import("./WorkflowEditor-12345678.js?v=1");
        const worker = new URL("./worker.js", import.meta.url);
    `;

    assert.deepEqual(site.getViteLinks(content).sort(), [
        './WorkflowEditor-12345678.js?v=1',
        './reexport.mjs',
        './vendor-react.js',
        './worker.js'
    ].sort());
});

test('script URLs resolve against the document base and support CDN URLs', () => {
    const site = createSite();
    site.url = 'https://example.com/app/index.html';
    site.pageBaseUrl = 'https://example.com/app/';

    assert.equal(site.resolveLink('./js/main.js'), 'https://example.com/app/js/main.js');
    assert.equal(site.resolveLink('/assets/main.js'), 'https://example.com/assets/main.js');
    assert.equal(site.resolveLink('//cdn.example.net/chunk.js'), 'https://cdn.example.net/chunk.js');
    assert.equal(site.resolveLink('https://other.example/chunk.js#fragment'), 'https://other.example/chunk.js');
});

test('HTML base href and modulepreload links are collected', () => {
    const site = createSite();
    site.url = 'https://example.com/app/index.html';
    site.pageBaseUrl = site.url;
    site.jsLinks = new Set();
    site.paths = [];
    site.sensitiveInfo = [];
    site.packType = 2;

    site.getJSLinks(`
        <base href="/static/">
        <script type="module" src="./main.js"></script>
        <link rel="modulepreload" href="./preload-chunk.js">
        <link rel="preload" as="script" href="./preloaded.js">
    `);

    assert.equal(site.pageBaseUrl, 'https://example.com/static/');
    assert.deepEqual([...site.jsLinks].sort(), ['./main.js', './preload-chunk.js', './preloaded.js']);
});

test('no-html mode skips template access and keeps text/JSON output flow', () => {
    const site = createSite();
    site.outputHtml = false;
    site.dirPath = '/directory/that/does/not/exist';

    assert.doesNotThrow(() => site.output2Html());
});
