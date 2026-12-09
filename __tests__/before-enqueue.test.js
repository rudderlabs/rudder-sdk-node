/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
const { default: test } = require('ava');
const { spy, stub, useFakeTimers } = require('sinon');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { spawnSync } = require('node:child_process');
const Analytics = require('../dist/cjs/index');
const { version } = require('../package.json');

const library = { name: 'analytics-node', version };
const SIZE_WARNING =
  'Your message must be < 32kb. This is currently surfaced as a warning. Please update your code';
const input = () => ({ userId: 'u1', event: 'Order', messageId: 'm1', properties: { total: 42 } });
const createClient = (t, options = {}) => {
  const errorHandler = spy();
  const client = new Analytics('key', {
    dataPlaneUrl: 'http://localhost:4065',
    gzip: false,
    flushInterval: 60000,
    retryCount: 0,
    errorHandler,
    ...options,
  });
  client.flushed = true;
  for (const level of ['debug', 'info', 'warn', 'error']) stub(client.logger, level);
  const post = stub(client.axiosInstance, 'post').resolves({ status: 200 });
  t.teardown(() => {
    clearTimeout(client.flushTimer);
    clearTimeout(client.timer);
  });
  return { client, post, errorHandler };
};
const sent = (post) => post.firstCall.args[1].batch[0];

test('edit reaches the wire', async (t) => {
  const { client, post } = createClient(t, {
    beforeEnqueue: (e) => ({ ...e, properties: { total: 99 } }),
  });
  client.track(input());
  await client.flush();
  t.true(post.calledOnce);
  t.is(sent(post).properties.total, 99);
});

for (const policy of ['send', 'drop']) {
  test(`event-shaped thenable is a hook error under ${policy} policy`, async (t) => {
    const { client, post } = createClient(t, {
      beforeEnqueueOnError: policy,
      beforeEnqueue: (e) => ({ ...e, properties: { total: 99 }, then: (resolve) => resolve() }),
    });
    client.track(input());
    await client.flush();
    t.is(post.callCount, policy === 'send' ? 1 : 0);
    if (policy === 'send') t.is(sent(post).properties.total, 42);
    t.true(client.logger.error.calledOnce);
  });
}

test('null drops the event and calls the callback without an error', async (t) => {
  const { client, post, errorHandler } = createClient(t, { beforeEnqueue: () => null });
  const callback = spy();
  t.is(client.track(input(), callback), client);
  await client.flush();
  await nextTurn();
  t.false(post.called);
  t.true(callback.calledOnceWithExactly());
  t.true(client.logger.debug.calledWithExactly('beforeEnqueue dropped track event m1'));
  t.false(errorHandler.called);
});

for (const policy of ['send', 'drop']) {
  test(`throw follows ${policy} policy`, async (t) => {
    const { client, post, errorHandler } = createClient(t, {
      beforeEnqueueOnError: policy,
      beforeEnqueue: (e) => {
        e.properties.total = 99;
        throw new Error('boom');
      },
    });
    const callback = spy();
    client.track(input(), callback);
    await client.flush();
    await nextTurn();
    t.is(post.callCount, policy === 'send' ? 1 : 0);
    if (policy === 'send') t.like(sent(post), input());
    else t.true(callback.calledOnceWithExactly());
    const outcome = policy === 'send' ? 'sending the original event' : 'dropping the event';
    t.true(
      client.logger.error.calledOnceWithExactly(
        `beforeEnqueue failed for track event m1, ${outcome}. Error: boom`,
      ),
    );
    t.false(errorHandler.called);
  });
}

test('send fallback rejects raw input with the same error as no hook', (t) => {
  const plain = createClient(t);
  const { client } = createClient(t, {
    beforeEnqueueOnError: 'send',
    beforeEnqueue: () => {
      throw new Error('boom');
    },
  });
  const message = { userId: {}, event: 'Order' };
  const expected = t.throws(() => plain.client.track(message));
  const actual = t.throws(() => client.track(message));
  t.is(actual.constructor, expected.constructor);
  t.is(actual.message, expected.message);
  t.is(actual.code, expected.code);
  t.is(client.queue.length, 0);
  t.true(client.logger.error.calledOnce);
});

