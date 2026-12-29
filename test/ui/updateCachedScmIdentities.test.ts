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

import { describe, expect, it } from 'vitest';
import { createAppQueryClient } from '../../src/ui/query/queryClient';
import { updateCachedScmIdentities } from '../../src/ui/query/updateCachedScmIdentities';
import { userQueryKeys } from '../../src/ui/query/userQueryKeys';

describe('updateCachedScmIdentities', () => {
  it('updates every cached copy of the user and no one else, and marks them stale', async () => {
    const queryClient = createAppQueryClient();
    const jane = { username: 'jane', scmIdentities: { github: ['personal', 'work'] } };
    const admin = { username: 'admin', scmIdentities: { github: ['root'] } };
    const own = userQueryKeys.detail('profile');
    const byName = userQueryKeys.detail('jane');
    const other = userQueryKeys.detail('admin');
    queryClient.setQueryData(own, jane);
    queryClient.setQueryData(byName, jane);
    queryClient.setQueryData(other, admin);
    queryClient.setQueryData(userQueryKeys.list(), [jane, admin]);

    await updateCachedScmIdentities(queryClient, 'jane', { github: ['work'] });

    const updated = { username: 'jane', scmIdentities: { github: ['work'] } };
    expect(queryClient.getQueryData(own)).toEqual(updated);
    expect(queryClient.getQueryData(byName)).toEqual(updated);
    expect(queryClient.getQueryData(other)).toEqual(admin);
    expect(queryClient.getQueryData(userQueryKeys.list())).toEqual([jane, admin]);
    for (const queryKey of [own, byName, other, userQueryKeys.list()]) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    }
  });

  it('is not overwritten by a fetch that started before the save', async () => {
    const queryClient = createAppQueryClient();
    const queryKey = userQueryKeys.detail('jane');
    const before = { username: 'jane', scmIdentities: { github: ['personal', 'work'] } };
    queryClient.setQueryData(queryKey, before);
    let respond = (_user: typeof before) => {};
    const fetching = queryClient
      .fetchQuery({
        queryKey,
        queryFn: () => new Promise<typeof before>((resolve) => (respond = resolve)),
        staleTime: 0,
      })
      .catch(() => {});

    await updateCachedScmIdentities(queryClient, 'jane', { github: ['work'] });
    respond(before);
    await fetching;

    expect(queryClient.getQueryData(queryKey)).toEqual({
      username: 'jane',
      scmIdentities: { github: ['work'] },
    });
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it("leaves an admin's own profile alone when they edit another user", async () => {
    const queryClient = createAppQueryClient();
    const admin = { username: 'admin', scmIdentities: { github: ['root'] } };
    queryClient.setQueryData(userQueryKeys.detail('profile'), admin);

    await updateCachedScmIdentities(queryClient, 'jane', { github: ['work'] });

    expect(queryClient.getQueryData(userQueryKeys.detail('profile'))).toEqual(admin);
  });
});
