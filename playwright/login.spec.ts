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

import { test, expect } from '@playwright/test';

test.describe('Login page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/login');
  });

  test('should have GitProxy logo', async ({ page }) => {
    await expect(page.locator('[data-test="git-proxy-logo"]')).toBeAttached();
  });

  test('should have username input', async ({ page }) => {
    await expect(page.locator('[data-test="username"]')).toBeAttached();
  });

  test('should have password input', async ({ page }) => {
    await expect(page.locator('[data-test="password"]')).toBeAttached();
  });

  test('should have login button', async ({ page }) => {
    await expect(page.locator('[data-test="login"]')).toBeAttached();
  });

  test('should redirect to repo list on valid login', async ({ page }) => {
    const profileResponse = page.waitForResponse('**/api/auth/profile');

    await page.locator('[data-test="username"]').fill('admin');
    await page.locator('[data-test="password"]').fill('admin');
    await page.locator('[data-test="login"]').click();

    await profileResponse;
    await expect(page).toHaveURL(/\/dashboard\/repo/);
  });

  test('should restore a protected deep link after valid login', async ({
    page,
    context,
    baseURL,
  }) => {
    const deepLink = '/dashboard/profile?source=deep-link#activity';

    await context.clearCookies();
    await page.goto(deepLink);
    await expect(page).toHaveURL((url) => url.pathname === '/login');

    await page.locator('[data-test="username"]').fill('admin');
    await page.locator('[data-test="password"]').fill('admin');
    await page.locator('[data-test="login"]').click();

    await expect(page.locator('[data-testid="profile-name"]')).toContainText('admin');
    await expect(page).toHaveURL(new URL(deepLink, baseURL).href);
  });

  test('should show an error flash on invalid login', async ({ page }) => {
    await page.locator('[data-test="username"]').fill('wronguser');
    await page.locator('[data-test="password"]').fill('wrongpass');
    await page.locator('[data-test="login"]').click();

    const loginError = page.locator('[data-test="login-error"]');
    await expect(loginError).toBeVisible();
    await expect(loginError).toContainText('You entered an invalid username or password.');
  });
});
