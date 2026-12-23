import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BitrixClient,
  ReadOnlyViolationError,
  assertReadOnlyMethod,
} from '../src/bitrix-client.ts';
import { parseCliArgs, parseTaskId, redactSecrets, resolveEnvConfig } from '../src/config.ts';

const TEST_WEBHOOK = 'https://portal.bitrix24.com/rest/1/super_secret_token_999/';

test('rejects mutating methods in call() and callBatch() with zero HTTP calls', async () => {
  let httpCalls = 0;
  const client = new BitrixClient({
    webhookUrl: TEST_WEBHOOK,
    minIntervalMs: 0,
    baseRetryDelayMs: 0,
    fetchImpl: async () => {
      httpCalls += 1;
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    },
  });

  const forbiddenMethods = [
    'tasks.task.add',
    'tasks.task.update',
    'tasks.task.delete',
    'task.commentitem.add',
    'im.message.add',
  ];

  for (const method of forbiddenMethods) {
    assert.throws(() => assertReadOnlyMethod(method), ReadOnlyViolationError);
    await assert.rejects(
      () => client.call(method, { title: 'nope' }),
      ReadOnlyViolationError,
    );
    await assert.rejects(
      () =>
        client.callBatch({
          safe: 'tasks.task.get?taskId=1',
          bad: `${method}?taskId=1`,
        }),
      ReadOnlyViolationError,
    );
  }

  assert.equal(httpCalls, 0);
});

test('retries QUERY_LIMIT_EXCEEDED and succeeds on subsequent attempt', async () => {
  let attempts = 0;
  const client = new BitrixClient({
    webhookUrl: TEST_WEBHOOK,
    minIntervalMs: 0,
    baseRetryDelayMs: 5,
    maxRetries: 3,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 3) {
        return new Response(
          JSON.stringify({
            error: 'QUERY_LIMIT_EXCEEDED',
            error_description: 'Too many requests per second',
          }),
          { status: 503 },
        );
      }
      return new Response(
        JSON.stringify({
          result: { task: { id: '42', title: 'Recovered Task' } },
        }),
        { status: 200 },
      );
    },
  });

  const res = await client.call<{ task: { id: string; title: string } }>('tasks.task.get', {
    taskId: 42,
  });

  assert.equal(attempts, 3);
  assert.equal(res.task.title, 'Recovered Task');
});

test('splits more than 50 commands in callBatch() into batches of max 50', async () => {
  const batchSizes: number[] = [];
  const client = new BitrixClient({
    webhookUrl: TEST_WEBHOOK,
    minIntervalMs: 0,
    baseRetryDelayMs: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        cmd: Record<string, string>;
      };
      const keys = Object.keys(body.cmd);
      batchSizes.push(keys.length);
      const subResult: Record<string, unknown> = {};
      for (const key of keys) {
        subResult[key] = { ok: key };
      }
      return new Response(
        JSON.stringify({
          result: {
            result: subResult,
            result_error: {},
          },
        }),
        { status: 200 },
      );
    },
  });

  const commands: Record<string, string> = {};
  for (let i = 1; i <= 125; i += 1) {
    commands[`k_${i}`] = `disk.attachedObject.get?id=${i}`;
  }

  const merged = await client.callBatch(commands);
  assert.deepEqual(batchSizes, [50, 50, 25]);
  assert.equal(Object.keys(merged).length, 125);
  assert.deepEqual(merged['k_125'], { ok: 'k_125' });
});

test('redacts webhook token in error messages and download errors', async () => {
  const leaked = `Failed hitting ${TEST_WEBHOOK}tasks.task.get.json?auth=abc123secret`;
  const cleaned = redactSecrets(leaked, TEST_WEBHOOK);
  assert.equal(cleaned.includes('super_secret_token_999'), false);
  assert.equal(cleaned.includes('abc123secret'), false);
  assert.equal(cleaned.includes('<REDACTED>'), true);

  const client = new BitrixClient({
    webhookUrl: TEST_WEBHOOK,
    minIntervalMs: 0,
    baseRetryDelayMs: 0,
    maxRetries: 0,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          error: 'ACCESS_DENIED',
          error_description: `Token ${TEST_WEBHOOK} failed`,
        }),
        { status: 403 },
      ),
  });

  await assert.rejects(
    () => client.call('tasks.task.get', { taskId: 1 }),
    (err: Error) => {
      assert.equal(err.message.includes('super_secret_token_999'), false);
      return true;
    },
  );
});

test('parses numeric task IDs, Bitrix URLs, and CLI flags accurately', () => {
  assert.equal(parseTaskId('75123'), 75123);
  assert.equal(
    parseTaskId('https://company.bitrix24.ua/company/personal/user/10/tasks/task/view/88412/'),
    88412,
  );
  assert.equal(parseTaskId('https://portal.bitrix24.com/workgroups/group/5/tasks/?taskId=912'), 912);

  const opts = parseCliArgs([
    'https://portal.bitrix24.com/company/personal/user/1/tasks/task/view/505/',
    '--depth',
    '2',
    '--no-parent-chat',
    '--include',
    '11,22',
    '--add-transcript',
    '/tmp/call1.md',
    '--add-transcript=/tmp/call2.txt',
  ]);

  assert.equal(opts.depth, 2);
  assert.equal(opts.noParentChat, true);
  assert.deepEqual(opts.includeTaskIds, [11, 22]);
  assert.deepEqual(opts.addTranscripts, ['/tmp/call1.md', '/tmp/call2.txt']);
});

test('resolveEnvConfig defaults maxVideoSizeMb to 25 and applies MAX_VIDEO_SIZE_MB override', () => {
  const opts = parseCliArgs(['75123']);
  const missingToolDir = path.join(os.tmpdir(), 'b24-nonexistent-env-dir');

  const defaults = resolveEnvConfig(opts, missingToolDir, {});
  assert.equal(defaults.maxFileSizeMb, 25);
  assert.equal(defaults.maxVideoSizeMb, 25);

  const overridden = resolveEnvConfig(opts, missingToolDir, {
    MAX_FILE_SIZE_MB: '10',
    MAX_VIDEO_SIZE_MB: '40',
  });
  assert.equal(overridden.maxFileSizeMb, 10);
  assert.equal(overridden.maxVideoSizeMb, 40);
});
