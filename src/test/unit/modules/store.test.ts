import { createClient } from 'redis';

import { MemoryStore, RedisStore, configureDataStore, redisReady, trackRedisClient } from '../../../main/modules/store';

jest.mock('redis', () => ({
  createClient: jest.fn(() => ({ on: jest.fn(), connect: jest.fn().mockResolvedValue(undefined) })),
}));

describe('MemoryStore', () => {
  test('a_document_should_come_back_as_it_was_stored', async () => {
    const store = new MemoryStore();
    await store.set('a', { b: [1, 2] });

    expect(await store.get('a')).toEqual({ b: [1, 2] });
  });

  test('changing_what_was_read_should_not_change_what_is_stored', async () => {
    const store = new MemoryStore();
    await store.set('a', { b: 1 });
    const read = await store.get<{ b: number }>('a');
    (read as { b: number }).b = 2;

    expect(await store.get('a')).toEqual({ b: 1 });
  });

  test('an_expired_document_should_be_gone', async () => {
    jest.useFakeTimers();
    try {
      const store = new MemoryStore();
      await store.set('token', 'x', 60);
      jest.advanceTimersByTime(61_000);

      expect(await store.get('token')).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a_deleted_document_should_be_gone', async () => {
    const store = new MemoryStore();
    await store.set('a', 1);
    await store.delete('a');

    expect(await store.get('a')).toBeUndefined();
  });
});

describe('RedisStore', () => {
  test('documents_should_be_prefixed_json_and_expire_when_asked', async () => {
    const client = { get: jest.fn().mockResolvedValue('{"b":1}'), set: jest.fn(), del: jest.fn() };
    const store = new RedisStore(client, 'p:');

    await store.set('a', { b: 1 }, 30);
    expect(client.set).toHaveBeenCalledWith('p:a', '{"b":1}', { EX: 30 });
    expect(await store.get('a')).toEqual({ b: 1 });

    await store.delete('a');
    expect(client.del).toHaveBeenCalledWith('p:a');
  });

  test('a_missing_key_should_read_as_undefined', async () => {
    const store = new RedisStore({ get: jest.fn().mockResolvedValue(null), set: jest.fn(), del: jest.fn() });

    expect(await store.get('missing')).toBeUndefined();
  });
});

describe('configureDataStore', () => {
  test('the_connection_should_be_pinged_every_five_minutes_so_azure_does_not_drop_it_when_idle', () => {
    configureDataStore({ host: 'apim.redis.cache.windows.net', port: '6380', key: 'a-key', tls: true });

    expect(jest.mocked(createClient).mock.calls[0][0]).toMatchObject({ pingInterval: 300_000 });
  });

  test('a_redis_that_is_down_should_fail_commands_quickly_rather_than_queue_them', () => {
    configureDataStore({ host: 'apim.redis.cache.windows.net', port: '6380', key: 'a-key', tls: true });

    expect(jest.mocked(createClient).mock.calls[0][0]).toMatchObject({
      disableOfflineQueue: true,
      socket: { connectTimeout: 5_000 },
    });
  });
});

describe('redisReady', () => {
  test('without_redis_the_web_runs_on_memory_so_it_should_count_as_ready', () => {
    configureDataStore({ host: '', port: '', key: '', tls: false });
    trackRedisClient('sessions', { isReady: true });

    expect(redisReady()).toBe(true);
  });

  test('it_should_follow_whether_the_records_client_is_connected', () => {
    const client = { on: jest.fn(), connect: jest.fn().mockResolvedValue(undefined), isReady: false };
    jest.mocked(createClient).mockReturnValueOnce(client as never);
    trackRedisClient('sessions', { isReady: true });

    configureDataStore({ host: 'redis', port: '6379', key: '', tls: false });
    expect(redisReady()).toBe(false);

    client.isReady = true;
    expect(redisReady()).toBe(true);
  });

  test('a_disconnected_session_client_should_make_it_not_ready', () => {
    configureDataStore({ host: '', port: '', key: '', tls: false });
    trackRedisClient('sessions', { isReady: false });

    expect(redisReady()).toBe(false);
  });
});
