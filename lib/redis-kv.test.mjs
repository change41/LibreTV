import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedisKvAdapter, resolveRedisConfig } from './redis-kv.mjs';

test('resolveRedisConfig parses REDIS_URL and REDIS_HOST configurations cleanly', () => {
  assert.equal(resolveRedisConfig({}), null);

  const fromUrl = resolveRedisConfig({
    REDIS_URL: 'redis://redis:6379/1',
    REDIS_KEY_PREFIX: 'custom',
  });
  assert.equal(fromUrl.mode, 'url');
  assert.equal(fromUrl.url, 'redis://redis:6379/1');
  assert.equal(fromUrl.prefix, 'custom:');

  const fromHost = resolveRedisConfig({
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6380',
    REDIS_PASSWORD: 'secret',
    REDIS_DB: '2',
  });
  assert.equal(fromHost.mode, 'host');
  assert.equal(fromHost.options.host, '127.0.0.1');
  assert.equal(fromHost.options.port, 6380);
  assert.equal(fromHost.options.password, 'secret');
  assert.equal(fromHost.options.db, 2);
});

test('createRedisKvAdapter implements Workers KV get/put/delete with prefix and graceful degradation', async () => {
  const store = new Map();
  const mockClient = {
    status: 'ready',
    async get(key) {
      return store.has(key) ? store.get(key).value : null;
    },
    async set(key, value, mode, ttl) {
      store.set(key, { value, mode, ttl });
      return 'OK';
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    },
    async ping() {
      return 'PONG';
    },
  };

  const kv = createRedisKvAdapter(mockClient, { prefix: 'libretv:', logger: { warn() {} } });
  assert.equal(kv.isConnected(), true);

  await kv.put('cfg:u1', JSON.stringify({ ok: true }), { expirationTtl: 3600 });
  assert.deepEqual(store.get('libretv:cfg:u1'), {
    value: JSON.stringify({ ok: true }),
    mode: 'EX',
    ttl: 3600,
  });

  assert.equal(await kv.get('cfg:u1'), JSON.stringify({ ok: true }));
  assert.deepEqual(await kv.get('cfg:u1', 'json'), { ok: true });

  await kv.delete('cfg:u1');
  assert.equal(await kv.get('cfg:u1'), null);

  // Degrades cleanly when Redis is not ready
  mockClient.status = 'reconnecting';
  assert.equal(kv.isConnected(), false);
  assert.equal(await kv.get('cfg:u1'), null);
  assert.equal(await kv.put('cfg:u1', 'x', { expirationTtl: 60 }), false);
});
