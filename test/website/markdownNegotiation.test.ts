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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import markdownNegotiation from '../../website/netlify/edge-functions/markdown-negotiation.js';

const SITE = 'https://git-proxy.example';

const negotiate = (path: string) => {
  // Concatenated rather than resolved, so that the path reaches the function as a client sent it.
  const request = new Request(SITE + path, { headers: { accept: 'text/markdown' } });
  return markdownNegotiation(request, { next: vi.fn() });
};

describe('markdown-negotiation edge function', () => {
  const fetchMock = vi.fn<typeof fetch>();

  const fetchedUrl = () => new URL(String(fetchMock.mock.calls[0][0]));

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('# Docs'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves the generated Markdown file for a docs page', async () => {
    const response = await negotiate('/docs/quickstart?ref=home');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchedUrl().href).toBe(`${SITE}/docs/quickstart.md`);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await response?.text()).toBe('# Docs');
  });

  it.each([
    '//evil.com/foo',
    '/\\evil.com/foo',
    '//evil.com:8443/foo',
    '//user@evil.com/foo',
    '//[',
  ])('stays on the site origin for %s', async (path) => {
    await negotiate(path);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchedUrl().origin).toBe(SITE);
  });

  it('does not follow a redirect to another origin', async () => {
    // Like the real fetch, only hand back the redirect itself when asked not to follow it.
    fetchMock.mockImplementation(async (_input, init) =>
      init?.redirect === 'manual'
        ? new Response(null, { status: 302, headers: { location: 'https://evil.com/foo.md' } })
        : new Response('# Evil'),
    );

    const response = await negotiate('/docs/quickstart');

    expect(response).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
  });
});
