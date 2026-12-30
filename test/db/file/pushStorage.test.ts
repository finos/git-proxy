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

import { expect, it, vi } from 'vitest';
import * as pushes from '../../../src/db/file/pushes';
import { PushApprovalConflictError } from '../../../src/errors/DatabaseErrors';
import { Action, RequestType } from '../../../src/proxy/actions';
import { definePushStorageContract } from '../pushStorage.contract';

definePushStorageContract('NeDB push storage', pushes, (id) => pushes.db.findOneAsync({ id }));

it('preserves a cancellation that reaches NeDB just before the approval write', async () => {
  const action = new Action('race', RequestType.PUSH, 'POST', 123, 'https://example.com/a/b.git');
  await pushes.writeAudit(action);
  await pushes.getRepoPushRollupsByCanonicalUrl();
  const update = pushes.db.update.bind(pushes.db);
  const paused = Promise.withResolvers<() => void>();
  const spy = vi.spyOn(pushes.db, 'update').mockImplementationOnce((...args) => {
    paused.resolve(() => update(...args));
  });
  const approval = pushes.authorise(action.id);
  const resume = await paused.promise;
  spy.mockRestore();
  await pushes.cancel(action.id);
  const canceled = await pushes.getPush(action.id);
  resume();
  await expect(approval).rejects.toThrow(PushApprovalConflictError);
  expect(await pushes.getPush(action.id)).toEqual(canceled);
  const counts = (await pushes.getRepoPushRollupsByCanonicalUrl()).tabCounts.get('example.com/a/b');
  expect(counts).toMatchObject({ approved: 0, canceled: 1 });
});
