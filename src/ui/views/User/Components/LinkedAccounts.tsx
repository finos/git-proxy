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

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { TrashIcon } from '@primer/octicons-react';
import { Button, IconButton, Stack, Text, TextInput } from '@primer/react';

import Danger from '../../../components/Typography/Danger';
import { getScmProviders, ScmProviderSummary } from '../../../services/scm';
import { getLinkedAccountsConfig } from '../../../services/config';
import {
  LinkedAccountsContext,
  LoginLists,
  RawIdentities,
  linkTypedLogin,
  linkWithToken,
  toLoginLists,
  unlinkLogin,
} from './linkedAccountsModel';

interface LinkedAccountsProps {
  username: string;
  identities: RawIdentities | null | undefined;
  isOwnProfile: boolean;
  onChange: (identities: LoginLists) => void;
}

export interface ProviderAccountsProps {
  provider: ScmProviderSummary;
  logins: string[];
  multiplePerProvider: boolean;
  isOwnProfile: boolean;
  busy: boolean;
  onLink: (login: string) => Promise<boolean>;
  onUnlink: (login: string) => void;
  onLinkWithToken: (token: string, clearToken: () => void) => void;
}

/**
 * The accounts linked on one provider, with a Remove action each, a field to
 * type a login, and (on your own profile) a field to link with a token.
 */
export function ProviderAccounts({
  provider,
  logins,
  multiplePerProvider,
  isOwnProfile,
  busy,
  onLink,
  onUnlink,
  onLinkWithToken,
}: ProviderAccountsProps): React.ReactElement {
  const [draft, setDraft] = useState('');
  // The token stays in the input element only, never in React state, so it is
  // not kept after the request and never rendered back into the page.
  const tokenRef = useRef<HTMLInputElement>(null);
  const [hasToken, setHasToken] = useState(false);

  const clearToken = () => {
    if (tokenRef.current) tokenRef.current.value = '';
    setHasToken(false);
  };

  const typed = draft.trim().toLowerCase();
  const canLink = typed !== '' && !logins.includes(typed);
  const replaces = !multiplePerProvider && logins.length > 0;
  const linkLabel = replaces ? 'Replace' : 'Link';
  const tokenLabel = replaces ? 'Replace with token' : 'Link with token';
  const submitTyped = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !canLink) return;
    if (await onLink(draft)) setDraft('');
  };
  const submitToken = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !hasToken) return;
    onLinkWithToken(tokenRef.current?.value.trim() ?? '', clearToken);
  };

  return (
    <Stack
      direction='vertical'
      gap='condensed'
      padding='none'
      className='min-w-0'
      data-testid={`linked-accounts-${provider.name}`}
    >
      <Stack direction='vertical' gap='none' padding='none'>
        <Text className='text-sm font-semibold text-(--fgColor-default)'>{provider.name}</Text>
        <Text className='text-xs text-(--fgColor-muted)'>{provider.host}</Text>
      </Stack>
      {logins.length === 0 ? (
        <Text className='text-sm text-(--fgColor-muted)'>Not linked</Text>
      ) : (
        <Stack direction='vertical' gap='condensed' padding='none' className='w-full'>
          {logins.map((login) => (
            <div
              key={login}
              className='flex items-center justify-between rounded-md border border-[var(--borderColor-default)] px-3 py-2'
              data-testid='linked-login'
            >
              <Text className='text-sm text-(--fgColor-default)'>{login}</Text>
              <IconButton
                icon={TrashIcon}
                aria-label={`Remove ${login}`}
                variant='invisible'
                size='small'
                className='!text-[var(--fgColor-danger)] shrink-0'
                onClick={() => onUnlink(login)}
                disabled={busy}
                unsafeDisableTooltip
              />
            </div>
          ))}
        </Stack>
      )}
      <form onSubmit={submitTyped}>
        <Stack direction='horizontal' gap='condensed' padding='none' align='center'>
          <TextInput
            aria-label={`Account on ${provider.host}`}
            placeholder={`Account on ${provider.host}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={busy}
            block
          />
          <Button type='submit' disabled={busy || !canLink}>
            {linkLabel}
          </Button>
        </Stack>
      </form>
      {isOwnProfile ? (
        <Stack direction='vertical' gap='condensed' padding='none'>
          <form onSubmit={submitToken}>
            <Stack direction='horizontal' gap='condensed' padding='none' align='center'>
              <TextInput
                ref={tokenRef}
                type='password'
                autoComplete='off'
                aria-label={`Personal access token for ${provider.host}`}
                placeholder={`Personal access token for ${provider.host}`}
                onChange={(e) => setHasToken(e.target.value.trim() !== '')}
                disabled={busy}
                block
              />
              <Button type='submit' disabled={busy || !hasToken}>
                {tokenLabel}
              </Button>
            </Stack>
          </form>
          <Text className='text-xs text-(--fgColor-muted)'>
            The token is used once to look up your account. It is not stored.
          </Text>
        </Stack>
      ) : null}
    </Stack>
  );
}

/**
 * One section per configured SCM provider: the accounts the user holds there.
 * A push is attributed to this user when the token it carries resolves,
 * through the provider's API, to one of these accounts.
 */
export default function LinkedAccounts({
  username,
  identities: rawIdentities,
  isOwnProfile,
  onChange,
}: LinkedAccountsProps): React.ReactElement {
  const [providers, setProviders] = useState<ScmProviderSummary[]>([]);
  const [multiplePerProvider, setMultiplePerProvider] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const identities = useMemo(() => toLoginLists(rawIdentities), [rawIdentities]);

  useEffect(() => {
    getScmProviders()
      .then(setProviders)
      .catch(() => setError('Failed to load SCM providers.'));
    getLinkedAccountsConfig().then((config) => setMultiplePerProvider(config.multiplePerProvider));
  }, []);

  const ctx: LinkedAccountsContext = {
    username,
    identities,
    multiplePerProvider,
    onChange,
    setError,
  };

  const run = async (action: () => Promise<boolean>): Promise<boolean> => {
    setBusy(true);
    try {
      return await action();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack
      direction='vertical'
      gap='normal'
      padding='none'
      className='min-w-0'
      data-testid='linked-accounts'
    >
      <Stack direction='vertical' gap='condensed' padding='none'>
        <Text className='text-sm font-semibold'>Linked accounts</Text>
        <Text className='text-sm text-(--fgColor-muted)'>
          {isOwnProfile
            ? 'Pushes are attributed to you when the token you push with belongs to one of these accounts.'
            : 'Pushes are attributed to this user when the token they push with belongs to one of these accounts.'}
        </Text>
      </Stack>
      {error ? <Danger>{error}</Danger> : null}
      {providers.length === 0 && !error ? (
        <Text className='text-sm text-(--fgColor-muted)'>No SCM providers are configured.</Text>
      ) : null}
      {providers.map((provider) => (
        <ProviderAccounts
          key={provider.name}
          provider={provider}
          logins={identities[provider.name] ?? []}
          multiplePerProvider={multiplePerProvider}
          isOwnProfile={isOwnProfile}
          busy={busy}
          onLink={(login) => run(() => linkTypedLogin(ctx, provider.name, login))}
          onUnlink={(login) => void run(() => unlinkLogin(ctx, provider.name, login))}
          onLinkWithToken={(token, clearToken) =>
            void run(() => linkWithToken(ctx, provider.name, token, clearToken))
          }
        />
      ))}
    </Stack>
  );
}
