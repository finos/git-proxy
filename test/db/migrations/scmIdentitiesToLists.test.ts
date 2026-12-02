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

import { describe, it, expect, beforeEach } from 'vitest';
import * as fileSink from '../../../src/db/file';
import { db as usersDb } from '../../../src/db/file/users';
import { gitAccountToScmIdentities } from '../../../src/db/migrations/gitAccountToScmIdentities';
import { scmIdentitiesToLists } from '../../../src/db/migrations/scmIdentitiesToLists';
import { migrations } from '../../../src/db/migrations/registry';
import { Sink } from '../../../src/db/types';

const sink = fileSink as unknown as Sink;

const insert = (doc: Record<string, unknown>) =>
  new Promise<void>((resolve, reject) =>
    usersDb.insert(doc, (err) => (err ? reject(err) : resolve())),
  );

const clear = () =>
  new Promise<void>((resolve, reject) =>
    usersDb.remove({}, { multi: true }, (err) => (err ? reject(err) : resolve())),
  );

// The raw stored document, bypassing the sink's normalisation on read.
const stored = (username: string) =>
  new Promise<Record<string, unknown> | null>((resolve, reject) =>
    usersDb.findOne({ username }, (err: Error | null, doc: Record<string, unknown> | null) =>
      err ? reject(err) : resolve(doc),
    ),
  );

describe('scmIdentitiesToLists migration', () => {
  beforeEach(async () => {
    await clear();
    await insert({
      username: 'legacy',
      email: 'l@x',
      scmIdentities: { github: ' OctoCat ', gitlab: 'lab', blank: '  ' },
      admin: false,
    });
    await insert({
      username: 'lists',
      email: 'li@x',
      scmIdentities: { github: ['personal', 'work'] },
      admin: false,
    });
    await insert({ username: 'none', email: 'n@x', admin: false });
  });

  it('runs after gitAccountToScmIdentities', () => {
    const ids = migrations.map((m) => m.id).sort();
    expect(ids.indexOf(scmIdentitiesToLists.id)).toBeGreaterThan(
      ids.indexOf(gitAccountToScmIdentities.id),
    );
  });

  it('up stores every value as a normalised list', async () => {
    await scmIdentitiesToLists.up(sink);

    expect((await stored('legacy'))?.scmIdentities).toEqual({
      github: ['octocat'],
      gitlab: ['lab'],
    });
    expect((await stored('lists'))?.scmIdentities).toEqual({ github: ['personal', 'work'] });
    expect((await stored('none'))?.scmIdentities).toBeUndefined();
  });

  it('up is idempotent', async () => {
    await scmIdentitiesToLists.up(sink);
    await scmIdentitiesToLists.up(sink);

    expect((await stored('legacy'))?.scmIdentities).toEqual({
      github: ['octocat'],
      gitlab: ['lab'],
    });
    expect((await stored('lists'))?.scmIdentities).toEqual({ github: ['personal', 'work'] });
  });

  it('down keeps the first login per provider as a plain string', async () => {
    await scmIdentitiesToLists.up(sink);
    await scmIdentitiesToLists.down!(sink);

    expect((await stored('legacy'))?.scmIdentities).toEqual({ github: 'octocat', gitlab: 'lab' });
    expect((await stored('lists'))?.scmIdentities).toEqual({ github: 'personal' });
    expect((await stored('none'))?.scmIdentities).toBeUndefined();
    // the sinks still read the rolled-back shape
    expect((await sink.findUser('lists'))?.scmIdentities).toEqual({ github: ['personal'] });
  });
});
