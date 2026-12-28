/** The steps the sealed browser tests share: through the sign-in pages and into NalamDesk. */
import { expect, Page } from '@playwright/test';

export const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();
export const status = (page: Page) => page.locator('#status');

export async function arrived(page: Page) {
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
}

/** Signed in to NalamDesk's own screens. */
export async function inside(page: Page) {
    await page.waitForURL(/\/screens\//);
    await expect(page.locator('a[href="#/dashboard"]').first()).toBeAttached();
}

export async function signInToScreens(page: Page, username: string, password: string) {
    await page.waitForURL(/\/screens\//);
    await page.locator('#username').fill(username);
    await page.locator('#password').fill(password);
    await press(page, 'Login');
    await inside(page);
}

async function useCode(page: Page, code: string) {
    await press(page, 'Use a recovery code');
    await page.locator('#entered-code').fill(code);
    await page.locator('#accept-code').check();
    await press(page, 'Continue');
}

/** From the sign-in page to the organisation's recovery codes, which are returned. */
export async function setUp(page: Page, invite: string, username: string, password: string) {
    await arrived(page);
    await useCode(page, invite);
    await page.locator('#organisation-name').fill('Test Organisation');
    await page.locator('#admin-name').fill('Dr. Test');
    await page.locator('#admin-username').fill(username);
    await page.locator('#admin-password').fill(password);
    await press(page, 'Create organisation');
    const shown = page.locator('#recovery-codes li');
    await expect(shown).toHaveCount(5);
    await expect(page.locator('#your-organisation')).toHaveText(/^\d{12}$/);
    return { codes: await shown.allTextContents(), organisation: (await page.locator('#your-organisation').textContent())! };
}

/** The same from the link in the approval email, which gives the names. */
export async function setUpByLink(page: Page, origin: string, invite: string, username: string, password: string) {
    await page.goto(`${origin}/app.html?invite=${encodeURIComponent(invite)}#organisation=Link%20Clinic&name=Dr.%20Link`);
    await expect(page.locator('#organisation-name')).toHaveValue('Link Clinic');
    await expect(page.locator('#admin-name')).toHaveValue('Dr. Link');
    await page.locator('#admin-username').fill(username);
    await page.locator('#admin-password').fill(password);
    await page.locator('#setup .by-link input').check();
    await press(page, 'Create organisation');
    await expect(page.locator('#recovery-codes li')).toHaveCount(5);
}

/** Sets an organisation up and goes on into NalamDesk, signed in as its administrator. */
export async function setUpAndEnter(page: Page, invite: string, username: string, password: string) {
    const made = await setUp(page, invite, username, password);
    await press(page, 'I have saved them');
    await inside(page);
    return made;
}

export async function recover(page: Page, code: string) {
    await arrived(page);
    await useCode(page, code);
}

export async function openSettings(page: Page, tab: string) {
    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.getByRole('button', { name: tab, exact: true }).click();
}

/** A new device asks, the administrator compares the numbers and allows it, and it is signed in. */
export async function letIn(page: Page, admin: Page, who: { organisation: string; username: string; password: string }, name: string) {
    await arrived(page);
    await page.locator('#organisation').fill(who.organisation);
    await page.locator('#username').fill(who.username);
    await page.locator('#password').fill(who.password);
    await page.locator('#accept-sign-in').check();
    await press(page, 'Sign in');
    await openSettings(admin, 'Devices');
    await admin.getByTestId('waiting-device').getByRole('button', { name: 'Check it', exact: true }).click();
    const dialog = admin.getByTestId('allow-device');
    const number = dialog.getByTestId('join-number');
    await expect(number).toHaveText(/^\d{4} \d{4}$/);
    await expect(page.getByTestId('join-number')).toHaveText((await number.textContent())!.trim());
    await dialog.getByLabel('Name this device').fill(name);
    await dialog.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(admin.getByTestId('sealed-device').filter({ hasText: name })).toBeVisible();
    await press(page, 'The numbers match');
    await page.waitForURL(/\/screens\//);
}

/** Opens `day`'s weekday for booking, under Online Booking's Hours tab. */
export async function openHours(page: Page, day: Date) {
    await page.getByRole('tab', { name: 'Hours', exact: true }).click();
    const weekday = day.toLocaleDateString('en-US', { weekday: 'long' });
    await page.getByRole('checkbox', { name: weekday, exact: true }).check();
    await press(page, 'Save hours');
    await expect(page.getByText('Patients see the new times now.')).toBeVisible();
}
