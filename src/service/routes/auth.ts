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

import express, { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { getPassport, authStrategies } from '../passport';
import { getAuthMethods, getLinkedAccounts, getUIHost, getUIPort } from '../../config';

import * as db from '../../db';
import * as passportLocal from '../passport/local';
import * as passportAD from '../passport/activeDirectory';

import { User } from '../../db/types';
import { AuthenticationElement } from '../../config/generated/config';
import { isAdminUser, mustChangePassword, toPublicUser } from './utils';
import { handleErrorAndLog } from '../../utils/errors';
import { getProviderByName, ScmIdentity } from '../../proxy/processors/push-action/tokenIdentity';
import { ScmIdentityConflictError } from '../../errors/DatabaseErrors';
import { normaliseScmIdentities } from '../../db/helper';

const router = express.Router();
const passport = getPassport();

const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_CHANGE_ALLOWED_PATHS = new Set([
  '/',
  '/config',
  '/login',
  '/logout',
  '/profile',
  '/change-password',
  '/openidconnect',
  '/openidconnect/callback',
]);

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!mustChangePassword(req.user)) {
    return next();
  }

  if (PASSWORD_CHANGE_ALLOWED_PATHS.has(req.path)) {
    return next();
  }

  return res.status(428).send({
    message: 'Password change required before accessing this endpoint',
  });
});

router.get('/', (_req: Request, res: Response) => {
  res.status(200).json({
    login: {
      action: 'post',
      uri: '/api/auth/login',
    },
    profile: {
      action: 'get',
      uri: '/api/auth/profile',
    },
    logout: {
      action: 'post',
      uri: '/api/auth/logout',
    },
  });
});

// login strategies that will work with /login e.g. take username and password
const appropriateLoginStrategies = [passportLocal.type, passportAD.type];
// getLoginStrategy fetches the enabled auth methods and identifies if there's an appropriate
// auth method for username and password login. If there isn't it returns null, if there is it
// returns the first.
const getLoginStrategy = () => {
  // returns only enabled auth methods
  // returns at least one enabled auth method
  const enabledAppropriateLoginStrategies = getAuthMethods().filter((am: AuthenticationElement) =>
    appropriateLoginStrategies.includes(am.type.toLowerCase()),
  );
  // for where no login strategies which work for /login are enabled
  // just return null
  if (enabledAppropriateLoginStrategies.length === 0) {
    return null;
  }
  // return the first enabled auth method
  return enabledAppropriateLoginStrategies[0].type.toLowerCase();
};

const loginSuccessHandler = () => async (req: Request, res: Response) => {
  try {
    const currentUser = toPublicUser({ ...req.user } as User);
    console.log(
      `serivce.routes.auth.login: user logged in, username=${
        currentUser.username
      } profile=${JSON.stringify(currentUser)}`,
    );
    res.send({
      message: 'success',
      user: currentUser,
    });
  } catch (error: unknown) {
    const msg = handleErrorAndLog(error, 'Error logging user in');
    res.status(500).send(`Failed to login: ${msg}`).end();
  }
};

router.get('/config', (req, res) => {
  const usernamePasswordMethod = getLoginStrategy();
  res.send({
    // enabled username /password auth method
    usernamePasswordMethod: usernamePasswordMethod,
    // other enabled auth methods
    otherMethods: getAuthMethods()
      .map((am) => am.type.toLowerCase())
      .filter((authType) => authType !== usernamePasswordMethod),
  });
});

// TODO: provide separate auth endpoints for each auth strategy or chain compatibile auth strategies
// TODO: if providing separate auth methods, inform the frontend so it has relevant UI elements and appropriate client-side behavior
router.post(
  '/login',
  (req: Request, res: Response, next: NextFunction) => {
    const authType = getLoginStrategy();
    if (authType === null) {
      res.status(403).send('Username and Password based Login is not enabled at this time').end();
      return;
    }
    console.log('going to auth with', authType);
    return passport.authenticate(authType)(req, res, next);
  },
  loginSuccessHandler(),
);

router.get('/openidconnect', passport.authenticate(authStrategies['openidconnect'].type));

router.get('/openidconnect/callback', (req: Request, res: Response, next: NextFunction) => {
  passport.authenticate(
    authStrategies['openidconnect'].type,
    (err: unknown, user: Partial<db.User>, info: unknown) => {
      if (err) {
        console.error('Authentication error:', err);
        return res.status(500).end();
      }
      if (!user) {
        console.error('No user found:', info);
        return res.status(401).end();
      }
      req.logIn(user, (err) => {
        if (err) {
          console.error('Login error:', err);
          return res.status(500).end();
        }
        console.log('Logged in successfully. User:', user);
        return res.redirect(`${getUIHost()}:${getUIPort()}/dashboard/profile`);
      });
    },
  )(req, res, next);
});

router.post('/logout', (req: Request, res: Response, next: NextFunction) => {
  req.logout((err: unknown) => {
    if (err) return next(err);
  });
  res.clearCookie('connect.sid');
  res.send({ isAuth: req.isAuthenticated(), user: req.user });
});

