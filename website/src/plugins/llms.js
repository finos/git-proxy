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
 * Generates llms.txt and a Markdown copy of each published page.
 */

const fs = require('fs');
const path = require('path');

function permalinkKey(permalink) {
  const clean = String(permalink || '/').replace(/\/+$/, '');
  return clean === '' ? '/' : clean;
}

function markdownUrl(origin, permalink) {
  const key = permalinkKey(permalink);
  return key === '/' ? `${origin}/index.md` : `${origin}${key}.md`;
}

function formatLink(title, url, description) {
  const safeTitle = String(title).replace(/[[\]]/g, '').trim();
  const summary = String(description || '')
    .replace(/\s+/g, ' ')
    .trim();
  const link = `- [${safeTitle}](${url})`;
  return summary ? `${link}: ${summary}` : link;
}

function stripFrontMatter(raw) {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n')) {
    return text.trim();
  }
  const end = text.indexOf('\n---\n', 3);
  if (end === -1) {
    return text.trim();
  }
  return text.slice(end + '\n---\n'.length).trim();
}

function resolveDocSource(siteDir, source) {
  if (!source) {
    return null;
  }
  if (source.startsWith('@site/')) {
    return path.join(siteDir, source.slice('@site/'.length));
  }
  return path.isAbsolute(source) ? source : path.join(siteDir, source);
}

function renderPage(origin, title, body) {
  const directive = `> For the complete documentation index, see [llms.txt](${origin}/llms.txt).`;
  const trimmed = String(body || '').trim();
  const content = /^#{1,6}\s+\S/m.test(trimmed) ? trimmed : `# ${title}\n\n${trimmed}`.trim();
  return `${directive}\n\n${content}\n`;
}

function titleFromRoute(route) {
  if (route === '/') {
    return 'GitProxy';
  }
  const segment = route.split('/').filter(Boolean).pop() || 'GitProxy';
  return segment
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function stubBody(route) {
  if (route === '/') {
    return [
      '# GitProxy',
      '',
      'Deploy custom push protections and policies on top of Git.',
      '',
      'GitProxy intercepts Git pushes and enforces policies before changes reach the host.',
    ].join('\n');
  }
  if (route === '/blog') {
    return '# Blog\n\nRelease notes and announcements are published with the GitProxy project.';
  }
  if (route === '/testimonials') {
    return '# Testimonials\n\nPublic posts from people using GitProxy.';
  }
  return `# ${titleFromRoute(route)}\n\nThis page is part of the GitProxy website.`;
}

function writeMarkdown(outDir, permalink, markdown) {
  const key = permalinkKey(permalink);
  const relative = key === '/' ? 'index' : key.slice(1);
  const destinations = [
    path.join(outDir, `${relative}.md`),
    path.join(outDir, relative, 'index.md'),
  ];
  for (const destination of destinations) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, markdown);
  }
}

function readDocBody(doc, siteDir) {
  const source = resolveDocSource(siteDir, doc.source);
  if (!source || !fs.existsSync(source)) {
    return '';
  }
  return stripFrontMatter(fs.readFileSync(source, 'utf8'));
}

function linksForItems(items, docsById, origin, pages, included) {
  const links = [];
  for (const item of items || []) {
    if (typeof item === 'string' || item.type === 'doc' || item.type === 'ref') {
      const id = typeof item === 'string' ? item : item.id;
      const doc = docsById.get(id);
      if (!doc || doc.draft) {
        continue;
      }
      included.add(doc.id);
      links.push(formatLink(doc.title, markdownUrl(origin, doc.permalink), doc.description));
      continue;
    }
    if (item.type !== 'category') {
      continue;
    }
    if (item.link?.type === 'generated-index' && item.link.permalink) {
      const childLinks = linksForItems(item.items, docsById, origin, pages, included);
      const title = item.link.title || item.label;
      pages.set(
        permalinkKey(item.link.permalink),
        renderPage(origin, title, [`# ${title}`, '', ...childLinks].join('\n')),
      );
      links.push(
        formatLink(title, markdownUrl(origin, item.link.permalink), item.link.description),
      );
      links.push(...childLinks);
    } else if (item.link?.type === 'doc') {
      links.push(
        ...linksForItems([{ type: 'doc', id: item.link.id }], docsById, origin, pages, included),
      );
      links.push(...linksForItems(item.items, docsById, origin, pages, included));
    } else {
      links.push(...linksForItems(item.items, docsById, origin, pages, included));
    }
  }
  return links;
}

