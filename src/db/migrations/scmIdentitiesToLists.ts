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

import type { Migration } from './index';
import type { ScmIdentities } from '../types';
import { normaliseScmIdentities } from '../helper';

/**
 * SCM identities used to hold one handle string per provider; they now hold a
 * list of handles per provider (see `ScmIdentities`). The sinks already read
 * either shape, so this migration only rewrites the stored documents.
 *
 * up: every user's identities are written back as normalised lists. A user
 * already in the list shape is written back unchanged, so re-running is safe.
 * On postgres, identities live in the `user_scm_identities` table (schema
 * version 10, which backfills it) and reads already return lists; the write
 * leaves the rows as they are, so up is a no-op there.
 *
 * down: each provider keeps only its first linked handle. fs and mongo store it
 * as a plain string again, the shape older releases read. postgres cannot store
 * a string per provider, so there down only drops the extra handles from
 * `user_scm_identities`; the legacy `users.scm_identities` column is not
 * written by this release, so a postgres rollback of the code itself still
 * reads the column as it was when schema version 10 was applied.
 */
export const scmIdentitiesToLists: Migration = {
  id: '20261202-scm-identities-to-lists',

  up: async (sink) => {
    for (const user of await sink.getUsers()) {
      if (user.scmIdentities === undefined) continue;
      await sink.updateUser({
        username: user.username,
        scmIdentities: normaliseScmIdentities(user.scmIdentities),
      });
    }
  },

  down: async (sink) => {
    for (const user of await sink.getUsers()) {
      if (user.scmIdentities === undefined) continue;
      const firstOnly = Object.fromEntries(
        Object.entries(normaliseScmIdentities(user.scmIdentities)).map(([provider, logins]) => [
          provider,
          logins[0],
        ]),
      );
      // The legacy shape is what this rollback is for, so it is written as is.
      await sink.updateUser({
        username: user.username,
        scmIdentities: firstOnly as unknown as ScmIdentities,
      });
    }
  },
};