router.post('/change-password', async (req: Request, res: Response) => {
  if (!req.user) {
    res
      .status(401)
      .send({
        message: 'Not logged in',
      })
      .end();
    return;
  }

  const { currentPassword, newPassword } = req.body ?? {};
  if (
    typeof currentPassword !== 'string' ||
    typeof newPassword !== 'string' ||
    currentPassword.trim().length === 0 ||
    newPassword.trim().length < PASSWORD_MIN_LENGTH
  ) {
    res
      .status(400)
      .send({
        message: `currentPassword and newPassword are required, and newPassword must be at least ${PASSWORD_MIN_LENGTH} characters`,
      })
      .end();
    return;
  }

  if (currentPassword === newPassword) {
    res
      .status(400)
      .send({
        message: 'newPassword must be different from currentPassword',
      })
      .end();
    return;
  }

  try {
    const user = await db.findUser((req.user as User).username);
    if (!user) {
      res.status(404).send({ message: 'User not found' }).end();
      return;
    }

    if (!user.password) {
      res
        .status(400)
        .send({ message: 'Password changes are not supported for this account' })
        .end();
      return;
    }

    const currentPasswordCorrect = await bcrypt.compare(currentPassword, user.password ?? '');
    if (!currentPasswordCorrect) {
      res.status(401).send({ message: 'Current password is incorrect' }).end();
      return;
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await db.updateUser({
      username: user.username,
      password: hashedPassword,
      mustChangePassword: false,
    });

    (req.user as User).mustChangePassword = false;

    res.status(200).send({ message: 'Password updated successfully' }).end();
  } catch (error: unknown) {
    const msg = handleErrorAndLog(error, 'Failed to update password');
    res
      .status(500)
      .send({
        message: msg,
      })
      .end();
  }
});

router.get('/profile', async (req: Request, res: Response) => {
  if (!req.user) {
    res
      .status(401)
      .send({
        message: 'Not logged in',
      })
      .end();
    return;
  }

  const userVal = await db.findUser((req.user as User).username);
  if (!userVal) {
    res.status(404).send({ message: 'User not found' }).end();
    return;
  }

  res.send(toPublicUser(userVal));
});

/** Resolve the user an SCM identity request acts on: the caller, or another user for an admin. */
const resolveTargetUser = async (req: Request, res: Response): Promise<User | null> => {
  const requested: unknown = req.body?.username;
  if (requested !== undefined && requested !== null && typeof requested !== 'string') {
    res.status(400).send({ message: 'username must be a string' }).end();
    return null;
  }
  const username: string = requested || (req.user as User).username;
  const reqUser = await db.findUser((req.user as User).username);
  if (username !== reqUser?.username && !reqUser?.admin) {
    res.status(403).send({ message: 'Must be an admin to update a different account' }).end();
    return null;
  }

  const user = await db.findUser(username);
  if (!user) {
    res.status(404).send({ message: 'User not found' }).end();
    return null;
  }
  return user;
};

const sendScmIdentityError = (res: Response, error: unknown, context: string) => {
  if (error instanceof ScmIdentityConflictError) {
    return res.status(409).send({ message: error.message }).end();
  }
  const msg = handleErrorAndLog(error, context);
  return res.status(500).send({ message: msg }).end();
};

router.post('/scm-identity', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).send({ message: 'Not logged in' }).end();
    return;
  }

  try {
    const { provider, login } = req.body as { provider?: string; login?: string | null };

    if (!provider || typeof provider !== 'string') {
      res.status(400).send({ message: 'Missing provider. SCM identity not updated' }).end();
      return;
    }

    if (!getProviderByName(provider)) {
      res
        .status(400)
        .send({ message: `Unknown SCM provider '${provider}'. SCM identity not updated` })
        .end();
      return;
    }

    if (login !== undefined && login !== null && typeof login !== 'string') {
      res.status(400).send({ message: 'login must be a string or null' }).end();
      return;
    }

    const user = await resolveTargetUser(req, res);
    if (!user) return;

    if (login && login.trim()) {
      await db.addUserScmIdentity(user.username, provider, login);
    } else {
      await db.removeUserScmIdentity(user.username, provider, null);
    }
    return res.status(200).send({ message: 'SCM identity updated successfully' }).end();
  } catch (error: unknown) {
    return sendScmIdentityError(res, error, 'Failed to update SCM identity');
  }
});

router.delete('/scm-identity', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).send({ message: 'Not logged in' }).end();
    return;
  }

  try {
    const { provider, login } = (req.body ?? {}) as { provider?: unknown; login?: unknown };

    // The provider does not have to be configured: links made under a provider
    // that has since been removed from the configuration can still be removed.
    if (!provider || typeof provider !== 'string') {
      res.status(400).send({ message: 'Missing provider. SCM identity not removed' }).end();
      return;
    }

    if (!login || typeof login !== 'string' || !login.trim()) {
      res.status(400).send({ message: 'Missing login. SCM identity not removed' }).end();
      return;
    }

    const user = await resolveTargetUser(req, res);
    if (!user) return;

    if (!(await db.removeUserScmIdentity(user.username, provider, login))) {
      res
        .status(404)
        .send({ message: `${provider} account ${login} is not linked to ${user.username}` })
        .end();
      return;
    }
    return res.status(200).send({ message: 'SCM identity removed successfully' }).end();
  } catch (error: unknown) {
    return sendScmIdentityError(res, error, 'Failed to remove SCM identity');
  }
});

