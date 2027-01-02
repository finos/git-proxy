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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getErrorMessage, handleErrorAndLog } from '../../src/utils/errors';

describe('handleErrorAndLog', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const withCode = (message: string, code: string) => Object.assign(new Error(message), { code });

  it.each([
    ['an error without a cause', new Error('boom'), 'boom'],
    ['a value that is not an error', 'boom', 'boom'],
    [
      'the whole cause chain',
      new Error('a', { cause: new Error('b', { cause: new Error('c') }) }),
      'a <- b <- c',
    ],
    [
      'the code of a cause, unless its message has it',
      new Error('fetch failed', {
        cause: new Error('connect ECONNREFUSED', {
          cause: withCode('self-signed certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT'),
        }),
      }),
      'fetch failed <- connect ECONNREFUSED <- self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT)',
    ],
    [
      'the code of a cause with an empty message',
      new Error('fetch failed', {
        cause: Object.assign(new AggregateError([]), { code: 'ETIMEDOUT' }),
      }),
      'fetch failed <- (ETIMEDOUT)',
    ],
    [
      'a wrapped message only once',
      new Error('Setup error: fetch failed', {
        cause: new Error('fetch failed', { cause: new Error('bad port') }),
      }),
      'Setup error: fetch failed <- bad port',
    ],
  ])('should log %s', (_description, error, expected) => {
    handleErrorAndLog(error, 'Prefix');
    expect(console.error).toHaveBeenCalledExactlyOnceWith(`Prefix: ${expected}`);
  });

  it('should not loop on a circular cause', () => {
    const error = new Error('a');
    error.cause = new Error('b', { cause: error });
    handleErrorAndLog(error);
    expect(console.error).toHaveBeenCalledExactlyOnceWith('a <- b');
  });

  it('should leave the causes out of messages that can reach clients', () => {
    const error = new Error('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.5') });
    expect(handleErrorAndLog(error, 'Prefix')).toBe('Prefix: fetch failed');
    expect(getErrorMessage(error)).toBe('fetch failed');
  });
});
