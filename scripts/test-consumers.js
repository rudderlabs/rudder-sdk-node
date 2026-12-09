const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repositoryRoot = path.resolve(__dirname, '..');
const packageManifest = JSON.parse(
  fs.readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'),
);
const tscBin = path.join(repositoryRoot, 'node_modules', '.bin', 'tsc');

function parseArgs(argv) {
  let tarballPath = null;
  let skipTypecheck = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tarball' && argv[i + 1]) {
      tarballPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--skip-typecheck') {
      skipTypecheck = true;
    }
  }
  return { tarballPath, skipTypecheck };
}

function runCommand(command, args, cwd) {
  execFileSync(command, args, {
    cwd,
    stdio: 'inherit',
    env: {
      ...process.env,
      HUSKY: '0',
    },
  });
}

function packDist(destinationDir) {
  const output = execFileSync(
    'npm',
    [
      'pack',
      './dist',
      '--ignore-scripts',
      '--foreground-scripts=false',
      '--json',
      '--pack-destination',
      destinationDir,
    ],
    {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        HUSKY: '0',
      },
    },
  );
  const parsed = JSON.parse(output);
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0].filename) {
    throw new Error('npm pack did not produce a single tarball.');
  }
  return path.join(destinationDir, parsed[0].filename);
}

function writeCommonRuntimeFixtures(projectDir, expectBullInstalled) {
  const cjsScript = `'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const Analytics = require('@rudderstack/rudder-sdk-node');
const pkg = require('@rudderstack/rudder-sdk-node/package.json');

assert.strictEqual(typeof Analytics, 'function', 'CJS require() must return Analytics constructor');
assert.strictEqual(pkg.version, ${JSON.stringify(packageManifest.version)});

// Verify internal deep-import paths are encapsulated in v4
assert.throws(
  () => require('@rudderstack/rudder-sdk-node/cjs/Logger.js'),
  (err) => err && err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
);

async function run() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body =
        req.headers['content-encoding'] === 'gzip'
          ? JSON.parse(zlib.gunzipSync(raw).toString('utf8'))
          : JSON.parse(raw.toString('utf8'));
      received.push({ headers: req.headers, body, url: req.url });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const client = new Analytics('consumer-cjs-key', {
      dataPlaneUrl: \`http://127.0.0.1:\${port}\`,
      flushAt: 1,
      gzip: true,
      retryCount: 0,
      logLevel: 'error',
    });

    await new Promise((resolve, reject) => {
      client.track({ userId: 'cjs-user', event: 'CJS Consumer Event' }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    await client.flush();

    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].url, '/v1/batch');
    assert.strictEqual(received[0].headers['user-agent'], \`analytics-node/\${pkg.version}\`);
    assert.strictEqual(received[0].headers['content-encoding'], 'gzip');
    assert.strictEqual(received[0].body.batch[0].event, 'CJS Consumer Event');
    assert.strictEqual(received[0].body.batch[0].context.library.version, pkg.version);

    if (${JSON.stringify(expectBullInstalled)}) {
      // With bull installed, loadBull() succeeds synchronously before redisOpts validation throws.
      assert.throws(
        () => client.createPersistenceQueue({}, () => {}),
        /redis connection parameters not present/,
      );
    } else {
      assert.throws(
        () => client.createPersistenceQueue({ redisOpts: { host: '127.0.0.1', port: 6379 } }, () => {}),
        (err) => err && err.code === 'MODULE_NOT_FOUND' && /bull/.test(err.message),
      );
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

  const esmScript = `import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import Analytics, { Analytics as NamedAnalytics } from '@rudderstack/rudder-sdk-node';

assert.strictEqual(typeof Analytics, 'function', 'ESM default import must return Analytics constructor');
assert.strictEqual(NamedAnalytics, Analytics, 'ESM named Analytics export must match default');

// Verify internal deep-import paths are encapsulated in v4
await assert.rejects(
  () => import('@rudderstack/rudder-sdk-node/esm/Logger.js'),
  (err) => err && err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED',
);

const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    const body =
      req.headers['content-encoding'] === 'gzip'
        ? JSON.parse(zlib.gunzipSync(raw).toString('utf8'))
        : JSON.parse(raw.toString('utf8'));
    received.push({ headers: req.headers, body, url: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

try {
  const client = new Analytics('consumer-esm-key', {
    dataPlaneUrl: \`http://127.0.0.1:\${port}\`,
    flushAt: 1,
    gzip: true,
    retryCount: 0,
    logLevel: 'error',
  });

  await new Promise((resolve, reject) => {
    client.track({ userId: 'esm-user', event: 'ESM Consumer Event' }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  await client.flush();

  assert.strictEqual(received.length, 1);
  assert.strictEqual(received[0].url, '/v1/batch');
  assert.strictEqual(received[0].headers['user-agent'], 'analytics-node/${packageManifest.version}');
  assert.strictEqual(received[0].headers['content-encoding'], 'gzip');
  assert.strictEqual(received[0].body.batch[0].event, 'ESM Consumer Event');
  assert.strictEqual(received[0].body.batch[0].context.library.version, '${packageManifest.version}');

  if (${JSON.stringify(expectBullInstalled)}) {
    assert.throws(
      () => client.createPersistenceQueue({}, () => {}),
      /redis connection parameters not present/,
    );
  } else {
    assert.throws(
      () => client.createPersistenceQueue({ redisOpts: { host: '127.0.0.1', port: 6379 } }, () => {}),
      (err) => err && err.code === 'MODULE_NOT_FOUND' && /bull/.test(err.message),
    );
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}
`;

  fs.writeFileSync(path.join(projectDir, 'cjs-consumer.cjs'), cjsScript);
  fs.writeFileSync(path.join(projectDir, 'esm-consumer.mjs'), esmScript);
}

function runTypeScriptMatrix(projectDir, moduleResolution) {
  const tsDir = path.join(projectDir, `ts-${moduleResolution.toLowerCase()}`);
  fs.mkdirSync(tsDir, { recursive: true });

  const esmTs = `import Analytics, {
  Analytics as NamedAnalytics,
  type BeforeEnqueueCallback,
  type BeforeEnqueueEvent,
  type TrackParams,
} from '@rudderstack/rudder-sdk-node';

const hook: BeforeEnqueueCallback = (event: BeforeEnqueueEvent) => event;
const namespacedHook: Analytics.BeforeEnqueueCallback = (event: Analytics.BeforeEnqueueEvent) =>
  event;

const client = new Analytics('ts-esm-key', {
  dataPlaneUrl: 'https://dataplane.test',
  enable: false,
  beforeEnqueue: hook,
  beforeEnqueueOnError: 'drop',
});
const named = new NamedAnalytics('ts-esm-key', {
  dataPlaneUrl: 'https://dataplane.test',
  enable: false,
  beforeEnqueue: namespacedHook,
});

const payload: TrackParams = { userId: 'u1', event: 'TS ESM Check' };
client.track(payload);
named.identify({ userId: 'u1' });
if (client.writeKey !== 'ts-esm-key') {
  throw new Error('Unexpected writeKey');
}
`;

  const cjsInteropTs = `import Analytics from '@rudderstack/rudder-sdk-node';

const hook: Analytics.BeforeEnqueueCallback = (event: Analytics.BeforeEnqueueEvent) => event;
const client = new Analytics('ts-cjs-interop-key', {
  dataPlaneUrl: 'https://dataplane.test',
  enable: false,
  beforeEnqueue: hook,
  beforeEnqueueOnError: 'send',
});
client.track({ userId: 'u1', event: 'TS CJS Interop Check' });
if (client.writeKey !== 'ts-cjs-interop-key') {
  throw new Error('Unexpected writeKey');
}
`;

  const cjsRequireTs = `import Analytics = require('@rudderstack/rudder-sdk-node');

const hook: Analytics.BeforeEnqueueCallback = (event: Analytics.BeforeEnqueueEvent) => event;
const client = new Analytics('ts-cjs-require-key', {
  dataPlaneUrl: 'https://dataplane.test',
  enable: false,
  beforeEnqueue: hook,
});
client.track({ userId: 'u1', event: 'TS CJS Require Check' });
if (client.writeKey !== 'ts-cjs-require-key') {
  throw new Error('Unexpected writeKey');
}
`;

  fs.writeFileSync(path.join(tsDir, 'consumer-esm.mts'), esmTs);
  fs.writeFileSync(path.join(tsDir, 'consumer-cjs-interop.cts'), cjsInteropTs);
  fs.writeFileSync(path.join(tsDir, 'consumer-cjs-require.cts'), cjsRequireTs);

  const tsconfig = {
    compilerOptions: {
      module: moduleResolution,
      moduleResolution,
      target: 'ES2022',
      strict: true,
      skipLibCheck: false,
      outDir: './out',
    },
    files: ['consumer-esm.mts', 'consumer-cjs-interop.cts', 'consumer-cjs-require.cts'],
  };

  fs.writeFileSync(path.join(tsDir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));

  runCommand(tscBin, ['-p', path.join(tsDir, 'tsconfig.json')], projectDir);

  runCommand(process.execPath, [path.join(tsDir, 'out', 'consumer-esm.mjs')], projectDir);
  runCommand(process.execPath, [path.join(tsDir, 'out', 'consumer-cjs-interop.cjs')], projectDir);
  runCommand(process.execPath, [path.join(tsDir, 'out', 'consumer-cjs-require.cjs')], projectDir);
}

function setupConsumerProject(baseDir, name, tarballPath, extraInstallArgs = []) {
  const projectDir = path.join(baseDir, name);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    `${JSON.stringify({ name: `consumer-${name}`, private: true, version: '1.0.0' }, null, 2)}\n`,
  );
  runCommand(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...extraInstallArgs, tarballPath],
    projectDir,
  );
  return projectDir;
}

function main() {
  const { tarballPath: providedTarball, skipTypecheck } = parseArgs(process.argv.slice(2));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rudder-sdk-node-consumers-'));

  try {
    const tarballPath = providedTarball || packDist(tempRoot);
    assert.ok(fs.existsSync(tarballPath), `Tarball not found: ${tarballPath}`);
    console.log(`Testing packed tarball on Node ${process.version}: ${path.basename(tarballPath)}`);

    // 1. Consumer with optional bull installed
    const withBullDir = setupConsumerProject(tempRoot, 'with-bull', tarballPath);
    assert.ok(
      fs.existsSync(path.join(withBullDir, 'node_modules', 'bull')),
      'Expected optional dependency "bull" to be installed in default consumer fixture',
    );
    writeCommonRuntimeFixtures(withBullDir, true);
    runCommand(process.execPath, [path.join(withBullDir, 'cjs-consumer.cjs')], withBullDir);
    runCommand(process.execPath, [path.join(withBullDir, 'esm-consumer.mjs')], withBullDir);

    if (!skipTypecheck) {
      runTypeScriptMatrix(withBullDir, 'Node16');
      runTypeScriptMatrix(withBullDir, 'NodeNext');
    }

    // 2. Consumer without optional bull installed
    const withoutBullDir = setupConsumerProject(tempRoot, 'without-bull', tarballPath, [
      '--omit=optional',
    ]);
    assert.strictEqual(
      fs.existsSync(path.join(withoutBullDir, 'node_modules', 'bull')),
      false,
      'Expected optional dependency "bull" to be omitted in --omit=optional fixture',
    );
    writeCommonRuntimeFixtures(withoutBullDir, false);
    runCommand(process.execPath, [path.join(withoutBullDir, 'cjs-consumer.cjs')], withoutBullDir);
    runCommand(process.execPath, [path.join(withoutBullDir, 'esm-consumer.mjs')], withoutBullDir);

    console.log('All consumer compatibility matrix checks passed.');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main();
