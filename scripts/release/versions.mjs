/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Checks that package-lock.json stays aligned with package.json, and
 * picks the npm dist-tag for a release.
 *
 * Usage:
 *   node scripts/release/versions.mjs check [dir]
 *     Fails unless package-lock.json records the same version as package.json.
 *   node scripts/release/versions.mjs dist-tag <version> <current-latest>
 *     Prints the npm dist-tag to publish <version> under.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT_NAME = '@finos/git-proxy';
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;

class ReleaseError extends Error {}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function load(dir) {
  const root = readJson(path.join(dir, 'package.json'));
  const lock = readJson(path.join(dir, 'package-lock.json'));

  if (lock.lockfileVersion !== 3) {
    throw new ReleaseError(`Expected lockfileVersion 3, got ${lock.lockfileVersion}.`);
  }
  const lockRoot = lock.packages?.[''];
  if (!lockRoot) throw new ReleaseError('package-lock.json has no root package entry.');

  return { root, lock, lockRoot };
}

function check(dir) {
  const { root, lock, lockRoot } = load(dir);
  const expected = root.version;
  const problems = [];
  const expect = (label, actual) => {
    if (actual !== expected) problems.push(`${label} is ${actual}, expected ${expected}.`);
  };

  expect('package-lock.json version', lock.version);
  expect('package-lock.json root package version', lockRoot.version);

  return { expected, problems };
}

function parseStable(version, label) {
  const match = STABLE.exec(version ?? '');
  if (!match) throw new ReleaseError(`${label} '${version}' isn't a plain X.Y.Z version.`);
  return match.slice(1).map(Number);
}

function distTag(version, currentLatest) {
  if (!SEMVER.test(version ?? '')) {
    throw new ReleaseError(`'${version}' isn't a semver version.`);
  }
  if (version.includes('-')) return 'rc';

  const next = parseStable(version, 'Version');
  const latest = parseStable(currentLatest, "Current 'latest'");
  const diff = next.map((part, i) => part - latest[i]).find((d) => d !== 0) ?? 0;

  // Equal counts as latest (re-running after root was published)
  if (diff >= 0) return 'latest';

  // Maintenance release on an older line, so it mustn't take over 'latest'
  return `release-${next[0]}.${next[1]}`;
}

const USAGE = `Usage:
  versions.mjs check [dir]
  versions.mjs dist-tag <version> <current-latest>`;

function main([command, ...args]) {
  switch (command) {
    case 'check': {
      const { expected, problems } = check(args[0] ?? '.');
      if (problems.length > 0) {
        for (const problem of problems) console.error(`::error::${problem}`);
        return 1;
      }
      console.log(`${ROOT_NAME} package.json and package-lock.json are both ${expected}.`);
      return 0;
    }
    case 'dist-tag':
      console.log(distTag(args[0], args[1]));
      return 0;
    default:
      console.error(USAGE);
      return 2;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof ReleaseError)) throw err;
  console.error(`::error::${err.message}`);
  process.exitCode = 1;
}
