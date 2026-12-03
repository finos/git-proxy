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
 * SCM identities held one handle string per provider; they now hold a list.
 * up rewrites every user's identities as normalised lists (safe to re-run).
 * down keeps the first handle per provider, as a plain string again.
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
