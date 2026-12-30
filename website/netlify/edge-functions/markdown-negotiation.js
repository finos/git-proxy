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
 * Serves Markdown for .md URLs at any depth, and for HTML routes when the
 * client sends Accept: text/markdown.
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

/**
 * @param {Response} response
 * @param {{ method: string, negotiated?: boolean }} options
 * @return {Response}
 */
function markdownResponse(response, { method, negotiated = false }) {
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/markdown; charset=utf-8');
  headers.set('x-content-type-options', 'nosniff');
  headers.delete('content-encoding');
  headers.delete('content-length');
  if (negotiated) {
    headers.set('vary', 'Accept');
    headers.set('cache-control', 'public, max-age=0, must-revalidate');
    // Do not store this negotiated response as the page itself.
    headers.set('netlify-cdn-cache-control', 'no-store');
  }
  return new Response(method === 'HEAD' ? null : response.body, {
    status: response.status,
    headers,
  });
}

export default async (request, context) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return;
  }

  const url = new URL(request.url);
  if (url.pathname.endsWith('.md')) {
    const response = await context.next();
    return response.ok ? markdownResponse(response, { method: request.method }) : response;
  }

  const accept = request.headers.get('accept') || '';
  if (!acceptsMarkdown(accept) || ASSET_EXTENSION.test(url.pathname)) {
    return;
  }

  const targetPath = markdownPath(url.pathname);
  if (!targetPath) {
    return;
  }

  // Fetch from this site only. Assigning the path keeps the origin fixed, whereas resolving
  // a path such as //evil.com/foo.md as a URL would change the host. Redirects are not followed,
  // as they could also lead to another origin.
  const target = new URL(request.url);
  target.pathname = targetPath;
  target.search = '';

  const upstream = await fetch(target, { method: request.method, redirect: 'manual' });
  if (!upstream.ok) {
    return;
  }

  return markdownResponse(upstream, { method: request.method, negotiated: true });
};
