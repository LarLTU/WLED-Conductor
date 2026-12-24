// The main flows in a real browser, against two fake controllers (e2e/serve.ts):
// add controllers, build a show from a WLED playlist, run it, compare a preset,
// add a season with its own show times, and the phone layout.

import { expect, type Locator, type Page, type Route, type WebSocketRoute, test } from '@playwright/test';

const TREE = 'http://127.0.0.1:9301';
const GARAGE = 'http://127.0.0.1:9302';

test.describe.configure({ mode: 'serial' });

/** What a fake controller is showing now. */
async function stateOf(page: Page, base: string): Promise<{ on: boolean; ps: number }> {
  return (await page.request.get(`${base}/json/state`)).json();
}

const card = (page: Page, heading: string) => page.locator('.card', { has: page.getByRole('heading', { name: heading, exact: true }) });

test('the build makes compressed files, and the app sends them', async ({ page }) => {
  const sent = new Map<string, string | undefined>();
  page.on('response', (r) => sent.set(new URL(r.url()).pathname, r.headers()['content-encoding']));
  await page.goto('/');
  await expect(page.locator('main')).toBeVisible();
  const assets = [...sent].filter(([url]) => url === '/' || url.startsWith('/assets/'));
  expect(assets.length).toBeGreaterThanOrEqual(3); // the page, the script and the styles
  for (const [url, encoding] of assets) expect(['gzip', 'br'], url).toContain(encoding);
});

test('only a site in ALLOWED_FRAMES can show the app inside its own page', async ({ page, baseURL }) => {
  // The same page of a fake controller, opened by a name that is in the list (e2e/serve.ts) and by one that isn't.
  const showIn = async (site: string) => {
    await page.goto(`${site}/json/info`);
    await page.evaluate((app) => {
      const frame = document.createElement('iframe');
      frame.src = app;
      document.body.append(frame);
    }, baseURL!);
  };
  const app = page.frameLocator('iframe').getByRole('navigation');
  const refused = page.waitForEvent('console', (m) => m.text().includes('frame-ancestors'));
  await showIn('http://127.0.0.1:9301');
  await refused;
  await expect(app).toHaveCount(0);
  await showIn('http://localhost:9301');
  await expect(app).toBeVisible();
});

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
  // The checklist knows the controllers are there, and leads to the next thing to do.
  const setup = page.locator('.setup');
  await expect(setup).toContainText('1 of 5 done');
  await setup.getByRole('button', { name: 'New show group' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Yard');
  await page.getByRole('button', { name: 'Create' }).click();

  await expect(setup).toContainText('Finish setting up Yard');
  await setup.getByRole('button', { name: 'Choose controllers' }).click();
  const members = page.getByRole('dialog');
  await members.getByRole('checkbox').nth(0).check();
  await members.getByRole('checkbox').nth(1).check();
  await members.getByRole('button', { name: 'Save' }).click();
  await expect(members).toBeHidden();

  await setup.getByRole('button', { name: 'Go to the steps' }).click();
  await expect(page.locator('#steps')).toBeFocused();
  await page.getByRole('button', { name: 'Import WLED playlist…' }).click();
  await expect(page.getByRole('dialog').getByRole('combobox')).toContainText('Christmas Show');
  await page.getByRole('dialog').getByRole('button', { name: 'Import' }).click();
  await expect(page.locator('table.steps tbody tr')).toHaveCount(7);

  const schedule = card(page, 'Schedule');
  await expect(setup.getByRole('button', { name: 'Open Settings' })).toBeVisible();
  await schedule.getByRole('radio', { name: 'Manual' }).click();
  await schedule.getByRole('button', { name: 'Save' }).click();
  await expect(schedule.getByRole('button', { name: 'Save' })).toBeHidden();

  await expect(page.locator('.phase')).toHaveText('Off');
  // A show started by hand needs no location, so only turning it on is left.
  await expect(setup).toContainText('3 of 4 done');
  // Not over the head of an edit that isn't saved yet.
  await schedule.getByRole('radio', { name: 'Always' }).click();
  await setup.getByRole('button', { name: 'Turn it on' }).click();
  await expect(page.getByText('Save your changes to the schedule first.')).toBeVisible();
  await schedule.getByRole('button', { name: 'Discard' }).click();
  await setup.getByRole('button', { name: 'Turn it on' }).click();
  await expect(setup).toBeHidden();
  await expect(page.locator('.phase')).toContainText('Stopped');
  await page.getByRole('button', { name: 'Start show now' }).click();
  await expect(page.locator('.phase')).toContainText('Running');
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
  await expect(page.locator('.phase')).toContainText('Paused');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('.phase')).toContainText('Running');
  await page.getByRole('button', { name: /Stop/ }).click();
  await expect(page.locator('.phase')).toContainText('Stopped');
  await expect.poll(async () => (await stateOf(page, TREE)).on).toBe(false);
  await expect.poll(async () => (await stateOf(page, GARAGE)).on).toBe(false);
});

