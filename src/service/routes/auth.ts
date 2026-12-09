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
import { getAuthMethods, getUIHost, getUIPort } from '../../config';

import * as db from '../../db';
import * as passportLocal from '../passport/local';
import * as passportAD from '../passport/activeDirectory';

import { User } from '../../db/types';
import { AuthenticationElement } from '../../config/generated/config';
import { isAdminUser, mustChangePassword, toPublicUser } from './utils';
import { handleErrorAndLog } from '../../utils/errors';
import { getProviderByName } from '../../proxy/processors/push-action/tokenIdentity';

const router = express.Router();
const passport = getPassport();

const PASSWORD_MIN_LENGTH = 8;
const isScmIdentityConflict = (error: unknown): error is Error =>
  error instanceof Error && error.name === 'ScmIdentityConflictError';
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

router.post('/scm-identity', async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).send({ message: 'Not logged in' }).end();
    return;
  }

  try {
    const { provider, login } = req.body as { provider?: string; login?: string | null };
    const username: string = req.body.username || (req.user as User).username;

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

    const reqUser = await db.findUser((req.user as User).username);
    if (username !== reqUser?.username && !reqUser?.admin) {
      res.status(403).send({ message: 'Must be an admin to update a different account' }).end();
      return;
    }

    const user = await db.findUser(username);
    if (!user) {
      res.status(404).send({ message: 'User not found' }).end();
      return;
    }

    await db.setUserScmIdentity(user.username, provider, login ?? null);
    return res.status(200).send({ message: 'SCM identity updated successfully' }).end();
  } catch (error: unknown) {
    if (isScmIdentityConflict(error)) {
      return res.status(409).send({ message: error.message }).end();
    }
    const msg = handleErrorAndLog(error, 'Failed to update SCM identity');
    return res.status(500).send({ message: msg }).end();
  }
});

router.post('/scm-identity/verify', async (req: Request, res: Response) => {
  if (!req.user) {
    return res.status(401).send({ message: 'Not logged in' }).end();
  }

  const { provider: providerName, token } = req.body as { provider?: unknown; token?: unknown };
  if (typeof providerName !== 'string' || !providerName) {
    return res.status(400).send({ message: 'Missing provider' }).end();
  }
  if (typeof token !== 'string' || !token.trim()) {
    return res.status(400).send({ message: 'Missing token' }).end();
  }

  const provider = getProviderByName(providerName);
  if (!provider) {
    return res
      .status(400)
      .send({ message: `Unknown SCM provider '${providerName}'` })
      .end();
  }

  try {
    const identity = await provider.fetchScmIdentity({ username: '', token });
    if (!identity) {
      return res.status(401).send({ message: 'Token could not be verified' }).end();
    }
    await db.setUserScmIdentity((req.user as User).username, identity.provider, identity.username);
    return res
      .status(200)
      .send({
        message: 'SCM identity verified and linked successfully',
        identity: { provider: identity.provider, login: identity.username },
      })
      .end();
  } catch (error: unknown) {
    if (isScmIdentityConflict(error)) {
      return res.status(409).send({ message: error.message }).end();
    }
    const msg = handleErrorAndLog(error, 'Failed to verify SCM identity');
    return res.status(500).send({ message: msg }).end();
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
      Array.isArray(scmIdentities) ||
      Object.entries(scmIdentities).some(
        ([provider, login]) => typeof login !== 'string' || !getProviderByName(provider),
      )
    ) {
      res
        .status(400)
        .send({ message: 'scmIdentities must map configured provider names to account names' })
        .end();
      return;
    }

    await db.createUser(username, password, email, isAdmin, '', false, scmIdentities);
    res
      .status(201)
      .send({
        message: 'User created successfully',
        username,
      })
      .end();
  } catch (error: unknown) {
    if (isScmIdentityConflict(error)) {
      return res.status(409).send({ message: error.message }).end();
    }
    const msg = handleErrorAndLog(error, 'Failed to create user');
    res
      .status(500)
      .send({
        message: msg,
      })
      .end();
  }
});

router.get('/csrf-token', (req: Request, res: Response) => {
  console.log('req.user', req.user);
  res.send({ csrfToken: (req as any).csrfToken() });
});

export default { router, loginSuccessHandler };
