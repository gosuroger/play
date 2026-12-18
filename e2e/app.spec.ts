import { expect, test } from '@playwright/test';

test('shows the local folder selection screen', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Play Billing Manager/);
  await expect(page.getByRole('heading', { name: 'Play Billing Manager' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Wybierz folder roboczy' })).toBeVisible();
  await expect(page.getByText(/Dane pozostają w wybranym folderze/)).toBeVisible();
});