test('throwing hook still drops invalid raw input under drop policy', async (t) => {
  const { client, post, errorHandler } = createClient(t, {
    beforeEnqueueOnError: 'drop',
    beforeEnqueue: () => {
      throw new Error('boom');
    },
  });
  const callback = spy();
  t.notThrows(() => client.track({ userId: {}, event: 'Order' }, callback));
  await client.flush();
  await nextTurn();
  t.is(client.queue.length, 0);
  t.false(post.called);
  t.true(callback.calledOnceWithExactly());
  t.true(client.logger.error.calledOnce);
  t.false(errorHandler.called);
});

test('non-object result is a hook error', async (t) => {
  const { client, post, errorHandler } = createClient(t, { beforeEnqueue: () => 42 });
  client.track(input());
  await client.flush();
  t.like(sent(post), input());
  t.true(client.logger.error.calledOnce);
  t.false(errorHandler.called);
});

test('validation failure follows send and drop policies', async (t) => {
  for (const policy of ['send', 'drop']) {
    const { client, post, errorHandler } = createClient(t, {
      beforeEnqueueOnError: policy,
      beforeEnqueue: (e) => {
        delete e.event;
        return e;
      },
    });
    client.track(input());
    await client.flush();
    t.is(post.callCount, policy === 'send' ? 1 : 0);
    if (policy === 'send') t.like(sent(post), input());
    t.true(client.logger.error.calledOnce);
    t.false(errorHandler.called);
  }
});

test('a changed type is validated by its own rules', async (t) => {
  const { client, post } = createClient(t, { beforeEnqueue: (e) => ({ ...e, type: 'track' }) });
  client.page({ userId: 'u1', name: 'Home' });
  await client.flush();
  t.is(sent(post).type, 'page');
  t.true(client.logger.error.calledOnce);
});

test('hook can fix an invalid call', async (t) => {
  const { client, post } = createClient(t, { beforeEnqueue: (e) => ({ ...e, event: 'Fixed' }) });
  t.notThrows(() => client.track({ userId: 'u1' }));
  await client.flush();
  t.is(sent(post).event, 'Fixed');
  t.false(client.logger.error.called);
});

test('channel and context.library are restored with one warning', async (t) => {
  const { client, post } = createClient(t, {
    beforeEnqueue: (e) => ({ ...e, channel: 'web', context: { library: {}, custom: true } }),
  });
  client.track(input());
  await client.flush();
  t.is(sent(post).channel, 'server');
  t.deepEqual(sent(post).context, { library, custom: true });
  t.true(
    client.logger.warn.calledOnceWithExactly(
      'beforeEnqueue changed channel or context.library; they were restored.',
    ),
  );
});

test('changed messageId is kept; missing or empty messageId is restored silently', async (t) => {
  for (const value of ['m2', undefined, '']) {
    const { client, post } = createClient(t, {
      beforeEnqueue: (e) => {
        if (value === undefined) delete e.messageId;
        else e.messageId = value;
        return e;
      },
    });
    client.track(input());
    await client.flush();
    t.is(sent(post).messageId, value || 'm1');
    t.false(client.logger.warn.called);
    t.false(client.logger.error.called);
  }
});

for (const policy of ['send', 'drop']) {
  test(`oversized result missing a required field follows ${policy} policy`, async (t) => {
    const { client, post } = createClient(t, {
      beforeEnqueueOnError: policy,
      beforeEnqueue: (e) => {
        delete e.event;
        e.properties = { blob: 'x'.repeat(33 * 1024) };
        return e;
      },
    });
    client.track(input());
    await client.flush();
    t.is(post.callCount, policy === 'send' ? 1 : 0);
    if (policy === 'send') t.like(sent(post), input());
    const outcome = policy === 'send' ? 'sending the original event' : 'dropping the event';
    t.true(client.logger.error.calledOnce);
    t.true(
      client.logger.error.firstCall.args[0].includes(
        `beforeEnqueue failed for track event m1, ${outcome}.`,
      ),
    );
    t.true(client.logger.error.firstCall.args[0].includes('You must pass an "event".'));
  });
}