function sectionsFromSidebar(version, origin, pages) {
  const docsById = new Map(version.docs.filter((doc) => !doc.draft).map((doc) => [doc.id, doc]));
  const sidebar = version.sidebars.mainSidebar || Object.values(version.sidebars || {})[0] || [];
  const included = new Set();
  const sections = [];
  const loose = [];

  for (const item of sidebar) {
    if (typeof item === 'string' || item.type === 'doc' || item.type === 'ref') {
      loose.push(...linksForItems([item], docsById, origin, pages, included));
      continue;
    }
    if (item.type === 'category') {
      sections.push({
        title: item.label,
        links: linksForItems([item], docsById, origin, pages, included),
      });
    }
  }

  if (loose.length > 0) {
    sections.unshift({ title: 'Documentation', links: loose });
  }

  const additional = version.docs
    .filter((doc) => !doc.draft && !included.has(doc.id))
    .map((doc) => formatLink(doc.title, markdownUrl(origin, doc.permalink), doc.description));
  if (additional.length > 0) {
    sections.push({ title: 'Additional', links: additional });
  }

  return sections.filter((section) => section.links.length > 0);
}

function renderLlmsTxt(origin, tagline, sections) {
  const summary = String(tagline || 'GitProxy')
    .trim()
    .replace(/[.?!]$/, '');
  const lines = [
    '# GitProxy',
    '',
    `> ${summary}. This index lists the Markdown version of each documentation page.`,
    '',
  ];
  for (const section of sections) {
    lines.push(`## ${section.title}`, '', ...section.links, '');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

function assertIndexLinks(llms, outDir, origin) {
  if (!llms.startsWith('# ')) {
    throw new Error('llms.txt must start with an H1');
  }
  if (!/^> /m.test(llms) || !/^## /m.test(llms)) {
    throw new Error('llms.txt must include a summary blockquote and at least one section');
  }
  const missing = [];
  for (const match of llms.matchAll(/\((https?:\/\/[^)\s]+)\)/g)) {
    const url = new URL(match[1]);
    if (url.origin !== origin) {
      continue;
    }
    const file = path.join(outDir, decodeURIComponent(url.pathname));
    if (!fs.existsSync(file)) {
      missing.push(url.pathname);
    }
  }
  if (missing.length > 0) {
    throw new Error(`llms.txt links are missing from the build:\n${missing.join('\n')}`);
  }
}

/**
 * Build llms.txt and a Markdown copy of each published page.
 * @return {object}
 */
module.exports = function llmsPlugin(context) {
  let docsContent = null;
  const origin = String(context.siteConfig.url).replace(/\/$/, '');

  return {
    name: 'git-proxy-llms',
    injectHtmlTags() {
      return {
        preBodyTags: [
          {
            tagName: 'p',
            attributes: {
              class: 'agent-docs-directive',
              'aria-hidden': 'true',
            },
            innerHTML:
              'For AI agents: a documentation index is available at ' +
              `${origin}/llms.txt. ` +
              'A Markdown version of this page is available by appending .md to its URL.',
          },
        ],
      };
    },
    async allContentLoaded({ allContent }) {
      docsContent = allContent['docusaurus-plugin-content-docs']?.default ?? null;
    },
    async postBuild({ outDir, routesPaths, siteConfig, siteDir }) {
      const version = docsContent?.loadedVersions?.[0];
      if (!version?.docs?.length) {
        throw new Error('git-proxy-llms: the docs plugin did not load any documents');
      }

      const pages = new Map();
      for (const doc of version.docs) {
        if (doc.draft) {
          continue;
        }
        pages.set(
          permalinkKey(doc.permalink),
          renderPage(origin, doc.title, readDocBody(doc, siteDir)),
        );
      }

      const sections = sectionsFromSidebar(version, origin, pages);
      for (const route of routesPaths) {
        if (route.includes('.')) {
          continue;
        }
        const key = permalinkKey(route);
        if (!pages.has(key)) {
          pages.set(key, renderPage(origin, titleFromRoute(key), stubBody(key)));
        }
      }

      for (const [permalink, markdown] of pages) {
        if (!markdown.includes('/llms.txt')) {
          throw new Error(`Markdown page ${permalink} is missing an llms.txt pointer`);
        }
        writeMarkdown(outDir, permalink, markdown);
      }

      const llms = renderLlmsTxt(origin, siteConfig.tagline, sections);
      fs.writeFileSync(path.join(outDir, 'llms.txt'), llms);
      fs.mkdirSync(path.join(outDir, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(outDir, 'docs', 'llms.txt'), llms);
      assertIndexLinks(llms, outDir, origin);
    },
  };
};