test('lights off from a pause turns both controllers off and keeps the group stopped', async ({ page }) => {
  await page.goto('/#shows');
  await page.getByRole('button', { name: /Start show now/ }).click();
  await expect(page.locator('.phase')).toContainText('Running');
  await page.getByRole('button', { name: /Pause/ }).click();
  await page.getByRole('button', { name: /Lights off/ }).click();
  await expect(page.locator('.now-playing')).toHaveText('Lights off');
  await expect(page.locator('.hero .muted').first()).toContainText('The lights stay off until you start the show or press Resume');
  await expect.poll(async () => (await stateOf(page, TREE)).on).toBe(false);
  await expect.poll(async () => (await stateOf(page, GARAGE)).on).toBe(false);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('.phase')).toContainText('Stopped');
});

test('a show that can\'t start says why, and Stop during show hours says Stopped', async ({ page }) => {
  await page.goto('/#shows');
  const schedule = card(page, 'Schedule');
  const pick = async (mode: string) => {
    await schedule.getByRole('radio', { name: mode }).click();
    await schedule.getByRole('button', { name: 'Save' }).click();
    await expect(schedule.getByRole('button', { name: 'Save' })).toBeHidden();
  };
  // No location is set, so there is no sunset to start at.
  await pick('Sunset');
  await expect(page.locator('.phase')).toContainText("Can't start yet");
  await expect(page.locator('.hero').getByRole('link', { name: 'Open Settings' })).toHaveAttribute('href', '#settings');

  await pick('Always');
  await expect(page.locator('.phase')).toContainText('Running');
  await page.getByRole('button', { name: /Stop/ }).click();
  await expect(page.locator('.phase')).toContainText('Stopped');
  await expect(page.locator('.now-playing')).toHaveText('Lights off');
  await expect(page.getByRole('button', { name: /Start show now/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Lights off/ })).toBeHidden();
  await expect.poll(async () => (await stateOf(page, TREE)).on).toBe(false);

  await pick('Manual');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('.now-playing')).toHaveText('Starts when you press Start');
});

test('sunset times are set in words, and saved as minutes from sunset and sunrise', async ({ page }) => {
  await page.goto('/#shows');
  const schedule = card(page, 'Schedule');
  await schedule.getByRole('radio', { name: 'Sunset' }).click();
  const start = schedule.getByRole('group', { name: 'Start time' });
  const stop = schedule.getByRole('group', { name: 'Stop time' });
  await start.getByRole('combobox').selectOption('before');
  await start.getByRole('spinbutton').fill('1');
  await expect(start.locator('option:checked')).toHaveText('minute before sunset');
  // From "at sunrise", choosing before or after starts at 15 minutes.
  await stop.getByRole('combobox').selectOption('at');
  await expect(stop.getByRole('spinbutton')).toBeHidden();
  await stop.getByRole('combobox').selectOption('after');
  await expect(stop.getByRole('spinbutton')).toHaveValue('15');
  await stop.getByRole('combobox').selectOption('before');
  await expect(schedule.getByText('Re-sync a controller')).toBeHidden();
  await schedule.getByText('Advanced').click();
  await expect(schedule.getByText('Re-sync a controller')).toBeVisible();

  const saved = async () => {
    await schedule.getByRole('button', { name: 'Save' }).click();
    await expect(schedule.getByRole('button', { name: 'Save' })).toBeHidden();
    const s = (await (await page.request.get('/api/snapshot')).json()).groups[0].schedule;
    return [s.mode, s.startOffsetMin, s.stopOffsetMin];
  };
  expect(await saved()).toEqual(['sun', -1, -15]);
  // Typed the old way: a minus sign means before, and 0 means at sunset.
  await start.getByRole('combobox').selectOption('after');
  await start.getByRole('spinbutton').fill('-20');
  await expect(start.locator('option:checked')).toHaveText('minutes before sunset');
  expect(await saved()).toEqual(['sun', -20, -15]);
  await start.getByRole('spinbutton').fill('0');
  await expect(start.locator('option:checked')).toHaveText('At sunset');
  await start.getByRole('combobox').selectOption('at');
  await expect(start.getByRole('spinbutton')).toBeHidden();
  await stop.getByRole('combobox').selectOption('at');
  await schedule.getByRole('radio', { name: 'Manual' }).click();
  expect(await saved()).toEqual(['manual', 0, 0]);
});

