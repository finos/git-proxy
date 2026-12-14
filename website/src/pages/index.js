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

import React, { useEffect } from 'react';
import Layout from '@theme/Layout';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Avatar from '../components/avatar';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import styles from './homepage.module.css';
import Testimonials from './testimonials';
import TerminalDemo from '../components/terminalDemo';
import axios from 'axios';
import { mergePeople } from '../data/maintainers';

const capabilities = [
  {
    number: '01',
    title: 'Inspect',
    description:
      'Analyse pushes before they leave your organisation, including commits, authors, diffs and secrets. GitProxy’s processing chain includes commit and author checks, hidden-commit detection, diff analysis and Gitleaks secret scanning.',
    to: '/docs/architecture/processors',
    link: 'Explore the checks',
  },
  {
    number: '02',
    title: 'Enforce',
    description:
      'Apply repository access rules, commit policies, pre-receive hooks and approval workflows at the point of push.',
    to: '/docs/configuration/overview',
    link: 'Configure your policies',
  },
  {
    number: '03',
    title: 'Extend',
    description:
      'Add organisation-specific controls using configurable plugins, distributed as standard npm packages or loaded as JavaScript modules.',
    to: '/docs/development/plugins',
    link: 'Build a plugin',
  },
  {
    number: '04',
    title: 'Work across Git platforms',
    description:
      'GitProxy is no longer tied to GitHub. Version 2 introduced support for GitLab and other Git hosts, and one instance can proxy multiple hosts. Git operations can use HTTP/HTTPS or SSH.',
    to: '/docs/upgrading-to-v2',
    link: 'Discover multi-host support',
  },
];

/**
 * Home page component
 * @return {JSX.Element}
 */
function Home() {
  const context = useDocusaurusContext();
  const { siteConfig = {} } = context;
  const logoUrl = useBaseUrl('/img/git-proxy.png');

  const [contributors, setContributors] = React.useState([]);

  // Maintainers sort first and are labelled; other contributors follow.
  // Excludes bot accounts (ids 29139614, 49699333) returned by the GitHub API.
  const people = React.useMemo(
    () => mergePeople(contributors.filter(({ id }) => ![29139614, 49699333].includes(id))),
    [contributors],
  );

  useEffect(() => {
    axios
      .get('https://api.github.com/repos/finos/git-proxy/contributors')
      .then(({ data }) => {
        if (Array.isArray(data)) setContributors(data);
      })
      .catch(() => {
        // The GitHub contributors link remains available if the API cannot load.
      });
  }, []);

  return (
    <Layout title={`${siteConfig.title}`} description={`${siteConfig.tagline}`}>
      <main className={styles.home}>
        <section className={styles.hero} aria-labelledby='intro-heading'>
          <div className={styles.heroInner}>
            <img className={styles.logo} src={logoUrl} alt='GitProxy' width='889' height='393' />
            <h1 id='intro-heading'>
              Open source contribution.
              <br />
              <span>With your guardrails.</span>
            </h1>
            <p className={styles.heroDescription}>
              GitProxy is an open source policy and control layer between developers and Git hosting
              platforms.
            </p>
            <p className={styles.heroDetail}>
              It intercepts Git pushes and applies configurable checks and workflows before changes
              reach the remote repository, helping organisations combine the familiar open source
              contribution experience with their own security, legal and compliance requirements.
            </p>
            <div className={styles.actions}>
              <Link className={styles.primaryAction} to='/docs/category/quickstart'>
                Get started <span aria-hidden='true'>↗</span>
              </Link>
              <Link className={styles.secondaryAction} to='/docs'>
                Read the documentation <span aria-hidden='true'>→</span>
              </Link>
            </div>
          </div>
        </section>

        <section className={styles.section} aria-labelledby='workflow-heading'>
          <div>
            <div className={styles.sectionHeading}>
              <h2 id='workflow-heading'>Security controls without changing how developers work.</h2>
              <p>
                Developers continue to branch, commit and push with Git. GitProxy sits in the path
                to the remote Git service, evaluates the push, and either blocks it with feedback or
                allows it through the configured workflow.
              </p>
            </div>
            <div className={styles.demo}>
              <TerminalDemo
                src='/demo/git-push.cast'
                narrowSrc='/demo/git-push-narrow.cast'
                posterAt='0:14'
                label='Terminal recording showing a blocked push, remediation and an approval request.'
              />
            </div>
            <div className={styles.demoLinks}>
              <Link className={styles.textLink} to='/docs/architecture/architecture'>
                Understand the architecture <span aria-hidden='true'>→</span>
              </Link>
            </div>
          </div>
        </section>

        <section className={styles.tinted} aria-labelledby='capabilities-heading'>
          <div className={styles.section}>
            <div className={styles.sectionHeading}>
              <h2 id='capabilities-heading'>Keep Git. Add the controls you need.</h2>
            </div>
            <div className={styles.capabilities}>
              {capabilities.map(({ number, title, description, to, link }) => (
                <article className={styles.capability} key={title}>
                  <span className={styles.number} aria-hidden='true'>
                    {number}
                  </span>
                  <div>
                    <h3>{title}</h3>
                    <p>{description}</p>
                    <Link className={styles.textLink} to={to}>
                      {link} <span aria-hidden='true'>→</span>
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className={`${styles.section} ${styles.join}`} aria-labelledby='join-heading'>
          <div>
            <p className={styles.eyebrow}>Open source · Apache 2.0 · A FINOS project</p>
            <h2 id='join-heading'>Try it. Use it. Help shape it.</h2>
          </div>
          <div className={styles.joinLinks}>
            <Link className={styles.textLink} to='/docs/category/quickstart'>
              Quickstart <span aria-hidden='true'>↗</span>
            </Link>
            <Link className={styles.textLink} to='https://github.com/finos/git-proxy'>
              View on GitHub <span aria-hidden='true'>↗</span>
            </Link>
            <Link
              className={styles.textLink}
              to='https://github.com/finos/git-proxy/blob/main/CONTRIBUTING.md'
            >
              Contribute <span aria-hidden='true'>↗</span>
            </Link>
          </div>
        </section>
        <section
          className={`${styles.section} ${styles.maintainers}`}
          aria-labelledby='contributors-heading'
        >
          <h2 id='contributors-heading'>Our contributors</h2>
          <ul className={styles.maintainerList}>
            {people.map(({ key, name, description, contributionsText, username, label }) => (
              <li key={key}>
                <Avatar
                  name={name}
                  description={description}
                  contributions={contributionsText}
                  username={username}
                  label={label}
                />
              </li>
            ))}
          </ul>
          <a href='https://github.com/finos/git-proxy/graphs/contributors'>
            View contributors on GitHub
          </a>
        </section>
        <Testimonials />
      </main>
    </Layout>
  );
}

export default Home;
