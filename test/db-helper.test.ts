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

import { describe, it, expect } from 'vitest';
import {
  normaliseScmIdentities,
  trimPrefixRefsHeads,
  trimTrailingDotGit,
  withScmIdentityLists,
} from '../src/db/helper';

describe('db helpers', () => {
  describe('trimPrefixRefsHeads', () => {
    it('removes `refs/heads/`', () => {
      const res = trimPrefixRefsHeads('refs/heads/test');
      expect(res).toBe('test');
    });

    it('removes only one `refs/heads/`', () => {
      const res = trimPrefixRefsHeads('refs/heads/refs/heads/');
      expect(res).toBe('refs/heads/');
    });

    it('removes only the first `refs/heads/`', () => {
      const res = trimPrefixRefsHeads('refs/heads/middle/refs/heads/end/refs/heads/');
      expect(res).toBe('middle/refs/heads/end/refs/heads/');
    });

    it('handles empty string', () => {
      const res = trimPrefixRefsHeads('');
      expect(res).toBe('');
    });

    it("doesn't remove `refs/heads`", () => {
      const res = trimPrefixRefsHeads('refs/headstest');
      expect(res).toBe('refs/headstest');
    });

    it("doesn't remove `/refs/heads/`", () => {
      const res = trimPrefixRefsHeads('/refs/heads/test');
      expect(res).toBe('/refs/heads/test');
    });
  });

  describe('trimTrailingDotGit', () => {
    it('removes `.git`', () => {
      const res = trimTrailingDotGit('test.git');
      expect(res).toBe('test');
    });

    it('removes only one `.git`', () => {
      const res = trimTrailingDotGit('.git.git');
      expect(res).toBe('.git');
    });

    it('removes only the last `.git`', () => {
      const res = trimTrailingDotGit('.git-middle.git-end.git');
      expect(res).toBe('.git-middle.git-end');
    });

    it('handles empty string', () => {
      const res = trimTrailingDotGit('');
      expect(res).toBe('');
    });

    it("doesn't remove just `git`", () => {
      const res = trimTrailingDotGit('testgit');
      expect(res).toBe('testgit');
    });
  });

  describe('normaliseScmIdentities', () => {
    it('turns legacy strings into one-element lists', () => {
      expect(normaliseScmIdentities({ github: 'OctoCat', gitlab: ['lab'] })).toEqual({
        github: ['octocat'],
        gitlab: ['lab'],
      });
    });

    it('normalises, de-duplicates and keeps link order', () => {
      expect(normaliseScmIdentities({ github: [' Work ', 'personal', 'WORK', ''] })).toEqual({
        github: ['work', 'personal'],
      });
    });

    it('drops blank providers, blank logins and non-string values', () => {
      expect(
        normaliseScmIdentities({ ' ': 'x', github: '  ', gitlab: [1, null], gitea: null }),
      ).toEqual({});
    });

    it('returns an empty record for anything that is not a record', () => {
      for (const value of [undefined, null, 'github', ['github']]) {
        expect(normaliseScmIdentities(value)).toEqual({});
      }
    });

    it('returns fresh lists', () => {
      const source = { github: ['octocat'] };
      const result = normaliseScmIdentities(source);
      result.github.push('other');
      expect(source.github).toEqual(['octocat']);
    });
  });

  describe('withScmIdentityLists', () => {
    it('normalises a stored user and leaves a user without identities alone', () => {
      expect(withScmIdentityLists({ scmIdentities: { github: 'A' } })).toEqual({
        scmIdentities: { github: ['a'] },
      });
      expect(withScmIdentityLists({ username: 'x' })).toEqual({ username: 'x' });
      expect(withScmIdentityLists(null)).toBeNull();
    });
  });
});
