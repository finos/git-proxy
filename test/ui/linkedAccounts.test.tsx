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

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderAccounts } from '../../src/ui/views/User/Components/LinkedAccounts';
import {
  LinkedAccountsContext,
  LoginLists,
  linkTypedLogin,
  linkWithToken,
  toLoginLists,
  unlinkLogin,
  withLogin,
  withoutLogin,
} from '../../src/ui/views/User/Components/linkedAccountsModel';
import { setScmIdentity, unlinkScmIdentity, verifyScmIdentity } from '../../src/ui/services/scm';

// Primer imports CSS, which the node test runner cannot load; render plain elements instead.
vi.mock('@primer/react', async () => {
  const { createElement, forwardRef } = await import('react');
  type Props = Record<string, unknown> & { children?: React.ReactNode };
  const passThrough =
    (tag: string) =>
    ({ children, ...rest }: Props) => {
      const attrs = Object.fromEntries(
        Object.entries(rest).filter(([k]) => k.startsWith('data-') || k.startsWith('aria-')),
      );
      return createElement(tag, attrs, children);
    };
  const TextInput = forwardRef<HTMLInputElement, Props>(
    ({ placeholder, type, value, autoComplete, ...rest }, ref) =>
      createElement('input', {
        ref,
        placeholder,
        type,
        value,
        autoComplete,
        readOnly: true,
        'aria-label': rest['aria-label'],
      }),
  );
  const IconButton = ({ 'aria-label': label }: Props) =>
    createElement('button', { 'aria-label': label });
  return {
    Button: passThrough('button'),
    IconButton,
    Stack: passThrough('div'),
    Text: passThrough('span'),
    TextInput,
  };
});

vi.mock('../../src/ui/services/scm', () => ({
  getScmProviders: vi.fn(async () => []),
  setScmIdentity: vi.fn(),
  unlinkScmIdentity: vi.fn(),
  verifyScmIdentity: vi.fn(),
}));

vi.mock('../../src/ui/services/config', () => ({
  getLinkedAccountsConfig: vi.fn(async () => ({ multiplePerProvider: false })),
}));

const setMock = setScmIdentity as ReturnType<typeof vi.fn>;
const unlinkMock = unlinkScmIdentity as ReturnType<typeof vi.fn>;
const verifyMock = verifyScmIdentity as ReturnType<typeof vi.fn>;

const TOKEN = 'test-token-value';

const makeCtx = (identities: LoginLists, multiplePerProvider: boolean) => {
  const onChange = vi.fn();
  const setError = vi.fn();
  const ctx: LinkedAccountsContext = {
    username: 'alice',
    identities,
    multiplePerProvider,
    onChange,
    setError,
  };
  return { ctx, onChange, setError };
};

const conflict = () => ({
  response: {
    status: 409,
    data: { message: 'github account bob is already linked to another user' },
  },
});

