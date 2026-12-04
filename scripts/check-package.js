const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const packageRoot = path.resolve(__dirname, '..', 'dist');
const manifestPath = path.join(packageRoot, 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

function assertPackageFile(relativePath, label) {
  assert.strictEqual(typeof relativePath, 'string', `${label} must be a string`);
  assert.ok(!path.isAbsolute(relativePath), `${label} must be relative`);
  assert.ok(
    !relativePath.split(/[\\/]+/).includes('..'),
    `${label} must not escape the package root`,
  );

  const entryPoint = path.resolve(packageRoot, relativePath);
  const relativeEntryPoint = path.relative(packageRoot, entryPoint);
  assert.ok(
    relativeEntryPoint &&
      !relativeEntryPoint.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeEntryPoint),
    `${label} must remain within the package root`,
  );

  const entryPointStats = fs.statSync(entryPoint, { throwIfNoEntry: false });
  assert.ok(entryPointStats?.isFile(), `${label} is not a file: ${relativePath}`);
  return entryPoint;
}

function collectJsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(fullPath);
    }
  }
  return results;
}

async function main() {
  for (const field of ['main', 'module', 'types']) {
    assertPackageFile(manifest[field], `package.json "${field}"`);
  }

  assert.ok(
    manifest.exports && typeof manifest.exports === 'object',
    'package.json missing exports',
  );
  assert.deepStrictEqual(
    Object.keys(manifest.exports).sort(),
    ['.', './package.json'],
    'exports must expose only "." and "./package.json"',
  );

  const rootExport = manifest.exports['.'];
  assert.ok(rootExport && typeof rootExport === 'object', 'exports["."] must be an object');
  assertPackageFile(rootExport.import?.types, 'exports["."].import.types');
  const esmEntry = assertPackageFile(rootExport.import?.default, 'exports["."].import.default');
  assertPackageFile(rootExport.require?.types, 'exports["."].require.types');
  assertPackageFile(rootExport.require?.default, 'exports["."].require.default');
  assertPackageFile(manifest.exports['./package.json'], 'exports["./package.json"]');

  const esmPkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'esm', 'package.json'), 'utf8'));
  const cjsPkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'cjs', 'package.json'), 'utf8'));
  assert.strictEqual(esmPkg.type, 'module', 'dist/esm/package.json must set type: "module"');
  assert.strictEqual(cjsPkg.type, 'commonjs', 'dist/cjs/package.json must set type: "commonjs"');

  const esmJsFiles = collectJsFiles(path.join(packageRoot, 'esm'));
  assert.ok(esmJsFiles.length > 0, 'dist/esm must contain compiled JavaScript files');
  for (const file of esmJsFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(
      !/\bmodule\.exports\b/.test(content),
      `ESM artifact must not use module.exports: ${path.relative(packageRoot, file)}`,
    );
    assert.ok(
      fs.existsSync(`${file}.map`),
      `ESM artifact is missing source map: ${path.relative(packageRoot, file)}.map`,
    );
  }

  const cjsSdk = require(packageRoot);
  assert.strictEqual(
    typeof cjsSdk,
    'function',
    'CommonJS entry point does not export the SDK constructor',
  );
  const cjsClient = new cjsSdk('test-write-key', {
    dataPlaneUrl: 'https://dataplane.test',
    enable: false,
  });
  assert.strictEqual(cjsClient.writeKey, 'test-write-key');

  const esmMod = await import(pathToFileURL(esmEntry).href);
  assert.strictEqual(
    typeof esmMod.default,
    'function',
    'ESM entry point default export is not a constructor',
  );
  assert.strictEqual(
    esmMod.Analytics,
    esmMod.default,
    'ESM named Analytics export must match default export',
  );
  const esmClient = new esmMod.default('test-write-key', {
    dataPlaneUrl: 'https://dataplane.test',
    enable: false,
  });
  assert.strictEqual(esmClient.writeKey, 'test-write-key');

  console.log('Packaged SDK entry points (CJS and ESM) are valid.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
