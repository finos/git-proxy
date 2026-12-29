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

describe('Profile Page', () => {
  const testUser = {
    username: 'profile_testuser',
    password: 'profile123',
    email: 'profile_testuser@example.com',
  };

  const nonAdminUser = {
    username: 'profile_regular',
    password: 'regular123',
    email: 'profile_regular@example.com',
  };

  const profileSections = '[aria-label="Profile sections"]';

  before(() => {
    cy.login('admin', 'admin');
    cy.createUser(testUser.username, testUser.password, testUser.email);
    cy.createUser(nonAdminUser.username, nonAdminUser.password, nonAdminUser.email);
    cy.logout();
  });

  after(() => {
    cy.login('admin', 'admin');
    cy.deleteTestUser(testUser.username);
    cy.deleteTestUser(nonAdminUser.username);
    cy.logout();
  });

  afterEach(() => {
    cy.logout();
  });

  it('Displays user info: name, email and admin status', () => {
    cy.login('admin', 'admin');
    cy.visit('/dashboard/profile');

    cy.get('[data-testid="profile-name"]').should('contain', 'admin');
    cy.get('[data-testid="profile-email"]').should('be.visible');
    cy.get('[data-testid="profile-admin-status"]').should('contain', 'Admin');
  });

  it('Non-admin profile has no admin badge', () => {
    cy.login(testUser.username, testUser.password);
    cy.visit('/dashboard/profile');

    cy.get('[data-testid="profile-name"]').should('contain', testUser.username);
    cy.get('[data-testid="profile-email"]').should('contain', testUser.email);
    cy.get('[data-testid="profile-admin-status"]').should('not.exist');
  });

  it('User can open the settings of their own profile', () => {
    cy.login(testUser.username, testUser.password);
    cy.visit('/dashboard/profile');

    cy.get(profileSections).contains('Settings').click();
    cy.get('[data-testid="linked-accounts"]')
      .should('be.visible')
      .and('contain', 'Linked accounts');
  });

  it('An unlinked account stays unlinked after leaving the page and linking another', () => {
    const openSettings = () => cy.get(profileSections).contains('Settings').click();
    cy.login(testUser.username, testUser.password);
    cy.getCSRFToken().then((csrfToken) => {
      cy.request({
        method: 'POST',
        url: `${Cypress.expose('API_BASE_URL') || Cypress.config('baseUrl')}/api/auth/scm-identity`,
        body: { provider: 'github', logins: ['cypress-personal', 'cypress-work'] },
        headers: { 'X-CSRF-TOKEN': csrfToken },
      });
    });
    cy.visit('/dashboard/profile');

    openSettings();
    cy.get('[data-testid="linked-accounts"]')
      .contains('cypress-personal')
      .parent()
      .contains('button', 'Unlink')
      .click();
    cy.get('[data-testid="linked-accounts"]').should('not.contain', 'cypress-personal');

    // client-side navigation, so the query cache survives
    cy.get('a[href="/dashboard/repo"]').first().click();
    cy.url().should('include', '/dashboard/repo');
    cy.go('back');

    openSettings();
    cy.get('[data-testid="linked-accounts"]')
      .should('contain', 'cypress-work')
      .and('not.contain', 'cypress-personal');
    cy.get('input[placeholder="Account on github.com"]').type('cypress-new');
    cy.contains('[data-testid="linked-accounts"] button', /^Link$/).click();
    cy.get('[data-testid="linked-accounts"]').should('contain', 'cypress-new');

    cy.reload();
    openSettings();
    cy.get('[data-testid="linked-accounts"]')
      .should('contain', 'cypress-new')
      .and('not.contain', 'cypress-personal');
  });

  it('Keeps the profile on screen when the refetch after a save fails', () => {
    cy.login(testUser.username, testUser.password);
    cy.visit('/dashboard/profile');
    cy.get(profileSections).contains('Settings').click();
    cy.get('input[placeholder="Account on github.com"]').type('cypress-refetch');

    cy.intercept('GET', '**/api/auth/profile', { statusCode: 500, body: {} }).as('refetch');
    cy.contains('[data-testid="linked-accounts"] button', /^Link$/).click();
    // the first try and its one retry
    cy.wait(['@refetch', '@refetch']);
    cy.contains('Request failed with status code 500').should('not.exist');
    cy.get('[data-testid="linked-accounts"]').should('contain', 'cypress-refetch');
  });

  it("Admin can open the settings of another user's profile", () => {
    cy.login('admin', 'admin');
    cy.visit(`/dashboard/user/${testUser.username}`);

    cy.get('[data-testid="profile-name"]').should('contain', testUser.username);
    cy.get(profileSections).contains('Settings').click();
    cy.get('[data-testid="linked-accounts"]').should('be.visible');
  });

  it("Non-admin viewing another user's profile cannot edit it", () => {
    cy.login(nonAdminUser.username, nonAdminUser.password);
    cy.visit(`/dashboard/user/${testUser.username}`);

    cy.get('[data-testid="profile-name"]').should('contain', testUser.username);
    cy.get(profileSections).should('not.exist');
    cy.get('[data-testid="linked-accounts"]').should('not.exist');
  });
});