describe('linked accounts model', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads lists, and a plain string as a one-element list', () => {
    expect(
      toLoginLists({ github: ['me', 'me-work'], gitlab: 'me', forgejo: [], other: null }),
    ).toEqual({ github: ['me', 'me-work'], gitlab: ['me'] });
    expect(toLoginLists(undefined)).toEqual({});
  });

  it('replaces the login when one account per provider is allowed', () => {
    expect(withLogin({ github: ['old'] }, 'github', ' New ', false)).toEqual({ github: ['new'] });
  });

  it('appends the login once when several accounts are allowed', () => {
    const once = withLogin({ github: ['me'] }, 'github', 'Me-Work', true);
    expect(once).toEqual({ github: ['me', 'me-work'] });
    expect(withLogin(once, 'github', 'me-work', true)).toEqual(once);
  });

  it('drops the provider when its last login is removed', () => {
    expect(withoutLogin({ github: ['me', 'work'] }, 'github', 'me')).toEqual({ github: ['work'] });
    expect(withoutLogin({ github: ['me'], gitlab: ['x'] }, 'github', 'me')).toEqual({
      gitlab: ['x'],
    });
  });

  it('typed link replaces when the switch is off', async () => {
    setMock.mockResolvedValue(undefined);
    const { ctx, onChange, setError } = makeCtx({ github: ['me'] }, false);

    await expect(linkTypedLogin(ctx, 'github', 'Work')).resolves.toBe(true);

    expect(setMock).toHaveBeenCalledWith('alice', 'github', 'work');
    expect(onChange).toHaveBeenCalledWith({ github: ['work'] });
    expect(setError).toHaveBeenCalledWith('');
  });

  it('typed link appends when the switch is on', async () => {
    setMock.mockResolvedValue(undefined);
    const { ctx, onChange } = makeCtx({ github: ['me'] }, true);

    await linkTypedLogin(ctx, 'github', 'work');

    expect(onChange).toHaveBeenCalledWith({ github: ['me', 'work'] });
  });

  it('shows the server message when a typed link is refused', async () => {
    setMock.mockRejectedValue(conflict());
    const { ctx, onChange, setError } = makeCtx({}, true);

    await expect(linkTypedLogin(ctx, 'github', 'bob')).resolves.toBe(false);

    expect(onChange).not.toHaveBeenCalled();
    expect(setError).toHaveBeenLastCalledWith(
      'github account bob is already linked to another user',
    );
  });

  it('removes one login', async () => {
    unlinkMock.mockResolvedValue(undefined);
    const { ctx, onChange } = makeCtx({ github: ['me', 'work'] }, true);

    await expect(unlinkLogin(ctx, 'github', 'me')).resolves.toBe(true);

    expect(unlinkMock).toHaveBeenCalledWith('alice', 'github', 'me');
    expect(onChange).toHaveBeenCalledWith({ github: ['work'] });
  });

  it('falls back to a generic message when a remove fails without one', async () => {
    unlinkMock.mockRejectedValue(new Error('network'));
    const { ctx, onChange, setError } = makeCtx({ github: ['me'] }, false);

    await expect(unlinkLogin(ctx, 'github', 'me')).resolves.toBe(false);

    expect(onChange).not.toHaveBeenCalled();
    expect(setError).toHaveBeenLastCalledWith('Failed to unlink the account.');
  });

  it('links the verified login and clears the token on success', async () => {
    verifyMock.mockResolvedValue({ provider: 'github', login: 'me-work' });
    const clearToken = vi.fn();
    const { ctx, onChange } = makeCtx({ github: ['me'] }, true);

    await expect(linkWithToken(ctx, 'github', TOKEN, clearToken)).resolves.toBe(true);

    expect(verifyMock).toHaveBeenCalledWith('github', TOKEN);
    expect(onChange).toHaveBeenCalledWith({ github: ['me', 'me-work'] });
    expect(clearToken).toHaveBeenCalledOnce();
  });

  it('shows the server message and clears the token when verify fails', async () => {
    verifyMock.mockRejectedValue({
      response: { status: 422, data: { message: 'github did not accept the token' } },
    });
    const clearToken = vi.fn();
    const { ctx, onChange, setError } = makeCtx({}, false);

    await expect(linkWithToken(ctx, 'github', TOKEN, clearToken)).resolves.toBe(false);

    expect(onChange).not.toHaveBeenCalled();
    expect(setError).toHaveBeenLastCalledWith('github did not accept the token');
    expect(clearToken).toHaveBeenCalledOnce();
  });
});

describe('ProviderAccounts', () => {
  const provider = { name: 'github', type: 'github' as const, host: 'github.com' };
  const render = (props: Partial<React.ComponentProps<typeof ProviderAccounts>> = {}) =>
    renderToStaticMarkup(
      <ProviderAccounts
        provider={provider}
        logins={[]}
        multiplePerProvider={false}
        isOwnProfile
        busy={false}
        onLink={vi.fn()}
        onUnlink={vi.fn()}
        onLinkWithToken={vi.fn()}
        {...props}
      />,
    );

  it('lists every linked login with a Remove action', () => {
    const html = render({ logins: ['me', 'me-work'], multiplePerProvider: true });

    expect(html.match(/data-testid="linked-login"/g)).toHaveLength(2);
    expect(html).toContain('>me<');
    expect(html).toContain('>me-work<');
    expect(html).toContain('aria-label="Remove me"');
    expect(html).toContain('aria-label="Remove me-work"');
    expect(html).toContain('>Link<');
  });

  it('offers to replace the login when one account per provider is allowed', () => {
    const html = render({ logins: ['me'] });

    expect(html).toContain('>Replace<');
    expect(html).toContain('>Replace with token<');
  });

  it('offers to link with a token when several accounts per provider are allowed', () => {
    const html = render({ logins: ['me'], multiplePerProvider: true });

    expect(html).toContain('>Link with token<');
    expect(html).not.toContain('Replace');
  });

  it('shows Not linked when the provider has no login', () => {
    expect(render()).toContain('Not linked');
  });

  it('shows a password field for the token on your own profile, without a value', () => {
    const html = render();
    const tokenInput = html.match(/<input[^>]*Personal access token for github\.com[^>]*>/)?.[0];

    expect(tokenInput).toBeDefined();
    expect(tokenInput).toContain('type="password"');
    expect(tokenInput).not.toContain('value=');
    expect(html).toContain('It is not stored.');
  });

  it("hides token linking on someone else's profile", () => {
    const html = render({ isOwnProfile: false });

    expect(html).not.toContain('Personal access token');
    expect(html).toContain('Account on github.com');
  });
});
