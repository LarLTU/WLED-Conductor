// The main flows in a real browser, against two fake controllers (e2e/serve.ts):
// add controllers, build a show from a WLED playlist, run it, compare a preset,
// add a season with its own show times, and the phone layout.

import { expect, type Page, test } from '@playwright/test';

const TREE = 'http://127.0.0.1:9301';
const GARAGE = 'http://127.0.0.1:9302';

test.describe.configure({ mode: 'serial' });

/** What a fake controller is showing now. */
async function stateOf(page: Page, base: string): Promise<{ on: boolean; ps: number }> {
  return (await page.request.get(`${base}/json/state`)).json();
}

const card = (page: Page, heading: string) => page.locator('.card', { has: page.getByRole('heading', { name: heading, exact: true }) });

test('add both controllers by address', async ({ page }) => {
  await page.goto('/#controllers');
  await page.getByRole('button', { name: 'Add controller', exact: true }).click();
  const dialog = page.getByRole('dialog');
  for (const host of ['127.0.0.1:9301', '127.0.0.1:9302']) {
    await dialog.getByPlaceholder('192.168.1.50').fill(host);
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog.getByPlaceholder('192.168.1.50')).toHaveValue('');
  }
  await page.keyboard.press('Escape');
  await expect(page.getByText('2 added · 2 online')).toBeVisible();
  await expect(page.locator('.ctl-title', { hasText: 'Mega Tree' })).toBeVisible();
  await expect(page.locator('.ctl-title', { hasText: 'Garage' })).toBeVisible();
});

test('build a show from a WLED playlist and run it', async ({ page }) => {
  await page.goto('/#shows');
  await page.getByRole('button', { name: 'New show group' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Yard');
  await page.getByRole('button', { name: 'Create' }).click();

  await page.getByRole('button', { name: '+ Add controllers' }).click();
  const members = page.getByRole('dialog');
  await members.getByRole('checkbox').nth(0).check();
  await members.getByRole('checkbox').nth(1).check();
  await members.getByRole('button', { name: 'Save' }).click();
  await expect(members).toBeHidden();

  await page.getByRole('button', { name: 'Import WLED playlist…' }).click();
  await expect(page.getByRole('dialog').getByRole('combobox')).toContainText('Christmas Show');
  await page.getByRole('dialog').getByRole('button', { name: 'Import' }).click();
  await expect(page.locator('table.steps tbody tr')).toHaveCount(7);

  const schedule = card(page, 'Schedule');
  await schedule.getByRole('radio', { name: 'Manual' }).click();
  await schedule.getByRole('button', { name: 'Save' }).click();
  await expect(schedule.getByRole('button', { name: 'Save' })).toBeHidden();

  await page.getByText('Conductor off').click();
  await expect(page.locator('.phase')).toContainText('Waiting for showtime');
  await page.getByRole('button', { name: 'Start show now' }).click();
  await expect(page.locator('.phase')).toContainText('Show running');
  await expect(page.locator('.now-playing')).toHaveText('Peppermint');
  // Both controllers were told to play the first step.
  await expect.poll(async () => (await stateOf(page, TREE)).ps).toBe(1);
  await expect.poll(async () => (await stateOf(page, GARAGE)).ps).toBe(1);

  await page.getByRole('button', { name: /Next/ }).click();
  await expect.poll(async () => (await stateOf(page, GARAGE)).ps).toBe(7);
  await expect(page.locator('.now-playing')).toHaveText('Merry Christmas Text');
});

test('pause, resume and stop', async ({ page }) => {
  await page.goto('/#shows');
  await page.getByRole('button', { name: /Pause/ }).click();
  await expect(page.locator('.phase')).toContainText('On hold');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('.phase')).toContainText('Show running');
  await page.getByRole('button', { name: /Stop/ }).click();
  await expect(page.locator('.phase')).toContainText('Waiting for showtime');
  await expect.poll(async () => (await stateOf(page, TREE)).on).toBe(false);
  await expect.poll(async () => (await stateOf(page, GARAGE)).on).toBe(false);
});

test('lights off from a pause turns both controllers off and keeps the group on hold', async ({ page }) => {
  await page.goto('/#shows');
  await page.getByRole('button', { name: /Start show now/ }).click();
  await expect(page.locator('.phase')).toContainText('Show running');
  await page.getByRole('button', { name: /Pause/ }).click();
  await page.getByRole('button', { name: /Lights off/ }).click();
  await expect(page.locator('.now-playing')).toHaveText('Lights off');
  await expect(page.locator('.hero .muted').first()).toContainText('The lights stay off until you start the show or press Resume');
  await expect.poll(async () => (await stateOf(page, TREE)).on).toBe(false);
  await expect.poll(async () => (await stateOf(page, GARAGE)).on).toBe(false);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('.phase')).toContainText('Waiting for showtime');
});

test('compare a preset on both controllers', async ({ page }) => {
  await page.goto('/#shows');
  await page.getByText('Presets on each controller').click();
  await page.getByTitle('Compare preset 1 on each controller').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('1 difference')).toBeVisible();
  const effect = dialog.locator('tr.differs', { hasText: 'Effect' });
  await expect(effect).toContainText('Running (15)');
  await expect(effect).toContainText('Chase 2 (37)');
  await expect(dialog.getByText('Palette')).toBeHidden();
  await dialog.getByText('Only differences').click();
  await expect(dialog.getByText('Palette')).toBeVisible();
  await page.keyboard.press('Escape');

  // Preset 2 is the same on both.
  await page.getByTitle('Compare preset 2 on each controller').click();
  await expect(page.getByRole('dialog').getByText('The same everywhere')).toBeVisible();
});

