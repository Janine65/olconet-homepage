import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStaticServer } from './static-server.mjs';
import { createHmac } from 'node:crypto';

test('static server serves pages without exposing private files', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'olconet-static-test-'));
  const root = join(temp, 'public');
  await mkdir(join(root, 'reisen'), { recursive: true });
  await mkdir(join(root, '.well-known'), { recursive: true });
  await writeFile(join(root, 'index.html'), '<h1>olconet</h1>');
  await writeFile(join(root, 'reisen', 'index.html'), '<h1>Reisen</h1>');
  await writeFile(join(root, '404.html'), '<h1>Seite nicht gefunden</h1>');
  await writeFile(join(root, '.well-known', 'security.txt'), 'Contact: mailto:security@example.com\n');
  await writeFile(join(root, '.env'), 'private');
  await writeFile(join(temp, 'private.txt'), 'private');
  await symlink(join(temp, 'private.txt'), join(root, 'linked.txt'));
  const server = await createStaticServer(root);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const homepage = await createStaticServer(root, undefined, '/api/public/', { SITE_URL: 'https://site.example' });
  homepage.listen(0, '127.0.0.1');
  await once(homepage, 'listening');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await new Promise((resolve, reject) => homepage.close((error) => error ? reject(error) : resolve()));
    await rm(temp, { recursive: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  for (const path of ['/', '/reisen/', '/health/live', '/health/ready']) {
    assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  }
  const page = await fetch(base);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(await page.text(), '<h1>olconet</h1>');
  assert.match(page.headers.get('permissions-policy'), /^camera=\(\), microphone=\(\)/);
  const adminCsp = page.headers.get('content-security-policy');
  assert.match(adminCsp, /script-src 'self' https:\/\/challenges\.cloudflare\.com; frame-src https:\/\/challenges\.cloudflare\.com$/);
  const head = await fetch(base, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '16');
  assert.equal(await head.text(), '');
  for (const path of ['/.env', '/linked.txt', '/missing']) {
    assert.equal((await fetch(`${base}${path}`)).status, 404, path);
  }
  const notFound = await fetch(`${base}/missing`);
  assert.match(notFound.headers.get('content-type'), /text\/html/);
  assert.equal(await notFound.text(), '<h1>Seite nicht gefunden</h1>');
  assert.equal(await (await fetch(`${base}/.well-known/security.txt`)).text(), 'Contact: mailto:security@example.com\n');
  const homepageBase = `http://127.0.0.1:${homepage.address().port}`;
  const robots = await (await fetch(`${homepageBase}/robots.txt`)).text();
  assert.match(robots, /Sitemap: https:\/\/site\.example\/sitemap\.xml/);
  const sitemap = await (await fetch(`${homepageBase}/sitemap.xml`)).text();
  assert.match(sitemap, /<loc>https:\/\/site\.example\/reisen\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/site\.example\/en\/<\/loc>/);
  assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/%ZZ`)).status, 400);
  const traversalStatus = await new Promise((resolve, reject) => {
    get(`${base}/%2e%2e%2fprivate.txt`, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(traversalStatus, 404);
});

test('admin proxy forwards login, cookies and origin only to its configured backend', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'olconet-proxy-test-'));
  await writeFile(join(temp, 'index.html'), '<h1>Admin</h1>');
  const backend = createServer(async (request, response) => {
    assert.equal(request.url, '/api/auth/login?test=1');
    assert.equal(request.headers.origin, 'http://localhost:18432');
    assert.equal(request.headers['x-olconet-request'], '1');
    assert.equal(request.headers.cookie, 'olconet_session=old');
    assert.equal(request.headers['x-forwarded-host'], undefined);
    let body = '';
    for await (const chunk of request) body += chunk;
    assert.equal(body, '{"email":"test@example.com","password":"test"}');
    response.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': ['olconet_session=new; Path=/api; HttpOnly; SameSite=Strict'],
    });

    response.end('{"user":{"email":"test@example.com"}}');
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const proxy = await createStaticServer(temp, `http://127.0.0.1:${backend.address().port}`);
  const homepage = await createStaticServer(temp, `http://127.0.0.1:${backend.address().port}`, '/api/public/');
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  homepage.listen(0, '127.0.0.1');
  await once(homepage, 'listening');
  t.after(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => homepage.close(resolve));
    if (backend.listening) await new Promise((resolve) => backend.close(resolve));
    await rm(temp, { recursive: true });
  });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const response = await fetch(`${base}/api/auth/login?test=1`, {
    method: 'POST',
    headers: {
      Origin: 'http://localhost:18432',
      'X-Olconet-Request': '1',
      'Content-Type': 'application/json',
      Cookie: 'olconet_session=old',
      'X-Forwarded-Host': 'foreign.example',
    },
    body: '{"email":"test@example.com","password":"test"}',
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { user: { email: 'test@example.com' } });
  const homepageBase = `http://127.0.0.1:${homepage.address().port}`;
  const homepageCsp = (await fetch(homepageBase)).headers.get('content-security-policy');
  assert.match(homepageCsp, /script-src 'self' https:\/\/challenges\.cloudflare\.com; frame-src https:\/\/challenges\.cloudflare\.com$/);
  assert.equal((await fetch(`${homepageBase}/api/admin/reports`)).status, 404);
  assert.equal((await fetch(`${homepageBase}/api/auth/me`)).status, 404);
  assert.equal((await fetch(`${homepageBase}/api/public/../admin/reports`)).status, 404);
  await new Promise((resolve) => backend.close(resolve));
  const unavailable = await fetch(`${base}/api/auth/me`);
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), { message: 'Backend nicht erreichbar.' });
  assert.equal((await fetch(`${base}/`)).status, 200);
  await assert.rejects(createStaticServer(temp, 'http://backend/path'));
  await assert.rejects(createStaticServer(temp, 'file:///tmp'));
});

test('homepage proxy replaces forged visitor proofs with its own signed classification', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'olconet-visitor-proxy-test-'));
  const secret = 'test-only-visitor-secret-at-least-32-characters';
  const backend = createServer((request, response) => {
    const proof = request.headers['x-olconet-visitor-proof'];
    assert.match(proof, /:external$/);
    assert.equal(request.headers['x-olconet-visitor-ip'], '198.51.100.20');
    assert.equal(request.headers['x-olconet-visitor-signature'],
      createHmac('sha256', secret).update(`${proof}\n198.51.100.20`).digest('hex'));
    assert.equal(request.headers['x-forwarded-for'], undefined);
    response.setHeader('Content-Type', 'application/json');
    response.end('{"total":1,"enabled":true}');
  });
  backend.listen(0, '127.0.0.1'); await once(backend, 'listening');
  const proxy = await createStaticServer(temp, `http://127.0.0.1:${backend.address().port}`, '/api/public/', {
    VISITOR_PROXY_SECRET: secret, VISITOR_EXCLUDED_IPS: '203.0.113.10',
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await new Promise(resolve => backend.close(resolve));
    await rm(temp, { recursive: true });
  });
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/api/public/visitors`, {
    method: 'POST', headers: {
      'X-Forwarded-For': '198.51.100.20',
      'X-Olconet-Visitor-Proof': 'forged',
      'X-Olconet-Visitor-Signature': 'forged',
    }, body: '{}',
  });
  assert.deepEqual(await response.json(), { total: 1, enabled: true });
});