test('oversized valid result is sent with the usual size warning and message', async (t) => {
  const { client, post } = createClient(t, {
    beforeEnqueue: (e) => ({ ...e, properties: { blob: 'x'.repeat(33 * 1024) } }),
  });
  client.track(input());
  const queued = client.queue[0].message;
  t.true(client.logger.info.calledOnceWithExactly(SIZE_WARNING, queued));
  await client.flush();
  t.is(sent(post).properties.blob.length, 33 * 1024);
  t.false(client.logger.error.called);
});

for (const change of [{ type: 'unknown' }, { event: 42 }]) {
  test(`oversized result with invalid ${Object.keys(change)[0]} is a hook error`, async (t) => {
    const { client, post } = createClient(t, {
      beforeEnqueueOnError: 'drop',
      beforeEnqueue: (e) => ({ ...e, ...change, properties: { blob: 'x'.repeat(33 * 1024) } }),
    });
    client.track(input());
    await client.flush();
    t.false(post.called);
    t.true(client.logger.error.calledOnce);
  });
}

test('send fallback warns and sends an oversized original missing a required field', async (t) => {
  const { client, post } = createClient(t, { beforeEnqueue: () => 42 });
  const message = { userId: 'u1', properties: { blob: 'x'.repeat(33 * 1024) } };
  t.notThrows(() => client.track(message));
  t.true(client.logger.info.calledOnceWithExactly(SIZE_WARNING, message));
  await client.flush();
  t.like(sent(post), message);
  t.is(sent(post).event, undefined);
  t.true(client.logger.error.calledOnce);
});

test('send fallback warns and sends an oversized valid original', async (t) => {
  const { client, post } = createClient(t, { beforeEnqueue: () => 42 });
  const message = { ...input(), properties: { blob: 'x'.repeat(33 * 1024) } };
  client.track(message);
  t.true(client.logger.info.calledOnceWithExactly(SIZE_WARNING, message));
  await client.flush();
  t.like(sent(post), message);
  t.true(client.logger.error.calledOnce);
});

test('without a hook, an oversized invalid event is warned and sent unchanged', async (t) => {
  const { client, post } = createClient(t);
  const message = { userId: 'u1', messageId: 'm1', properties: { blob: 'x'.repeat(33 * 1024) } };
  t.notThrows(() => client.track(message));
  t.true(client.logger.info.calledOnceWithExactly(SIZE_WARNING, message));
  await client.flush();
  t.like(sent(post), message);
  t.is(sent(post).event, undefined);
  t.false(client.logger.error.called);
});

for (const [mode, beforeEnqueue] of [
  ['without a hook', undefined],
  ['with a send fallback', () => 42],
]) {
  test(`an invalid event still fails validation when only sentAt pushes it over the limit ${mode}`, async (t) => {
    const { client, post } = createClient(t, { beforeEnqueue });
    const message = { userId: 'u1', properties: { blob: '' } };
    const sizeWithSentAt = Buffer.byteLength(JSON.stringify({ ...message, sentAt: new Date(0) }));
    message.properties.blob = 'x'.repeat(32 * 1024 - sizeWithSentAt);

    t.throws(() => client.track(message), { message: 'You must pass an "event".' });
    await client.flush();
    t.false(post.called);
  });
}

for (const [mode, beforeEnqueue] of [
  ['without a hook', undefined],
  ['with a hook', (event) => event],
  ['with a send fallback', () => 42],
]) {
  test(`size warning includes the per-event sentAt ${mode}`, async (t) => {
    const { client, post } = createClient(t, { beforeEnqueue });
    const maxBytes = 32 * 1024;
    const message = {
      ...input(),
      type: 'track',
      channel: 'server',
      context: { library },
      _metadata: { nodeVersion: process.versions.node },
      originalTimestamp: new Date(0),
      properties: { blob: '' },
    };
    const baseBytes = Buffer.byteLength(JSON.stringify({ ...message, sentAt: new Date(0) }));
    const underLimit = { ...message, properties: { blob: 'x'.repeat(maxBytes - baseBytes - 1) } };

    client.track(underLimit);
    client.track({ ...underLimit, sentAt: new Date(0) });
    t.false(client.logger.info.called);

    client.track({ ...message, properties: { blob: 'x'.repeat(maxBytes - baseBytes) } });
    t.true(client.logger.info.calledOnceWith(SIZE_WARNING));

    await client.flush();
    t.deepEqual(
      post.firstCall.args[1].batch.map((event) => Buffer.byteLength(JSON.stringify(event))),
      [maxBytes - 1, maxBytes - 1, maxBytes],
    );
  });
}

