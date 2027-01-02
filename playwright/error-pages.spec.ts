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

import { test, expect, type Page } from '@playwright/test';

// Replace with the shared login setup once it lands on this branch.
async function login(page: Page, username: string, password: string) {
  await page.goto('/login');
  await page.locator('[data-test="username"]').fill(username);
  await page.locator('[data-test="password"]').fill(password);
  await page.locator('[data-test="login"]').click();
  await expect(page).toHaveURL(/\/dashboard\/repo/);
}

test.describe('Error pages', () => {
  test('unknown dashboard route shows the 404 page', async ({ page }) => {
    await login(page, 'admin', 'admin');
    await page.goto('/dashboard/nonexistent-page-xyz');

    await expect(page.getByTestId('dashboard-header')).toBeVisible();
    await expect(page.getByTestId('not-found-page')).toBeVisible();
    await expect(page.getByTestId('not-found-page')).toContainText('404');
  });

  test('unknown top-level route shows the 404 page', async ({ page }) => {
    await login(page, 'admin', 'admin');
    await page.goto('/nonexistent-page-xyz');

    await expect(page.getByTestId('not-found-page')).toBeVisible();
    await expect(page.getByTestId('not-found-page')).toContainText('404');
  });

  test('404 page links back to home', async ({ page }) => {
    await login(page, 'admin', 'admin');
    await page.goto('/dashboard/nonexistent-page-xyz');

    await page.getByTestId('not-found-page').getByRole('button', { name: 'Go to home' }).click();
    await expect(page).toHaveURL(/\/dashboard\/repo/);
  });

  test('not authorized route shows the 403 page', async ({ page }) => {
    await login(page, 'user', 'user');
    await page.goto('/not-authorized');

    await expect(page.getByTestId('not-authorized-page')).toBeVisible();
    await expect(page.getByTestId('not-authorized-page')).toContainText('403');
  });
});
