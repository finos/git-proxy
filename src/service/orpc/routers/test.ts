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

/**
 * Test-only endpoints for E2E test data cleanup.
 * Mounted only when NODE_ENV === 'test' so they are never exposed in production.
 */

import { z } from 'zod';

import * as db from '../../../db';
import { pub } from '../base';
import { isAdminUser } from '../context';
import { MessageBody, messageError, withBody } from '../errors';
import { docOnly } from '../schemas';

const adminRequired = { message: 'Admin access required' };

const testErrors = {
  FORBIDDEN: messageError(403, adminRequired.message),
  INTERNAL_SERVER_ERROR: messageError(500),
};

const failureMessage = (err: unknown, fallback: string): string =>
  (err instanceof Error && err.message) || fallback;

const deletePush = pub
  .route({ method: 'DELETE', path: '/push/{id}', summary: 'Delete a push (test only)' })
  .errors(testErrors)
  .input(z.object({ params: z.object({ id: z.string() }) }))
  .output(docOnly<{ message: string }>(MessageBody))
  .handler(async ({ context, input, errors }) => {
    if (!isAdminUser(context.req.user)) {
      throw withBody(errors.FORBIDDEN, adminRequired);
    }
    const { id } = input.params;
    try {
      await db.deletePush(id);
    } catch (err: unknown) {
      throw withBody(errors.INTERNAL_SERVER_ERROR, {
        message: failureMessage(err, 'Failed to delete push'),
      });
    }
    return { message: `Push ${id} deleted` };
  });

const deleteUser = pub
  .route({ method: 'DELETE', path: '/user/{username}', summary: 'Delete a user (test only)' })
  .errors(testErrors)
  .input(z.object({ params: z.object({ username: z.string() }) }))
  .output(docOnly<{ message: string }>(MessageBody))
  .handler(async ({ context, input, errors }) => {
    if (!isAdminUser(context.req.user)) {
      throw withBody(errors.FORBIDDEN, adminRequired);
    }
    const { username } = input.params;
    try {
      await db.deleteUser(username);
    } catch (err: unknown) {
      throw withBody(errors.INTERNAL_SERVER_ERROR, {
        message: failureMessage(err, 'Failed to delete user'),
      });
    }
    return { message: `User ${username} deleted` };
  });

export const testRouter = { deletePush, deleteUser };