test('hook runs once across HTTP retries', async (t) => {
  const hook = spy((e) => e);
  const { client, post } = createClient(t, {
    beforeEnqueue: hook,
    retryCount: 1,
    retryConfig: { baseDelay: 10, jitterRatio: 0 },
  });
  post.restore();
  const requests = [];
  client.axiosInstance.defaults.adapter = async (config) => {
    requests.push(config.data);
    if (requests.length === 1)
      throw Object.assign(new Error('retry'), { config, response: { status: 503 } });
    return { status: 200, data: {}, headers: {}, config };
  };
  client.track(input());
  await client.flush();
  t.is(requests.length, 2);
  t.is(requests[0], requests[1]);
  t.true(hook.calledOnce);
});

test('async rejection is contained under strict unhandled rejection handling', (t) => {
  const result = spawnSync(
    process.execPath,
    [
      '--unhandled-rejections=strict',
      '-e',
      `
    const assert = require('node:assert/strict');
    const Analytics = require(${JSON.stringify(require.resolve('../dist/cjs/index'))});
    const client = new Analytics('key', { dataPlaneUrl: 'https://dataplane.test', beforeEnqueue: async () => { throw Error('async'); } });
    client.flushed = true;
    client.logger.error = () => {};
    client.track({ userId: 'u1', event: 'Order' });
    clearTimeout(client.flushTimer);
    clearTimeout(client.timer);
    assert.equal(client.queue.length, 1);
    setImmediate(() => console.log('contained'));
  `,
    ],
    { encoding: 'utf8', timeout: 3000 },
  );
  t.is(result.error, undefined);
  t.is(result.status, 0, result.stderr);
  t.is(result.stdout.trim(), 'contained');
});

test('option validation', (t) => {
  for (const beforeEnqueue of [42, 'hook', {}])
    t.throws(
      () => new Analytics('key', { dataPlaneUrl: 'https://dataplane.test', beforeEnqueue }),
      { name: 'AssertionError', message: 'beforeEnqueue must be a function.' },
    );
  t.throws(
    () =>
      new Analytics('key', {
        dataPlaneUrl: 'https://dataplane.test',
        beforeEnqueueOnError: 'retry',
      }),
    { name: 'AssertionError', message: "beforeEnqueueOnError must be 'send' or 'drop'." },
  );
  for (const beforeEnqueue of [undefined, null, (e) => e])
    t.notThrows(() => createClient(t, { beforeEnqueue }));
});

test('without a hook, validation and delivery are unchanged', async (t) => {
  const clock = useFakeTimers({ toFake: ['Date'] });
  t.teardown(() => clock.restore());
  const plain = createClient(t);
  const hooked = createClient(t, { beforeEnqueue: (e) => e });
  t.throws(() => plain.client.track({ userId: 'u1' }), { message: 'You must pass an "event".' });
  plain.client.track(input());
  hooked.client.track(input());
  await plain.client.flush();
  await hooked.client.flush();
  t.deepEqual(plain.post.firstCall.args, hooked.post.firstCall.args);
});

test('beforeEnqueue receives the client instance as this', async (t) => {
  let seenThis;
  const { client, post } = createClient(t, {
    beforeEnqueue(event) {
      seenThis = this;
      return {
        ...event,
        properties: { ...event.properties, writeKeyLength: this.writeKey.length },
      };
    },
  });
  client.track(input());
  await client.flush();
  t.is(seenThis, client);
  t.true(post.calledOnce);
  t.is(sent(post).properties.writeKeyLength, client.writeKey.length);
  t.false(client.logger.error.called);
});
