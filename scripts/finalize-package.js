const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const cjsDir = path.join(distDir, 'cjs');
const esmDir = path.join(distDir, 'esm');

const packageManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const versionSource = fs.readFileSync(path.join(rootDir, 'src', 'version.ts'), 'utf8');
const versionMatch = versionSource.match(/export const SDK_VERSION = '([^']+)';/);

if (!versionMatch || versionMatch[1] !== packageManifest.version) {
  throw new Error(
    `src/version.ts (${versionMatch?.[1] ?? 'missing'}) does not match package.json version (${packageManifest.version}).`,
  );
}

fs.writeFileSync(
  path.join(cjsDir, 'package.json'),
  `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`,
);
fs.writeFileSync(
  path.join(esmDir, 'package.json'),
  `${JSON.stringify({ type: 'module' }, null, 2)}\n`,
);

fs.writeFileSync(
  path.join(cjsDir, 'index.js'),
  "'use strict';\nmodule.exports = require('./index.cjs.js');\n",
);
fs.writeFileSync(
  path.join(cjsDir, 'index.d.ts'),
  "import Analytics = require('./index.cjs.js');\nexport = Analytics;\n",
);
fs.writeFileSync(
  path.join(distDir, 'index.d.ts'),
  "import Analytics = require('./cjs/index.js');\nexport = Analytics;\n",
);

for (const asset of ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE.md']) {
  fs.copyFileSync(path.join(rootDir, asset), path.join(distDir, asset));
}
