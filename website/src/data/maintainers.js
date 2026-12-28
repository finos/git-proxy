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
 * Maintainers shown on the homepage.
 *
 * Keep in sync with MAINTAINERS.md in the repository root.
 * `username` is the GitHub login. Display order is by contribution count (see mergePeople).
 */
export const maintainers = [
  { username: 'grovesy', name: 'Paul Groves', description: 'Director at Citi' },
  {
    username: 'jescalada',
    name: 'Juan Escalada',
    description: 'Open Source Software Engineer at G-Research',
  },
  {
    username: 'kriswest',
    name: 'Kris West',
    description: 'Distinguished Engineer at NatWest Group',
  },
  {
    username: 'coopernetes',
    name: 'Thomas Cooper',
    description: 'Director, OSS Development at RBC',
  },
  {
    username: '06kellyjac',
    name: 'Jack Kelly',
    description: 'Senior Consultant at ControlPlane',
  },
  {
    username: 'andypols',
    name: 'Andy Pols',
    description: 'Engineer at Qube Research & Technologies',
  },
  {
    username: 'fabiovincenzi',
    name: 'Fabio Vincenzi',
    description: 'Open Source Software Engineer at G-Research',
  },
  {
    username: 'dcoric',
    name: 'Denis Coric',
    description: 'Open Source Software Engineer at G-Research',
  },
  { username: 'Andreybest', name: 'Andrii Kotliar' },
  { username: 're-vlad', name: 'Vladimir Zateychuk' },
];

/**
 * Merge GitHub contributors into the maintainer list.
 * Maintainers sort first, ordered by number of contributions (ties keep the order above),
 * followed by all other contributors in the order returned by GitHub. Maintainers are always included, even when the
 * GitHub API has not (or cannot) return them.
 * @param {Array<{id: number, login: string, contributions: number}>} contributors
 * @return {Array<{key: string, username: string, name: string, description?: string, contributionsText: string, label?: string}>}
 */
export function mergePeople(contributors) {
  const describe = (contributions) =>
    typeof contributions === 'number'
      ? `${contributions} ${contributions === 1 ? 'contribution' : 'contributions'}`
      : '';
  const byLogin = new Map(contributors.map((c) => [c.login.toLowerCase(), c]));
  const maintainerLogins = new Set(maintainers.map((m) => m.username.toLowerCase()));

  const maintainerEntries = maintainers
    .map((m) => {
      const contributions = byLogin.get(m.username.toLowerCase())?.contributions;
      return {
        key: m.username,
        username: m.username,
        name: m.name,
        description: m.description,
        contributionsText: describe(contributions),
        label: 'Maintainer',
        contributions: contributions ?? 0,
      };
    })
    // Array.prototype.sort is stable, so ties keep the order of the list above.
    .sort((a, b) => b.contributions - a.contributions);

  const others = contributors
    .filter(({ login }) => !maintainerLogins.has(login.toLowerCase()))
    .map(({ id, login, contributions }) => ({
      key: String(id),
      username: login,
      name: login,
      contributionsText: describe(contributions),
    }));

  return [...maintainerEntries, ...others];
}
