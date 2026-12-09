import test from 'node:test';
import assert from 'node:assert/strict';

import { buildApp } from '../src/app.js';

function makeApp(t) {
  const app = buildApp({ logger: false });
  t.after(() => app.close());
  return app;
}

test('GET /health returns "ok" with security headers', async (t) => {
  const app = makeApp(t);

  const response = await app.inject({ method: 'GET', url: '/health' });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body, 'ok');
  assert.match(response.headers['content-type'], /^text\/plain/);

  const csp = response.headers['content-security-policy'];
  assert.ok(csp, 'CSP header is present');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.match(csp, /img-src 'self' data:/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.doesNotMatch(csp, /unsafe-eval/);

  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'same-origin');
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('HEAD /health returns the headers the acceptance check looks for', async (t) => {
  const app = makeApp(t);

  const response = await app.inject({ method: 'HEAD', url: '/health' });

  assert.equal(response.statusCode, 200);
  assert.ok(response.headers['content-security-policy']);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
});

test('static stylesheet is served locally', async (t) => {
  const app = makeApp(t);

  const response = await app.inject({ method: 'GET', url: '/css/app.css' });

  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^text\/css/);
  assert.ok(response.headers['content-security-policy']);
});

test('unknown route renders the 404 page without leaking internals', async (t) => {
  const app = makeApp(t);

  const response = await app.inject({
    method: 'GET',
    url: '/does-not-exist',
    headers: { accept: 'text/html' },
  });

  assert.equal(response.statusCode, 404);
  assert.match(response.headers['content-type'], /^text\/html/);
  assert.match(response.body, /Page not found/);
  assert.match(response.body, /<main id="main"/);
  assert.doesNotMatch(response.body, /stack|node_modules|at .*\.js:\d+/);
});
