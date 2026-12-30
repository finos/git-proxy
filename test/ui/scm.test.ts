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

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setScmLogins } from '../../src/ui/services/scm';

const { axiosMock } = vi.hoisted(() => {
  const axiosFn = vi.fn() as any;
  axiosFn.post = vi.fn();
  return { axiosMock: axiosFn };
});

vi.mock('axios', () => ({
  default: axiosMock,
}));

vi.mock('../../src/ui/services/apiConfig', () => ({
  getBaseUrl: vi.fn(async () => 'http://localhost:8080'),
}));

vi.mock('../../src/ui/services/auth', () => ({
  getAxiosConfig: vi.fn(() => ({
    withCredentials: true,
    headers: { 'X-CSRF-TOKEN': 'csrf' },
  })),
}));

const axiosConfig = { withCredentials: true, headers: { 'X-CSRF-TOKEN': 'csrf' } };

describe('scm service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the full list of logins for the provider', async () => {
    axiosMock.post.mockResolvedValue({ data: {} });

    await setScmLogins('alice', 'github', ['me', 'me-work']);

    expect(axiosMock.post).toHaveBeenCalledWith(
      'http://localhost:8080/api/auth/scm-identity',
      { username: 'alice', provider: 'github', logins: ['me', 'me-work'] },
      axiosConfig,
    );
  });

  it('rethrows a refused update so the caller can show the message', async () => {
    const refusal = { response: { status: 500, data: { message: 'already linked' } } };
    axiosMock.post.mockRejectedValue(refusal);

    await expect(setScmLogins('alice', 'github', ['bob'])).rejects.toBe(refusal);
  });
});
