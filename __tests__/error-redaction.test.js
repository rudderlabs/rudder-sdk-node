/* eslint-disable unicorn/filename-case -- `__tests__` is the test directory */
const { default: test } = require('ava');
const http = require('node:http');
const { inspect } = require('node:util');
const { gunzipSync } = require('node:zlib');
const axios = require('axios');
const Analytics = require('../dist/cjs/index');

const writeKey = 'redaction-regression-write-key';
const token = Buffer.from(`${writeKey}:`).toString('base64');

async function receiver(t, respond) {
  const server = http.createServer(respond);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.teardown(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function client(t, url, options = {}) {
  const analytics = new Analytics(writeKey, {
    dataPlaneUrl: url,
    logLevel: 'none',
    retryCount: 0,
    ...options,
  });
  analytics.flushed = true;
  t.teardown(() => {
    clearTimeout(analytics.timer);
    clearTimeout(analytics.flushTimer);
  });
  return analytics;
}

function safeDump(t, value) {
  for (const output of [inspect(value, { depth: Infinity }), JSON.stringify(value)]) {
    t.false(output.includes(writeKey), 'dump must not contain the write key');
    t.false(output.includes(token), 'dump must not contain the Basic token');
  }
}

const fastRetries = { baseDelay: 10, jitterRatio: 0 };

test('delivery errors omit credentials and shared agents after retries are exhausted', async (t) => {
  const url = await receiver(t, (req, res) => {
    req.resume();
    res.writeHead(503).end('unavailable');
  });
  const agent = new http.Agent({ keepAlive: true });
  t.teardown(() => agent.destroy());
  const errors = [];
  const analytics = client(t, url, {
    axiosConfig: { httpAgent: agent },
    retryConfig: { ...fastRetries, maxRetries: 1 },
    errorHandler: (error) => {
      errors.push(error);
    },
  });
  const callbackErrors = [];
  analytics.track({ event: 'agent redaction', userId: 'user' }, (error) =>
    callbackErrors.push(error),
  );
  const flushError = await new Promise((resolve) => {
    analytics.flush(resolve);
  });
  t.is(errors.length, 1);
  t.is(callbackErrors[0], errors[0]);
  t.is(flushError, errors[0]);
  t.is(errors[0].name, 'DeliveryError');
  t.is(errors[0].outcome, 'retry-exhausted');
  t.is(errors[0].statusCode, 503);
  t.is(errors[0].reason, 'unavailable');
  t.is(errors[0].attempts, 2);
  safeDump(t, errors[0]);
  t.is(analytics.axiosInstance.defaults.httpAgent, agent);
});

test('transport errors keep their code and omit credentials', async (t) => {
  const analytics = client(t, 'http://127.0.0.1:1');
  const errors = [];
  analytics.track({ event: 'refused', userId: 'user' }, (error) => errors.push(error));
  await analytics.flush();
  await new Promise((resolve) => setImmediate(resolve));
  t.is(errors[0].code, 'ECONNREFUSED');
  t.is(errors[0].failureReason, 'client-network');
  t.true(errors[0].cause.isAxiosError);
  t.is(errors[0].cause.config.auth, undefined);
  safeDump(t, errors[0]);
});

test('retries send the unchanged gzip payload', async (t) => {
  const bodies = [];
  const url = await receiver(t, (req, res) => {
    t.is(req.headers.authorization, `Basic ${token}`);
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks));
      res.writeHead(bodies.length < 3 ? 503 : 200).end();
    });
  });
  const analytics = client(t, url, { retryConfig: { ...fastRetries, maxRetries: 2 } });
  analytics.track({ event: 'unchanged payload', userId: 'user' });
  await analytics.flush();
  t.is(bodies.length, 3, 'both configured retries must run');
  for (const body of bodies) t.deepEqual(body, bodies[0]);
  t.is(JSON.parse(gunzipSync(bodies[0])).batch[0].event, 'unchanged payload');
});

test('persistent processor redacts terminal errors before both callback boundaries', async (t) => {
  const url = await receiver(t, (req, res) => {
    req.resume();
    res.writeHead(400).end();
  });
  const analytics = client(t, url);
  let processJob;
  analytics.pQueue = {
    on() {},
    process(handler) {
      processJob = handler;
    },
  };
  const errors = [];
  analytics.pCallbacksMap.set('job-1', [(error) => errors.push(error)]);
  analytics.addPersistentQueueProcessor();
  const data = analytics._getDataForPersistenceQueue({
    jobId: 'job-1',
    description: 'redaction-test',
    attempts: 0,
    request: { auth: { username: writeKey }, headers: {}, data: { batch: [] } },
  });
  await new Promise((resolve) => {
    processJob({ data }, (error) => {
      errors.push(error);
      resolve();
    });
  });
  t.is(errors.length, 2);
  t.is(errors[0], errors[1]);
  t.is(errors[0].statusCode, 400);
  t.is(errors[0].failureReason, 'bad-request');
  safeDump(t, errors[0]);
});

test('a caller Axios client with its own axios-retry does not retry behind the SDK', async (t) => {
  const { default: esmAxios } = await import('axios');
  const { default: axiosRetry } = await import('axios-retry');
  t.not(esmAxios.AxiosHeaders, axios.AxiosHeaders, 'test needs separate AxiosHeaders classes');

  const requests = [];
  const url = await receiver(t, (req, res) => {
    requests.push({ at: Date.now(), headers: req.headers });
    t.is(req.headers.authorization, `Basic ${token}`);
    req.resume();
    if (requests.length === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' }).end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });

  // An ESM client with its own retry interceptor, passed to the CommonJS SDK
  const callerClient = esmAxios.create();
  axiosRetry(callerClient, { retries: 3, retryDelay: () => 0, retryCondition: () => true });
  const analytics = client(t, url, {
    gzip: false,
    retryConfig: { ...fastRetries, maxRetries: 1 },
    axiosInstance: callerClient,
  });

  const callbackErrors = [];
  analytics.track({ event: 'esm axios headers', userId: 'user-1' }, (error) =>
    callbackErrors.push(error),
  );
  await analytics.flush();
  await new Promise((resolve) => setImmediate(resolve));

  t.is(requests.length, 2);
  t.deepEqual(callbackErrors, [undefined]);
  // Retry-After from the ESM client's AxiosHeaders sets the delay floor
  t.true(requests[1].at - requests[0].at >= 1000);
  t.is(requests[0].headers['rsa-retry-attempt'], undefined);
  t.is(requests[1].headers['rsa-retry-attempt'], '1');
  t.is(requests[1].headers['rsa-retry-reason'], 'server-503');
});