test('the setup list can be hidden, and a finished group turned off does not get it back', async ({ page }) => {
  const made = await (await page.request.post('/api/groups', { data: { name: 'Porch' } })).json();
  await page.goto('/#shows');
  await page.getByRole('button', { name: 'Porch' }).click();
  await expect(page.locator('.setup')).toContainText('Finish setting up Porch');
  await page.locator('.setup').getByRole('button', { name: 'Hide' }).click();
  await expect(page.locator('.setup')).toBeHidden();
  await page.reload();
  await expect(page.locator('.now-playing')).toBeVisible();
  await expect(page.locator('.setup')).toBeHidden();
  await page.request.delete(`/api/groups/${made.id}`);

  await page.getByRole('button', { name: 'Yard' }).click();
  await page.getByText('Conductor on').click();
  await expect(page.locator('.phase')).toHaveText('Off');
  await expect(page.locator('.setup')).toBeHidden();
  await page.getByText('Conductor off').click();
  await expect(page.locator('.phase')).toContainText('Stopped');
});

test('an edit made while a save is finishing is kept', async ({ page }) => {
  await page.goto('/#shows');
  // Each save waits at two points, as on a slow connection: before it reaches the app, and before its answer comes back.
  const saves: { forward: () => void; answer: () => void }[] = [];
  await page.route('**/api/groups/*', async (route) => {
    const gate = () => {
      let open = () => {};
      const passed = new Promise<void>((r) => (open = r));
      return { open, passed };
    };
    const there = gate();
    const back = gate();
    saves.push({ forward: there.open, answer: back.open });
    await there.passed;
    const response = await route.fetch();
    await back.passed;
    await route.fulfill({ response });
  });
  const press = async (button: Locator) => {
    const n = saves.length;
    await button.click();
    await expect.poll(() => saves.length).toBe(n + 1);
    return saves[n];
  };
  const group = async () => (await (await page.request.get('/api/snapshot')).json()).groups[0];
  // One more live update, which is what used to overwrite the edit. (These requests don't go through the page.)
  const rename = async (name: string) => {
    await page.request.patch(`/api/groups/${(await group()).id}`, { data: { name } });
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible();
  };

  const schedule = card(page, 'Schedule');
  const save = schedule.getByRole('button', { name: 'Save' });
  const mode = (name: string) => schedule.getByRole('radio', { name });

  // Changed again after the live update, before the answer.
  await mode('Always').click();
  let sent = await press(save);
  sent.forward();
  await expect(page.locator('.phase')).toContainText('Running');
  await mode('Manual').click();
  sent.answer();
  await expect(page.getByText('Schedule saved')).toBeVisible();
  await rename('Yard A');
  await expect(mode('Manual')).toHaveAttribute('aria-checked', 'true');

  // Changed back to the old value before the live update.
  sent = await press(save);
  await mode('Always').click();
  sent.forward();
  sent.answer();
  await expect(page.locator('.phase')).toContainText('Stopped');
  await rename('Yard');
  await expect(mode('Always')).toHaveAttribute('aria-checked', 'true');
  await expect(save).toBeEnabled();
  await schedule.getByRole('button', { name: 'Discard' }).click();
  await expect(mode('Manual')).toHaveAttribute('aria-checked', 'true');
  await expect(save).toBeHidden();

  // The same for steps, with a new one that keeps its id through both saves.
  const steps = card(page, 'Show steps');
  const saveShow = steps.getByRole('button', { name: 'Save show' });
  const before = (await group()).steps;
  await steps.getByRole('button', { name: 'Add step' }).click();
  sent = await press(saveShow);
  const last = steps.getByLabel('Duration (m:ss)').last();
  await last.fill('0:41');
  sent.forward();
  sent.answer();
  await expect(page.getByText('Show saved')).toBeVisible();
  await rename('Yard A');
  await expect(last).toHaveValue('0:41');
  const id = (await group()).steps.at(-1).id;
  sent = await press(saveShow);
  sent.forward();
  sent.answer();
  await expect(saveShow).toBeHidden();
  const after = (await group()).steps;
  expect(after).toHaveLength(before.length + 1);
  expect(after.at(-1)).toMatchObject({ id, duration: 41 });

  await page.unrouteAll();
  await page.request.patch(`/api/groups/${(await group()).id}`, { data: { name: 'Yard', steps: before } });
  await expect(page.locator('table.steps tbody tr')).toHaveCount(before.length);
});

