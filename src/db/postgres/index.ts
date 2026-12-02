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

import * as helper from './helper';
import * as migrations from './migrations';
import * as pushes from './pushes';
import * as repo from './repo';
import * as users from './users';

export const { getSessionStore, ensureSessionStoreReady } = helper;

export const {
  getPushes,
  getPushesForUserProfile,
  getRepoPushRollupsByCanonicalUrl,
  rebuildRepoPushRollups,
  writeAudit,
  getPush,
  deletePush,
  authorise,
  cancel,
  reject,
} = pushes;

export const { deriveCreatedAt, getAppliedMigrations, recordMigration, unrecordMigration } =
  migrations;

export const {
  getRepos,
  getRepo,
  getRepoByUrl,
  getRepoById,
  createRepo,
  updateRepo,
  addUserCanPush,
  addUserCanAuthorise,
  removeUserCanPush,
  removeUserCanAuthorise,
  deleteRepo,
} = repo;

export const {
  findUser,
  findUserByEmail,
  findUserByScmIdentity,
  addUserScmIdentity,
  removeUserScmIdentity,
  findUserByOIDC,
  findUserBySSHKey,
  getUsers,
  createUser,
  deleteUser,
  updateUser,
  addPublicKey,
  removePublicKey,
  getPublicKeys,
} = users;
