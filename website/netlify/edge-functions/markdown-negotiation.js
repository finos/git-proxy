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
 * Negotiates Markdown responses for HTML routes (client can ask
 * for Markdown by setting Accept: text/markdown).
 */

const ASSET_EXTENSION =
  /\.(?:css|js|mjs|json|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|txt|xml|pdf)$/i;

/**
 * True when the client asked for Markdown and did not set its q-value to 0.
 * @param {string} accept
 * @return {boolean}
 */
function acceptsMarkdown(accept) {
  return accept.split(',').some((part) => {
    const [type, ...params] = part.split(';').map((value) => value.trim().toLowerCase());
    if (type !== 'text/markdown') {
      return false;
    }
    const quality = params.find((param) => param.startsWith('q='));
    if (!quality) {
      return true;
    }
    const value = Number(quality.slice(2));
    return Number.isFinite(value) && value > 0;
  });
}

/**
 * Path of the generated Markdown file for an HTML route.
 * @param {string} pathname
 * @return {string | null}
 */
function markdownPath(pathname) {
  if (pathname.includes('..')) {
    return null;
  }
  const clean = pathname.replace(/\/+$/, '');
  if (clean === '') {
    return '/index.md';
  }
  return `${clean}.md`;
}

export default async (request) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return;
  }

  const accept = request.headers.get('accept') || '';
  if (!acceptsMarkdown(accept)) {
    return;
  }

  const url = new URL(request.url);
  if (url.pathname.endsWith('.md') || ASSET_EXTENSION.test(url.pathname)) {
    return;
  }

  const targetPath = markdownPath(url.pathname);
  if (!targetPath) {
    return;
  }

  const upstream = await fetch(new URL(targetPath, request.url), { method: request.method });
  if (!upstream.ok) {
    return;
  }

  const headers = new Headers();
  headers.set('content-type', 'text/markdown; charset=utf-8');
  headers.set('vary', 'Accept');
  headers.set('cache-control', 'public, max-age=0, must-revalidate');
  // Do not store this negotiated response as the page itself.
  headers.set('netlify-cdn-cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
};