test('a dialog has a name, holds the keyboard, and gives it back', async ({ page }) => {
  await page.goto('/#controllers');
  const opener = page.getByRole('button', { name: 'Edit', exact: true }).first();
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: /^Edit / });
  await expect(dialog).toBeFocused();
  // Round in both directions, never onto the page behind it.
  const inside = () => dialog.evaluate((d) => d.contains(document.activeElement));
  const close = dialog.getByRole('button', { name: 'Close' });
  await page.keyboard.press('Shift+Tab');
  expect(await inside()).toBe(true);
  await expect(dialog).not.toBeFocused();
  await expect(close).not.toBeFocused();
  await page.keyboard.press('Tab');
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press('Tab');
    expect(await inside()).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();

  // Escape works from the moment the dialog has the keyboard.
  const wasOpen = await opener.evaluate(
    (b) =>
      new Promise<boolean>((done) => {
        const opened = (e: FocusEvent) => {
          const d = e.target as HTMLElement;
          if (d.getAttribute('role') !== 'dialog') return;
          removeEventListener('focusin', opened);
          queueMicrotask(() => {
            d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            done(d.isConnected);
          });
        };
        addEventListener('focusin', opened);
        (b as HTMLElement).click();
      }),
  );
  expect(wasOpen).toBe(true);
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();

  // When the button is gone by then, the keyboard stays near where it was.
  await opener.press('Enter');
  await expect(dialog).toBeFocused();
  await opener.evaluate((b) => b.remove());
  await page.keyboard.press('Escape');
  await expect(page.locator('.card:focus')).toHaveCount(1);
  await page.reload();

  // One with a field to fill in starts there.
  await page.getByRole('button', { name: '+ Add controller' }).click();
  await expect(page.getByRole('dialog', { name: 'Add a controller' }).getByPlaceholder('192.168.1.50')).toBeFocused();
  await page.keyboard.press('Escape');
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
  // Save is also disabled while it is saving; this button only works once the save is done and the page has heard back.
  const settled = () => expect(alerts.getByRole('button', { name: 'Send a test alert' })).toBeEnabled();

  await alerts.getByRole('radio', { name: 'Telegram' }).click();
  await token.fill(TOKENS[0]);
  await alerts.getByRole('textbox', { name: 'Chat ID' }).fill('42');
  await save.click();
  await settled();
  await expect(token).toHaveValue('********');
  await expect(save).toBeDisabled();
  expect((await saved()).url).toContain(TOKENS[0]);

  await page.reload();
  await expect(token).toHaveValue('********');
  await expect(alerts.getByText("doesn't look like a bot token")).toBeHidden();
  await expect(alerts.getByRole('button', { name: 'Find chat ID' })).toBeEnabled();
  await alerts.getByRole('textbox', { name: 'Chat ID' }).fill('43');
  await save.click();
  await settled();
  expect(await saved()).toMatchObject({ chatId: '43', url: expect.stringContaining(TOKENS[0]) });

  // A bot and its chat belong together: when they change elsewhere, a chat picked here for the old bot goes.
  const chat = alerts.getByRole('textbox', { name: 'Chat ID' });
  await chat.fill('99');
  await expect(save).toBeEnabled();
  await page.request.patch('/api/settings', { data: { alerts: { ...(await saved()), chatId: '44' } } });
  await expect(chat).toHaveValue('44');
  await expect(save).toBeDisabled();

  await token.click();
  await page.keyboard.type(TOKENS[1]);
  await save.click();
  await settled();
  await expect(token).toHaveValue('********');
  expect((await saved()).url).toContain(TOKENS[1]);

  await token.fill('');
  await save.click();
  await expect.poll(async () => (await saved()).url).toBeNull();
  await expect(save).toBeDisabled();
});

