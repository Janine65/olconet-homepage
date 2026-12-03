import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { visitorHeaders, visitorProxyConfig } from './visitor-proxy.mjs';

const env = {
  VISITOR_PROXY_SECRET: 'test-only-visitor-secret-at-least-32-characters',
  VISITOR_EXCLUDED_IPS: '203.0.113.10,2001:db8::10',
};
const config = visitorProxyConfig(env);
const request = (peer, forwarded) => ({ socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': forwarded } });

test('visitor proxy excludes local, LAN and configured home IP addresses', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:192.168.1.5', '10.1.2.3', '172.17.0.1', 'fe80::1', 'fd00::1']) {
    assert.match(visitorHeaders(request(ip), config)['x-olconet-visitor-proof'], /:excluded$/);
  }
  for (const ip of ['203.0.113.10', '2001:db8::10']) {
    assert.match(visitorHeaders(request('192.168.1.200', ip), config)['x-olconet-visitor-proof'], /:excluded$/);
  }
});

test('X-Forwarded-For supplies the original client IP with fallback to the peer address', () => {
  const result = visitorHeaders(request('::ffff:172.18.0.2', '198.51.100.20'), config);
  assert.match(result['x-olconet-visitor-proof'], /:external$/);
  assert.equal(result['x-olconet-visitor-ip'], '198.51.100.20');
  assert.equal(result['x-olconet-visitor-signature'],
    createHmac('sha256', env.VISITOR_PROXY_SECRET)
      .update(`${result['x-olconet-visitor-proof']}\n${result['x-olconet-visitor-ip']}`).digest('hex'));
  const chained = visitorHeaders(request('172.18.0.2', '198.51.100.20, 192.168.1.200'), config);
  assert.equal(chained['x-olconet-visitor-ip'], '198.51.100.20');
  for (const forwarded of [undefined, 'invalid']) {
    assert.match(visitorHeaders(request('172.18.0.2', forwarded), config)['x-olconet-visitor-proof'], /:excluded$/);
  }
  assert.match(visitorHeaders(request('203.0.113.99'), config)['x-olconet-visitor-proof'], /:external$/);
});

test('configured home IP is optional; missing secret disables counting', () => {
  const withoutExcluded = visitorProxyConfig({ ...env, VISITOR_EXCLUDED_IPS: '' });
  assert.match(visitorHeaders(request('172.18.0.2', '198.51.100.20'), withoutExcluded)['x-olconet-visitor-proof'], /:external$/);
  assert.match(visitorHeaders(request('127.0.0.1'), withoutExcluded)['x-olconet-visitor-proof'], /:excluded$/);
  assert.deepEqual(visitorHeaders(request('172.18.0.2', '198.51.100.20'), visitorProxyConfig({ ...env, VISITOR_PROXY_SECRET: '' })), {});
  assert.throws(() => visitorProxyConfig({ ...env, VISITOR_EXCLUDED_IPS: 'not-an-ip' }));
  assert.throws(() => visitorProxyConfig({ ...env, VISITOR_PROXY_SECRET: 'short' }));
});