// The providers identify the owner from the token alone (see fetchScmIdentity);
// this only fills the credential's username slot.
const VERIFY_CREDENTIAL_USERNAME = 'git-proxy';

/**
 * Prove ownership of an SCM account: the provider is asked who the submitted
 * token belongs to, and that account is linked to the logged-in user. The
 * token is used for that one request only: it is not stored, cached or logged.
 */
router.post('/scm-identity/verify', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).send({ message: 'Not logged in' }).end();
    return;
  }

  try {
    const { provider, token } = (req.body ?? {}) as { provider?: unknown; token?: unknown };

    // In the sibling routes `username` names the user to change. Here it would
    // be ignored, so refuse it rather than link to the caller by surprise.
    if (req.body?.username !== undefined) {
      res
        .status(400)
        .send({
          message:
            'username is not accepted: verify always links to the logged-in user. Admins link other users with POST /api/auth/scm-identity',
        })
        .end();
      return;
    }

    if (!provider || typeof provider !== 'string') {
      res.status(400).send({ message: 'Missing provider. SCM identity not verified' }).end();
      return;
    }

    if (!token || typeof token !== 'string' || !token.trim()) {
      res.status(400).send({ message: 'Missing token. SCM identity not verified' }).end();
      return;
    }

    // A token is one printable word. Anything else cannot go into a header, and
    // fetch would quote it back in its error.
    if (!/^[\x21-\x7e]+$/.test(token.trim())) {
      res
        .status(400)
        .send({
          message: 'The token contains characters a token cannot have. SCM identity not verified',
        })
        .end();
      return;
    }

    const scmProvider = getProviderByName(provider);
    if (!scmProvider) {
      res
        .status(400)
        .send({ message: `Unknown SCM provider '${provider}'. SCM identity not verified` })
        .end();
      return;
    }

    let identity: ScmIdentity | null = null;
    try {
      identity = await scmProvider.fetchScmIdentity({
        username: VERIFY_CREDENTIAL_USERNAME,
        token: token.trim(),
      });
    } catch {
      // Provider failures are already logged without the credential; an error
      // object could carry request details, so it is neither logged nor returned.
      identity = null;
    }
    if (!identity) {
      res
        .status(422)
        .send({
          message: `${provider} did not accept the token. Check that it is valid and can read the account owner.`,
        })
        .end();
      return;
    }

    const self = (req.user as User).username;
    const login = await db.addUserScmIdentity(self, provider, identity.username);
    console.log(`Linked ${provider} account ${login} to ${self} after verifying a token`);
    return res.status(200).send({ provider, login }).end();
  } catch (error: unknown) {
    return sendScmIdentityError(res, error, 'Failed to verify SCM identity');
  }
});

router.post('/create-user', async (req: Request, res: Response) => {
  if (!isAdminUser(req.user)) {
    res
      .status(403)
      .send({
        message: 'Not authorized to create users',
      })
      .end();
    return;
  }

  try {
    const { username, password, email, scmIdentities = {}, admin: isAdmin = false } = req.body;

    if (!username || !password || !email) {
      res
        .status(400)
        .send({
          message: 'Missing required fields: username, password, and email are required',
        })
        .end();
      return;
    }

    if (
      typeof scmIdentities !== 'object' ||
      scmIdentities === null ||
      Array.isArray(scmIdentities) ||
      Object.entries(scmIdentities).some(
        ([provider, logins]) =>
          !getProviderByName(provider) ||
          !(
            typeof logins === 'string' ||
            (Array.isArray(logins) && logins.every((login) => typeof login === 'string'))
          ),
      )
    ) {
      res
        .status(400)
        .send({
          message:
            'scmIdentities must map configured provider names to an account name or a list of account names',
        })
        .end();
      return;
    }

    const identities = normaliseScmIdentities(scmIdentities);
    if (!getLinkedAccounts().multiplePerProvider) {
      const crowded = Object.keys(identities).find((provider) => identities[provider].length > 1);
      if (crowded) {
        res
          .status(400)
          .send({
            message: `Only one ${crowded} account can be linked per user (linkedAccounts.multiplePerProvider is disabled)`,
          })
          .end();
        return;
      }
    }

    await db.createUser(username, password, email, isAdmin, '', false, identities);
    res
      .status(201)
      .send({
        message: 'User created successfully',
        username,
      })
      .end();
  } catch (error: unknown) {
    sendScmIdentityError(res, error, 'Failed to create user');
  }
});

router.get('/csrf-token', (req: Request, res: Response) => {
  console.log('req.user', req.user);
  res.send({ csrfToken: (req as any).csrfToken() });
});

export default { router, loginSuccessHandler };