test('settings are locked while they are saved, and follow changes made elsewhere', async ({ page }) => {
  const saved = async () => (await (await page.request.get('/api/export')).json()).settings;
  const elsewhere = (data: object) => page.request.patch('/api/settings', { data });
  const before = await saved();
  let live = ''; // the last live update
  page.on('websocket', (ws) => ws.on('framereceived', (f) => void (live = String(f.payload))));
  await page.goto('/#settings');
  // Each save waits here until it is let through.
  const held: Route[] = [];
  await page.route('**/api/settings', (r) => void held.push(r));
  /** Save, check that `field` can't be changed until the answer is here, and return the held request. */
  const hold = async (save: Locator, field: Locator) => {
    await save.click();
    await expect.poll(() => held.length).toBe(1);
    await expect(field).toBeDisabled();
    return held.pop()!;
  };

  const energy = card(page, 'Energy use');
  const price = energy.getByRole('textbox', { name: 'Price per kWh' });
  // The cards under Advanced are folded, and say when something in them isn't saved.
  await expect(price).toBeHidden();
  await energy.getByRole('heading').click();
  await price.fill('0.2');
  await expect(energy.getByText('Not saved')).toBeVisible();
  const savePrice = energy.getByRole('button', { name: 'Save' });
  let request = await hold(savePrice, price);
  // It is saved, and the currency changed elsewhere, before the answer is here: the newer one counts.
  const response = await request.fetch();
  await elsewhere({ energy: { price: 0.2, currency: 'EUR' } });
  await page.waitForTimeout(500); // for the live updates
  await request.fulfill({ response });
  await expect(energy.getByText('0.2 EUR per kWh')).toBeVisible();
  await expect(energy.getByRole('textbox', { name: 'Currency' })).toHaveValue('EUR');
  await expect(savePrice).toBeDisabled();

  // A save that fails keeps what was typed.
  await price.fill('0.4');
  request = await hold(savePrice, price);
  await request.abort();
  await expect(price).toBeEnabled();
  await expect(price).toHaveValue('0.4');
  await expect(savePrice).toBeEnabled();
  // An edit right after a save isn't overwritten by the live update.
  request = await hold(savePrice, price);
  await request.continue();
  await expect(price).toBeEnabled();
  await price.fill('0.5');
  await expect(energy.getByText('Not saved')).toBeVisible();
  await expect.poll(async () => (await saved()).energy.price).toBe(0.4);
  await page.waitForTimeout(1500); // the live update, and the second a card waits after a save before it takes a change over
  await expect(price).toHaveValue('0.5');
  await expect(energy.getByText('Not saved')).toBeVisible();

  // A change made elsewhere right after a save isn't saved over, though the card doesn't show it yet.
  request = await hold(savePrice, price);
  await request.continue();
  await expect(price).toBeEnabled();
  await price.fill('0.6');
  await elsewhere({ energy: { price: 0.7, currency: 'USD' } });
  await expect.poll(() => live, { intervals: [20] }).toContain('"price":0.7');
  await savePrice.dispatchEvent('click'); // not click(), which would wait if the card already took the change over
  await expect(page.getByText('Your unsaved changes to the energy price were replaced')).toBeVisible();
  await expect(price).toHaveValue('0.7');
  expect(held).toHaveLength(0);
  expect((await saved()).energy.price).toBe(0.7);

  // Without edits nothing was replaced, also when only a field that isn't shown changed.
  const alerts = card(page, 'Alerts');
  const minutes = alerts.getByRole('spinbutton');
  const a = { ...before.alerts, format: 'ntfy', url: null, chatId: '' };
  await elsewhere({ alerts: a });
  await expect(alerts.getByRole('radio', { name: 'ntfy' })).toBeChecked();
  await minutes.fill('15');
  await elsewhere({ alerts: { ...a, afterMinutes: 10 } });
  await expect(page.getByText('Your unsaved changes to the alerts were replaced')).toBeVisible();
  await expect(minutes).toHaveValue('10'); // also with the keyboard in it, which stays there
  await expect(minutes).toBeFocused();
  await expect(page.getByText('Your unsaved changes to the alerts were replaced')).toBeHidden();
  await elsewhere({ alerts: { ...a, chatId: '44' } });
  await expect(minutes).toHaveValue(String(a.afterMinutes));
  await expect(page.getByText('Your unsaved changes to the alerts were replaced')).toBeHidden();

  // Locked from the check whether a show would start.
  const where = card(page, 'Location');
  const lat = where.getByRole('textbox', { name: 'Latitude' });
  await lat.fill('10');
  await where.getByRole('textbox', { name: 'Longitude' }).fill('20');
  let check: Route | undefined;
  await page.route('**/api/settings/check', (r) => void (check = r));
  await where.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => !!check).toBe(true);
  await expect(lat).toBeDisabled();
  await check!.continue();
  await expect.poll(() => held.length).toBe(1);
  await held.pop()!.continue();
  await expect(lat).toBeEnabled();
  await expect(where.getByRole('button', { name: 'Save' })).toBeDisabled();
  await expect(lat).toHaveValue('10');

  const mqtt = card(page, 'Home Assistant / MQTT');
  const field = (name: string) => mqtt.getByRole('textbox', { name });
  const saveMqtt = mqtt.getByRole('button', { name: 'Save' });
  await mqtt.getByRole('heading').click();
  await field('Broker address').fill('mqtt://127.0.0.1:1');
  await field('User name').fill('lights');
  // Another password looks the same once saved, and then nothing is left to save.
  for (const password of ['first', 'second']) {
    await field('Password').fill(password);
    await (await hold(saveMqtt, field('Password'))).continue();
    await expect(field('Password')).toHaveValue('********');
    await expect(saveMqtt).toBeDisabled();
    expect((await saved()).mqtt.password).toBe(password);
  }
  await expect(mqtt.getByText('Not connected')).toBeVisible();
  // The saved password isn't sent to another broker: it has to be entered again, or cleared.
  const again = mqtt.getByText('The saved password isn’t sent to a new broker address');
  await field('Broker address').fill('mqtt://127.0.0.1:3');
  await expect(again).toBeVisible();
  await expect(saveMqtt).toBeDisabled();
  await field('Password').fill('');
  await expect(again).toBeHidden();
  await expect(saveMqtt).toBeEnabled();
  await field('Password').fill('for the new one');
  // Not for a moment after the save either, before the live update comes in.
  await page.evaluate(() => {
    const w = window as Window & { sawAgain?: boolean };
    w.sawAgain = false;
    new MutationObserver(() => (w.sawAgain ||= document.body.innerText.includes('sent to a new broker address'))).observe(document.body, { childList: true, subtree: true, attributes: true });
  });
  await (await hold(saveMqtt, field('Password'))).continue();
  await expect(field('Password')).toHaveValue('********');
  await expect(saveMqtt).toBeDisabled();
  expect(await page.evaluate(() => (window as Window & { sawAgain?: boolean }).sawAgain)).toBe(false);
  expect((await saved()).mqtt).toMatchObject({ url: 'mqtt://127.0.0.1:3', password: 'for the new one' });
  // Another field on the same broker needs no password.
  await field('Topic prefix').fill('yard');
  await expect(again).toBeHidden();
  await (await hold(saveMqtt, field('Topic prefix'))).continue();
  await expect(saveMqtt).toBeDisabled();
  expect((await saved()).mqtt).toMatchObject({ prefix: 'yard', password: 'for the new one' });
  // Turned off and on again.
  await field('Broker address').fill('');
  await (await hold(saveMqtt, field('Broker address'))).continue();
  await expect(field('Broker address')).toBeEnabled();
  await field('Broker address').fill('mqtt://127.0.0.1:3');
  await expect(mqtt.getByText('To turn MQTT back on, enter the password again')).toBeVisible();
  await expect(saveMqtt).toBeDisabled();
  await field('Password').fill('typed again');
  await (await hold(saveMqtt, field('Password'))).continue();
  await expect(field('Password')).toHaveValue('********');
  expect((await saved()).mqtt.password).toBe('typed again');
  // Changed elsewhere: a password typed for one broker never goes to another, and the page says it was replaced.
  await field('Password').fill('third');
  await elsewhere({ mqtt: { ...(await saved()).mqtt, url: 'mqtt://127.0.0.1:2' } });
  await expect(page.getByText('Your unsaved changes to the MQTT settings were replaced')).toBeVisible();
  await expect(field('Broker address')).toHaveValue('mqtt://127.0.0.1:2');
  await expect(field('Password')).toHaveValue('********');
  await expect(saveMqtt).toBeDisabled();

  await page.unrouteAll();
  const { latitude, longitude, mqtt: m, energy: e } = before;
  await elsewhere({ latitude, longitude, mqtt: m, energy: e, alerts: before.alerts });
});