test('a season with its own show times', async ({ page }) => {
  await page.goto('/#shows');
  await page.getByRole('button', { name: '+ Season' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('Christmas Eve');
  await dialog.getByLabel('From day').selectOption('24');
  await dialog.getByLabel('To day').selectOption('24');
  await dialog.getByRole('radio', { name: 'Set times' }).click();
  await dialog.getByLabel('Start', { exact: true }).fill('17:00');
  await dialog.getByLabel('Stop', { exact: true }).fill('02:00');
  // Weekday buttons toggle; they must not submit the dialog's form.
  await dialog.getByRole('button', { name: 'Sun', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Sun', exact: true })).toHaveAttribute('aria-pressed', 'false');
  // The group runs by hand, so its seasons' own times aren't used: say so.
  await expect(dialog.getByText(/schedule is Manual, so its seasons' own show times aren't used/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Add season' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tab', { name: 'Christmas Eve' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText(/no steps of its own, so the everyday steps play on its dates \(at its own show times\)/)).toBeVisible();

  const snap = await (await page.request.get('/api/snapshot')).json();
  const season = snap.groups[0].seasons[0];
  expect([season.dateFrom, season.dateTo, season.schedule.mode, season.schedule.startTime, season.schedule.stopTime, season.schedule.days]).toEqual([
    '12-24',
    '12-24',
    'times',
    '17:00',
    '02:00',
    [1, 2, 3, 4, 5, 6],
  ]);

  // Editing keeps the times; switching back to the usual times clears them.
  await page.getByRole('button', { name: 'Edit season' }).click();
  await expect(dialog.getByRole('radio', { name: 'Set times' })).toHaveAttribute('aria-checked', 'true');
  await dialog.getByRole('radio', { name: 'Usual times' }).click();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await (await page.request.get('/api/snapshot')).json()).groups[0].seasons[0].schedule).toBeNull();
});

test('a saved bot token is hidden, kept when something else changes, and replaced when typed over', async ({ page }) => {
  const saved = async () => (await (await page.request.get('/api/export')).json()).settings.alerts;
  const TOKENS = ['A', 'B'].map((c) => `123456789:${c.repeat(35)}`);
  await page.goto('/#settings');
  const alerts = card(page, 'Alerts');
  const token = alerts.getByRole('textbox', { name: 'Bot token' });
  const save = alerts.getByRole('button', { name: 'Save' });

  await alerts.getByRole('radio', { name: 'Telegram' }).click();
  await token.fill(TOKENS[0]);
  await alerts.getByRole('textbox', { name: 'Chat ID' }).fill('42');
  await save.click();
  await expect(token).toHaveValue('********');
  await expect(save).toBeDisabled();
  expect((await saved()).url).toContain(TOKENS[0]);

  await page.reload();
  await expect(token).toHaveValue('********');
  await expect(alerts.getByText("doesn't look like a bot token")).toBeHidden();
  await expect(alerts.getByRole('button', { name: 'Find chat ID' })).toBeEnabled();
  await alerts.getByRole('textbox', { name: 'Chat ID' }).fill('43');
  await save.click();
  await expect(save).toBeDisabled();
  expect(await saved()).toMatchObject({ chatId: '43', url: expect.stringContaining(TOKENS[0]) });

  await token.click();
  await page.keyboard.type(TOKENS[1]);
  await save.click();
  await expect(token).toHaveValue('********');
  expect((await saved()).url).toContain(TOKENS[1]);

  await token.fill('');
  await save.click();
  await expect(save).toBeDisabled();
  expect((await saved()).url).toBeNull();
});

test('a time zone that would start a show asks first', async ({ page }) => {
  // A group whose show is on in Johannesburg (UTC+2 all year) but not in UTC.
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString().slice(11, 16);
  await page.request.patch('/api/settings', { data: { timezone: 'UTC' } });
  const { controllers, groups } = await (await page.request.get('/api/snapshot')).json();
  const group = await (await page.request.post('/api/groups', { data: { name: 'Zone test' } })).json();
  await page.request.patch(`/api/groups/${group.id}`, {
    data: {
      enabled: true,
      controllerIds: [controllers[0].id],
      steps: [{ presetId: 1, duration: 60 }],
      schedule: { ...group.schedule, mode: 'times', startTime: at(90), stopTime: at(150), startOffsetMin: 0, stopOffsetMin: 0 },
    },
  });

  await page.goto('/#settings');
  const zone = card(page, 'Time zone').getByRole('combobox');
  await expect(zone).toHaveValue('UTC');
  let asked = '';
  page.once('dialog', (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await zone.selectOption('Africa/Johannesburg');
  await expect.poll(() => asked).toContain('“Zone test”');
  await expect(zone).toHaveValue('UTC');
  const phase = async () => (await (await page.request.get('/api/snapshot')).json()).runtime[group.id].phase;
  expect(await phase()).toBe('off');

  page.once('dialog', (d) => void d.accept());
  await zone.selectOption('Africa/Johannesburg');
  await expect(zone).toHaveValue('Africa/Johannesburg');
  await expect.poll(phase).toBe('show');

  // Give the controller back to the group the other tests use.
  await page.request.delete(`/api/groups/${group.id}`);
  await page.request.patch(`/api/groups/${groups[0].id}`, { data: { controllerIds: groups[0].controllerIds } });
  await page.request.patch('/api/settings', { data: { timezone: null } });
});

test('every tab fits a phone screen without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ['shows', 'controllers', 'activity', 'settings']) {
    await page.goto(`/#${tab}`);
    await expect(page.locator('main, .app, body').first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `#${tab} scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(0);
  }
});
