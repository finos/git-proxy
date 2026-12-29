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

import type { QueryClient } from '@tanstack/react-query';
import { userQueryKeys } from './userQueryKeys';

/**
 * Put a user's new SCM identities in every cached profile of that user, then refetch.
 * The next save sends the full list built from this cache, so a stale copy would
 * link an account again after it was unlinked. Entries are matched on the username
 * they hold: one user can be cached under `profile` and under their username.
 */
export const updateCachedScmIdentities = (
  queryClient: QueryClient,
  username: string,
  scmIdentities: Record<string, string[]>,
): Promise<void> => {
  // a fetch that started before the save would put the old list back
  void queryClient.cancelQueries({ queryKey: userQueryKeys.all });
  queryClient.setQueriesData<any>({ queryKey: userQueryKeys.all }, (cached: any) =>
    cached?.username === username ? { ...cached, scmIdentities } : cached,
  );
  return queryClient.invalidateQueries({ queryKey: userQueryKeys.all });
};