test('leaving with unsaved changes asks first', async ({ page }) => {
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', (d) => {
    asked.push(d.message());
    void (answer ? d.accept() : d.dismiss());
  });
  const tab = (name: string) => page.getByRole('navigation').getByRole('button', { name });
  const lat = page.getByRole('textbox', { name: 'Latitude' });

  await page.goto('/#shows');
  await expect(card(page, 'Schedule')).toBeVisible();
  await tab('Settings').click();
  await expect(lat).toBeVisible();
  expect(asked, 'nothing is unsaved yet').toEqual([]);

  // Declined: the page, the edit and the address all stay.
  await lat.fill('40.71');
  await tab('Shows').click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toContain('the location');
  await expect(lat).toHaveValue('40.71');
  await expect(page).toHaveURL(/#settings$/);
  await page.evaluate(() => history.back());
  await expect.poll(() => asked.length).toBe(2);
  await expect(page).toHaveURL(/#settings$/);
  await expect(lat).toHaveValue('40.71');

  // Accepted: asked once, then gone. Back still leads to the page before, as staying didn't rewrite the history.
  answer = true;
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/#shows$/);
  const schedule = card(page, 'Schedule');
  await expect(schedule).toBeVisible();
  expect(asked.length).toBe(3);
  await tab('Settings').click();
  await expect(lat).toHaveValue('');
  expect(asked.length).toBe(3);

  // A link in the page asks once too.
  await tab('Shows').click();
  await schedule.getByRole('radio', { name: 'Sunset → sunrise' }).click();
  answer = false;
  await schedule.getByRole('link', { name: 'Settings' }).click();
  await expect.poll(() => asked.length).toBe(4);
  expect(asked[3]).toContain('the schedule');
  await expect(page).toHaveURL(/#shows$/);

  // Undoing the change by hand, or picking what is already picked, leaves nothing to lose.
  await schedule.getByRole('radio', { name: 'Manual' }).click();
  await schedule.getByRole('radio', { name: 'Manual' }).click();
  await expect(schedule.getByRole('button', { name: 'Save' })).toBeHidden();
  await page.getByRole('button', { name: '+ Season' }).click();
  await page.evaluate(() => (location.hash = 'activity'));
  await expect(page).toHaveURL(/#activity$/);
  await page.evaluate(() => history.back());
  await expect(schedule).toBeVisible();
  expect(asked.length, 'an untouched dialog does not ask').toBe(4);

  // Forward asks too, and staying goes back to where it was.
  await schedule.getByRole('radio', { name: 'Always' }).click();
  await page.evaluate(() => history.forward());
  await expect.poll(() => asked.length).toBe(5);
  await expect(page).toHaveURL(/#shows$/);

  // So does a dialog with something filled in.
  await page.getByRole('button', { name: '+ Season' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Easter');
  await page.evaluate(() => (location.hash = 'activity'));
  await expect.poll(() => asked.length).toBe(6);
  expect(asked[5]).toContain('the schedule and the season');
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('Easter');
  await expect(page).toHaveURL(/#shows$/);

  // Closing the dialog asks about the dialog only: with Escape, the X, or a click outside.
  const outside = () => page.mouse.click(5, 5);
  for (const close of [() => page.keyboard.press('Escape'), () => dialog.getByRole('button', { name: 'Close' }).click(), outside]) {
    const before = asked.length;
    await close();
    await expect.poll(() => asked.length).toBe(before + 1);
    expect(asked[before]).toBe('Your changes to the season are not saved. Close and lose them?');
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('Easter');
  }
  answer = true;
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  // Cancel means it, and without changes there is nothing to ask.
  await page.getByRole('button', { name: '+ Season' }).click();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Easter');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: '+ Season' }).click();
  // Selecting text and letting go of the mouse outside isn't a click outside.
  const box = (await dialog.getByRole('textbox', { name: 'Name' }).boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await page.mouse.down();
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await page.mouse.up();
  await expect(dialog).toBeVisible();
  await outside();
  await expect(dialog).toBeHidden();
  expect(asked.length).toBe(10);
  asked.length = 6;
  answer = false;
  // While it is saving, Escape neither closes it nor says that the changes are not saved.
  await page.getByRole('button', { name: '+ Season' }).click();
  await dialog.getByRole('textbox', { name: 'Name' }).fill('Easter');
  let save: Route | undefined;
  await page.route('**/api/groups/*', (r) => void (save = r));
  await dialog.getByRole('button', { name: 'Add season' }).click();
  await expect.poll(() => !!save).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await save!.abort();
  await page.unroute('**/api/groups/*');
  await expect(dialog.getByRole('button', { name: 'Add season' })).toBeEnabled();
  expect(asked.length).toBe(6);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // And another group, or reloading the page (the browser asks that one itself).
  const other = await (await page.request.post('/api/groups', { data: { name: 'Roof' } })).json();
  await page.getByRole('button', { name: 'Roof' }).click();
  await expect.poll(() => asked.length).toBe(7);
  await expect(schedule.getByRole('radio', { name: 'Always' })).toBeChecked();
  await page.evaluate(() => location.reload());
  await expect.poll(() => asked.length).toBe(8);
  await expect(schedule.getByRole('radio', { name: 'Always' })).toBeChecked();
  await page.request.delete(`/api/groups/${other.id}`);

  // Discarded or saved changes don't ask, also when the server saves something else than was typed.
  await schedule.getByRole('button', { name: 'Discard' }).click();
  await tab('Settings').click();
  const energy = card(page, 'Energy use');
  await energy.getByRole('heading').click(); // it is folded
  await energy.getByRole('textbox', { name: 'Currency' }).fill('');
  await energy.getByRole('button', { name: 'Save' }).click();
  await expect(energy.getByRole('textbox', { name: 'Currency' })).toHaveValue('USD');
  await tab('Activity').click();
  await expect(page).toHaveURL(/#activity$/);
  expect(asked.length).toBe(8);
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

test('the Activity page can show only the problems', async ({ page }) => {
  // A request under an unknown name is refused, which the log warns about.
  const refuse = (host: string) => page.request.get('/api/health', { headers: { host } });
  await refuse('one.example.com');
  await page.goto('/#activity');
  const log = card(page, 'Activity');
  await expect(log.locator('.log-row').first()).toBeVisible();
  await expect(log.locator('.log-row.info').first()).toBeVisible();

  await log.getByRole('radio', { name: 'Problems only' }).click();
  await expect(log.locator('.log-row', { hasText: 'one.example.com' })).toBeVisible();
  await expect(log.locator('.log-row.info')).toHaveCount(0);
  // A new problem shows up on its own, at the top.
  await refuse('two.example.com');
  await expect(log.locator('.log-row').first()).toContainText('two.example.com');

  // Problems that have left the full list are still there.
  for (let i = 0; i < 80; i++) {
    const g = await (await page.request.post('/api/groups', { data: { name: `Filler ${i}` } })).json();
    await page.request.delete(`/api/groups/${g.id}`);
  }
  await log.getByRole('radio', { name: 'Everything' }).click();
  await expect(log.locator('.log-row').first()).toContainText('Deleted group Filler 79');
  await expect(log.locator('.log-row', { hasText: 'example.com' })).toHaveCount(0);
  await log.getByRole('radio', { name: 'Problems only' }).click();
  await expect(log.locator('.log-row', { hasText: 'one.example.com' })).toBeVisible();

  // On a slow connection it says it is loading, and an answer counts also when a newer problem has come in since.
  // Reload before holding requests, so that none of the page before is among them.
  await page.reload();
  const held: Route[] = [];
  await page.route('**/api/log/problems', (r) => void held.push(r));
  await log.getByRole('radio', { name: 'Problems only' }).click();
  await expect(log.getByText('Loading…')).toBeVisible();
  await expect.poll(() => held.length).toBe(1);
  await refuse('slow.example.com');
  await expect.poll(() => held.length).toBe(2);
  await held[0].continue();
  await expect(log.locator('.log-row', { hasText: 'one.example.com' })).toBeVisible();
  await expect(log.locator('.log-row').first()).toContainText('slow.example.com');
  await held[1].continue();
  await page.unroute('**/api/log/problems');

  // When the older ones can't be loaded it says so, and still shows what the page has.
  await page.route('**/api/log/problems', (r) => r.abort());
  await refuse('three.example.com');
  await expect(log.locator('.log-row').first()).toContainText('three.example.com');
  await expect(log.getByText("Couldn't load the older problems.")).toBeVisible();
  await page.unroute('**/api/log/problems');
  await log.getByRole('button', { name: 'Try again' }).click();
  await expect(log.getByText("Couldn't load the older problems.")).toBeHidden();

  // When the connection was lost, it tries again by itself once it is back.
  const live: WebSocketRoute[] = [];
  await page.routeWebSocket('**/api/live', (ws) => {
    ws.connectToServer();
    live.push(ws);
  });
  await page.reload();
  await expect.poll(() => live.length).toBe(1);
  await page.route('**/api/log/problems', (r) => r.abort());
  await log.getByRole('radio', { name: 'Problems only' }).click();
  await expect(log.getByText("Couldn't load the older problems.")).toBeVisible();
  await page.unroute('**/api/log/problems');
  await live[0].close();
  await expect(log.getByText("Couldn't load the older problems.")).toBeHidden();
  await expect(log.locator('.log-row', { hasText: 'one.example.com' })).toBeVisible();

  await log.getByRole('radio', { name: 'Everything' }).click();
  await expect(log.locator('.log-row.info').first()).toBeVisible();
});

test('every tab fits a phone screen without sideways scrolling', async ({ page }) => {
  // A group that isn't set up, for the setup list, with a name that can't wrap between words.
  const made = await (await page.request.post('/api/groups', { data: { name: 'Frontyardandroofline'.repeat(3) } })).json();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#shows');
  await page.getByRole('button', { name: made.name }).click();
  await expect(page.locator('.setup').getByRole('button', { name: 'Hide' })).toBeInViewport({ ratio: 1 });
  for (const tab of ['shows', 'controllers', 'activity', 'settings']) {
    await page.goto(`/#${tab}`);
    await expect(page.locator('main, .app, body').first()).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, `#${tab} scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(0);
  }
  await page.request.delete(`/api/groups/${made.id}`);
});
