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

import { setScmIdentity, unlinkScmIdentity, verifyScmIdentity } from '../../../services/scm';

/** Provider name to the logins linked on it, in link order. */
export type LoginLists = Record<string, string[]>;

/**
 * Identities as received. The server always sends lists (toPublicUser
 * normalises them); a plain string is accepted only as a defence.
 */
export type RawIdentities = Record<string, string[] | string | null | undefined>;

const normalizeLogin = (login: string): string => login.trim().toLowerCase();

/**
 * Turn the identities on a user record into lists per provider. A plain string
 * is read as a one-element list; empty values are dropped.
 */
export const toLoginLists = (raw: RawIdentities | null | undefined): LoginLists => {
  const lists: LoginLists = {};
  for (const [provider, value] of Object.entries(raw ?? {})) {
    const logins = (Array.isArray(value) ? value : [value]).filter(
      (login): login is string => typeof login === 'string' && login.trim() !== '',
    );
    if (logins.length > 0) lists[provider] = logins;
  }
  return lists;
};

/**
 * The identities after linking a login. With several accounts allowed the
 * login is added to the end (once); otherwise it replaces the provider's list.
 */
export const withLogin = (
  identities: LoginLists,
  provider: string,
  login: string,
  multiplePerProvider: boolean,
): LoginLists => {
  const normalized = normalizeLogin(login);
  const current = identities[provider] ?? [];
  const next = multiplePerProvider
    ? current.includes(normalized)
      ? current
      : [...current, normalized]
    : [normalized];
  return { ...identities, [provider]: next };
};

/** The identities after unlinking one login. */
export const withoutLogin = (
  identities: LoginLists,
  provider: string,
  login: string,
): LoginLists => {
  const remaining = (identities[provider] ?? []).filter((l) => l !== login);
  const next = { ...identities };
  if (remaining.length > 0) next[provider] = remaining;
  else delete next[provider];
  return next;
};

const serverMessage = (err: unknown, fallback: string): string => {
  const message = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof message === 'string' && message.trim() !== '' ? message : fallback;
};

/** The state a linked-accounts action reads and the callbacks it reports to. */
export interface LinkedAccountsContext {
  username: string;
  identities: LoginLists;
  multiplePerProvider: boolean;
  onChange: (identities: LoginLists) => void;
  setError: (message: string) => void;
}

/** Link a typed login (self, or an admin for another user). */
export const linkTypedLogin = async (
  ctx: LinkedAccountsContext,
  provider: string,
  login: string,
): Promise<boolean> => {
  ctx.setError('');
  try {
    await setScmIdentity(ctx.username, provider, normalizeLogin(login));
    ctx.onChange(withLogin(ctx.identities, provider, login, ctx.multiplePerProvider));
    return true;
  } catch (err) {
    ctx.setError(serverMessage(err, 'Failed to link the account.'));
    return false;
  }
};

/** Unlink one login. */
export const unlinkLogin = async (
  ctx: LinkedAccountsContext,
  provider: string,
  login: string,
): Promise<boolean> => {
  ctx.setError('');
  try {
    await unlinkScmIdentity(ctx.username, provider, login);
    ctx.onChange(withoutLogin(ctx.identities, provider, login));
    return true;
  } catch (err) {
    ctx.setError(serverMessage(err, 'Failed to unlink the account.'));
    return false;
  }
};

/**
 * Link the account a token belongs to, for the logged-in user. `clearToken`
 * runs once the request is done, whether it worked or not, so the token does
 * not stay in the form.
 */
export const linkWithToken = async (
  ctx: LinkedAccountsContext,
  provider: string,
  token: string,
  clearToken: () => void,
): Promise<boolean> => {
  ctx.setError('');
  try {
    const verified = await verifyScmIdentity(provider, token);
    ctx.onChange(withLogin(ctx.identities, provider, verified.login, ctx.multiplePerProvider));
    return true;
  } catch (err) {
    ctx.setError(serverMessage(err, 'Failed to link the account with this token.'));
    return false;
  } finally {
    clearToken();
  }
};
