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
  const authMethod = authMethods.find((method) => method.type.toLowerCase() === type);
  const adminGroup = authMethod?.adminGroup || '';

  const server = new URL(issuer);
  let config;

  try {
    config = await discovery(server, clientID, clientSecret);
  } catch (error: unknown) {
    const msg = handleErrorAndLog(error, 'Error during OIDC discovery');
    throw new Error(`OIDC setup error (discovery): ${msg}`, { cause: error });
  }

  try {
    const strategy = new Strategy(
      { callbackURL, config, scope },
      async (tokenSet: any, done: (err: unknown, user?: Partial<db.User>) => void) => {
        const idTokenClaims = tokenSet.claims();
        const accessTokenClaims = decodeAccessToken(tokenSet.access_token);
        const expectedSub = idTokenClaims.sub;
        const userInfo = await fetchUserInfo(config, tokenSet.access_token, expectedSub);
        // The ID token is validated; the access token is only decoded. Its claims count only
        // where the ID token carries none, so they can never override a validated claim.
        // Userinfo is last, for providers that put groups only there.
        const allClaims = { ...accessTokenClaims, ...idTokenClaims };
        if (allClaims.groups === undefined && userInfo && 'groups' in userInfo) {
          allClaims.groups = (userInfo as { groups?: unknown }).groups;
        }
        // Without adminGroup, OIDC does not grant or revoke admin; existing flags stay put.
        const isAdmin = adminGroup ? checkAdminStatus(allClaims, adminGroup) : undefined;
        handleUserAuthentication(userInfo, done, isAdmin);
      },
    );

    strategy.currentUrl = function (request: Request) {
      const callbackUrl = new URL(callbackURL);
      const currentUrl = Strategy.prototype.currentUrl.call(this, request);
      currentUrl.host = callbackUrl.host;
      currentUrl.protocol = callbackUrl.protocol;
      return currentUrl;
    };

    passport.use(type, strategy);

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

    return passport;
  } catch (error: unknown) {
    const msg = handleErrorAndLog(error, 'Error during OIDC passport setup');
    throw new Error(`OIDC setup error (strategy): ${msg}`, { cause: error });
  }
};

/**
 * Handles user authentication with OIDC.
 * @param {UserInfoResponse} userInfo - The user info response from the OIDC provider
 * @param {Function} done - The callback function to handle the user authentication
 * @param {boolean} [isAdmin] - Whether the user should be granted admin. When omitted, stored
 * admin flags are left unchanged and new accounts are created as non-admin.
 * @return {Promise<void>} - A promise that resolves when the user authentication is complete
 */
export const handleUserAuthentication = async (
  userInfo: UserInfoResponse,
  done: (err: unknown, user?: Partial<db.User>) => void,
  isAdmin?: boolean,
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
        if (isAdmin !== undefined && Boolean(existingUser.admin) !== isAdmin) {
          existingUser.admin = isAdmin;
        }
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

      const createdAsAdmin = isAdmin === true;
      await db.createUser(newUser.username, '', newUser.email, createdAsAdmin, newUser.oidcId);
      return done(null, { ...newUser, admin: createdAsAdmin });
    } else if (isAdmin !== undefined && Boolean(user.admin) !== isAdmin) {
      user.admin = isAdmin;
      await db.updateUser(user);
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

/**
 * Decodes a JWT access token to extract its payload claims.
 * Returns an empty object if decoding fails.
 */
export const decodeAccessToken = (accessToken?: string): Record<string, any> => {
  try {
    if (!accessToken) return {};
    const parts = accessToken.split('.');
    if (parts.length !== 3) return {};
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch {
    return {};
  }
};

/**
 * Checks admin status: the "groups" claim (a string or a list) must name adminGroup. With no
 * adminGroup configured nobody is an admin through OIDC.
 */
export const checkAdminStatus = (claims: Record<string, any>, adminGroup: string): boolean => {
  if (!adminGroup) return false;
  const groups = claims.groups;
  if (Array.isArray(groups)) return groups.includes(adminGroup);
  return typeof groups === 'string' && groups === adminGroup;
};
