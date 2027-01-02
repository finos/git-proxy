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

import * as db from '../../db';
import { PassportStatic } from 'passport';
import { getAuthMethods, getOIDCClientSecret } from '../../config';
import type { UserInfoResponse } from 'openid-client';
import type { Request } from 'express';
import { handleErrorAndLog } from '../../utils/errors';

export const type = 'openidconnect';

const SETUP_RETRY_MS = 60 * 1000;

let ready = false;

/**
 * Whether OIDC discovery has succeeded (strategy can immediately serve a login request)
 */
export const isReady = (): boolean => ready;

/**
 * Configures OIDC login. A missing issuer or malformed URL throws, but an unreachable identity
 * provider does not: GitProxy starts without OIDC login, and setup is retried until it succeeds.
 */
export const configure = async (passport: PassportStatic): Promise<PassportStatic> => {
  // Use dynamic imports to avoid ESM/CommonJS issues
  const { discovery, fetchUserInfo } = await import('openid-client');
  const { Strategy } = await import('openid-client/passport');

  const authMethods = getAuthMethods();
  const oidcConfig = authMethods.find((method) => method.type.toLowerCase() === type)?.oidcConfig;

  if (!oidcConfig || !oidcConfig.issuer) {
    throw new Error('Missing OIDC issuer in configuration');
  }

  const { issuer, clientID, callbackURL, scope } = oidcConfig;
  // The OIDC client secret is resolved from the GIT_PROXY_OIDC_CLIENT_SECRET
  // environment variable (which takes precedence) or the config file.
  const clientSecret = getOIDCClientSecret(oidcConfig);

  const server = new URL(issuer);
  const callback = new URL(callbackURL);

  // Registered before discovery so that existing sessions stay valid while the provider is down,
  // and only once, as passport keeps every (de)serializer it is given.
  passport.serializeUser((user: Partial<db.User>, done) => {
    done(null, user.oidcId || user.username);
  });

  passport.deserializeUser(async (id: string, done) => {
    try {
      const user = await db.findUserByOIDC(id);
      done(null, user);
    } catch (error: unknown) {
      done(error);
    }
  });

  const setupStrategy = async (): Promise<void> => {
    try {
      const config = await discovery(server, clientID, clientSecret);

      const strategy = new Strategy(
        { callbackURL, config, scope },
        async (tokenSet: any, done: (err: unknown, user?: Partial<db.User>) => void) => {
          const idTokenClaims = tokenSet.claims();
          const expectedSub = idTokenClaims.sub;
          const userInfo = await fetchUserInfo(config, tokenSet.access_token, expectedSub);
          handleUserAuthentication(userInfo, done);
        },
      );

      strategy.currentUrl = function (request: Request) {
        const currentUrl = Strategy.prototype.currentUrl.call(this, request);
        currentUrl.host = callback.host;
        currentUrl.protocol = callback.protocol;
        return currentUrl;
      };

      passport.use(type, strategy);
      ready = true;
      console.log('OIDC login is available');
    } catch (error: unknown) {
      handleErrorAndLog(
        error,
        `OIDC login is unavailable, retrying in ${SETUP_RETRY_MS / 1000}s. Error during OIDC setup`,
      );
      setTimeout(() => void setupStrategy(), SETUP_RETRY_MS).unref();
    }
  };

  await setupStrategy();

  return passport;
};

/**
 * Handles user authentication with OIDC.
 * @param {UserInfoResponse} userInfo - The user info response from the OIDC provider
 * @param {Function} done - The callback function to handle the user authentication
 * @return {Promise<void>} - A promise that resolves when the user authentication is complete
 */
export const handleUserAuthentication = async (
  userInfo: UserInfoResponse,
  done: (err: unknown, user?: Partial<db.User>) => void,
): Promise<void> => {
  try {
    const user = await db.findUserByOIDC(userInfo.sub);

    if (!user) {
      const email = safelyExtractEmail(userInfo);
      if (!email) return done(new Error('No email found in OIDC profile'));

      if (userInfo.email_verified !== true) {
        return done(new Error(`Email ${email} is not verified by the OIDC provider`));
      }

      const newUser = {
        username: getUsername(email),
        email,
        oidcId: userInfo.sub,
      };

      const existingUser = await db.findUserByEmail(email);
      if (existingUser) {
        if (existingUser.oidcId && existingUser.oidcId !== userInfo.sub) {
          return done(
            new Error(`User ${existingUser.username} is already linked to another OIDC identity`),
          );
        }
        console.log(`Linking OIDC ID ${userInfo.sub} to existing user ${existingUser.username}`);
        existingUser.oidcId = userInfo.sub;
        await db.updateUser(existingUser);
        return done(null, existingUser);
      }

      if (await db.findUser(newUser.username)) {
        return done(
          new Error(
            `Username ${newUser.username} is already taken by another account; ask an admin to link your identity`,
          ),
        );
      }

      await db.createUser(newUser.username, '', newUser.email, false, newUser.oidcId);
      return done(null, newUser);
    }

    return done(null, user);
  } catch (error: unknown) {
    const msg = handleErrorAndLog(error, 'Error during OIDC user authentication');
    return done(msg);
  }
};

/**
 * Extracts email from OIDC profile.
 * Different providers use different fields to store the email.
 * @param {UserInfoResponse} profile - The user profile from the OIDC provider
 * @return {string | null} - The email address from the profile
 */
export const safelyExtractEmail = (profile: UserInfoResponse): string | null => {
  if (profile.email) {
    return profile.email;
  }
  if (profile.emails && Array.isArray(profile.emails) && profile.emails.length > 0) {
    return (profile.emails[0] as { value: string }).value;
  }
  return null;
};

/**
 * Generates a username from an email address.
 * This helps differentiate users within the specific OIDC provider.
 * Note: This is incompatible with multiple providers. Ideally, users are identified by
 * OIDC ID (requires refactoring the database).
 * @param {string} email - The email address to generate a username from
 * @return {string} - The username generated from the email address
 */
export const getUsername = (email: string): string => {
  return email ? email.split('@')[0] : '';
};
