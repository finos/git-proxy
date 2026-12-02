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
import { setScmIdentity, unlinkScmIdentity, verifyScmIdentity } from '../../src/ui/services/scm';
import { getLinkedAccountsConfig } from '../../src/ui/services/config';

const { axiosMock } = vi.hoisted(() => {
  const axiosFn = vi.fn() as any;
  axiosFn.post = vi.fn();
  axiosFn.delete = vi.fn();
  return { axiosMock: axiosFn };
});

vi.mock('axios', () => ({
  default: axiosMock,
}));

vi.mock('../../src/ui/services/apiConfig', () => ({
  getBaseUrl: vi.fn(async () => 'http://localhost:8080'),
  getApiV1BaseUrl: vi.fn(async () => 'http://localhost:8080/api/v1'),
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

  it('links a typed login', async () => {
    axiosMock.post.mockResolvedValue({ data: {} });

    await setScmIdentity('alice', 'github', 'me-work');

    expect(axiosMock.post).toHaveBeenCalledWith(
      'http://localhost:8080/api/auth/scm-identity',
      { username: 'alice', provider: 'github', login: 'me-work' },
      axiosConfig,
    );
  });

  it('unlinks one login with a DELETE body', async () => {
    axiosMock.delete.mockResolvedValue({ data: {} });

    await unlinkScmIdentity('alice', 'github', 'me-work');

    expect(axiosMock.delete).toHaveBeenCalledWith('http://localhost:8080/api/auth/scm-identity', {
      ...axiosConfig,
      data: { username: 'alice', provider: 'github', login: 'me-work' },
    });
  });

  it('verifies a token and returns the linked login', async () => {
    axiosMock.post.mockResolvedValue({ data: { provider: 'github', login: 'me-work' } });

    await expect(verifyScmIdentity('github', 'test-token-value')).resolves.toEqual({
      provider: 'github',
      login: 'me-work',
    });
    expect(axiosMock.post).toHaveBeenCalledWith(
      'http://localhost:8080/api/auth/scm-identity/verify',
      { provider: 'github', token: 'test-token-value' },
      axiosConfig,
    );
  });

  it('rethrows a refused verify so the caller can show the message', async () => {
    const error = { response: { status: 409, data: { message: 'linked to another user' } } };
    axiosMock.post.mockRejectedValue(error);

    await expect(verifyScmIdentity('github', 'test-token-value')).rejects.toBe(error);
  });
});

describe('getLinkedAccountsConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads the switch', async () => {
    axiosMock.mockResolvedValue({ data: { multiplePerProvider: true } });

    await expect(getLinkedAccountsConfig()).resolves.toEqual({ multiplePerProvider: true });
    expect(axiosMock).toHaveBeenCalledWith('http://localhost:8080/api/v1/config/linkedAccounts');
  });

  it('treats a failed request as off', async () => {
    axiosMock.mockRejectedValue(new Error('404'));

    await expect(getLinkedAccountsConfig()).resolves.toEqual({ multiplePerProvider: false });
  });

  it('treats a missing or non-boolean value as off', async () => {
    axiosMock.mockResolvedValue({ data: { multiplePerProvider: 'yes' } });

    await expect(getLinkedAccountsConfig()).resolves.toEqual({ multiplePerProvider: false });
  });
});
