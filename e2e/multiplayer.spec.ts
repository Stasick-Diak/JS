import { test, expect } from '@playwright/test';

test('Two players in the same room see each other and exchange chat messages', async ({ browser }) => {
  const context1 = await browser.newContext();
  const context2 = await browser.newContext();

  const page1 = await context1.newPage();
  const page2 = await context2.newPage();

  await page1.goto('/');
  await page2.goto('/');

  // Гравець 1 обирає кімнату «Альфа Сектор» та входить
  await page1.fill('#player-name', 'AlphaPilot');
  const room1 = page1.locator('#rooms-list').getByText('Альфа Сектор');
  await expect(room1).toBeVisible({ timeout: 5000 });
  await room1.click();
  await page1.click('#btn-join');

  // Гравець 2 обирає ту саму кімнату «Альфа Сектор» та приєднується
  await page2.fill('#player-name', 'BravoPilot');
  const room2 = page2.locator('#rooms-list').getByText('Альфа Сектор');
  await expect(room2).toBeVisible({ timeout: 5000 });
  await room2.click();
  await page2.click('#btn-join');

  // Перевіряємо, що обидва бачать один одного у списку гравців
  await expect(page1.locator('#players-bar')).toContainText('AlphaPilot');
  await expect(page1.locator('#players-bar')).toContainText('BravoPilot');
  await expect(page2.locator('#players-bar')).toContainText('AlphaPilot');
  await expect(page2.locator('#players-bar')).toContainText('BravoPilot');

  // Обмін повідомленнями в чаті
  await page1.fill('#chat-input', 'Привіт з першого вікна!');
  await page1.click('#chat-form button[type="submit"]');

  await expect(page2.locator('#chat-messages')).toContainText('AlphaPilot: Привіт з першого вікна!');

  await context1.close();
  await context2.close();
});