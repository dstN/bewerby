import { test, expect, type Page } from '@playwright/test';
import { makeSeedApplication, seedApplications } from './fixtures/seed.js';
import { PASSPHRASE, setUpEncryption } from './fixtures/vault.js';

/**
 * Pairing a device and live sync (#55): two browser contexts, a real WebRTC
 * data channel between them, signaling through /api/signal on the test
 * server. Chromium hides local addresses behind mDNS names by default, which
 * a headless browser cannot resolve; the channel would never open.
 */
test.use({ launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] } });

async function addApplication(page: Page, company: string) {
	await page.goto('/board');
	await page.getByRole('button', { name: 'Bewerbung hinzufügen' }).click();
	const modal = page.locator('dialog.modal-content');
	await modal.locator('#title').fill('Entwickler');
	await modal.locator('#company').fill(company);
	await modal.getByRole('button', { name: 'Speichern' }).click();
	await expect(modal).toBeHidden();
}

async function switchLiveOn(page: Page) {
	await page.goto('/backup');
	await page.getByLabel('Live-Abgleich, wenn mehrere Geräte gleichzeitig geöffnet sind').check();
}

test.describe('Devices connected directly', () => {
	test.setTimeout(180_000);

	test('a new device joins through the link, after the codes are compared, and edits then travel live', async ({
		page,
		browser
	}, testInfo) => {
		const laptop = page;
		laptop.on('dialog', (dialog) => dialog.accept());
		await setUpEncryption(laptop);
		await addApplication(laptop, 'Fabrikam AG');

		await laptop.goto('/backup');
		await laptop.getByRole('button', { name: 'Gerät hinzufügen' }).click();
		const unlock = laptop.getByRole('dialog', { name: 'Gerät hinzufügen: Passwort bestätigen' });
		await unlock.locator('#vault-secret').fill(PASSPHRASE);
		await unlock.getByRole('button', { name: 'Weiter' }).click();
		const pairDialog = laptop.getByRole('dialog', { name: 'Gerät hinzufügen', exact: true });
		const link = (await pairDialog.getByTestId('pair-link').textContent())!.trim();
		expect(link).toMatch(/\/pair#p=[0-9A-Z]{26}$/);

		const phoneContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
		const phone = await phoneContext.newPage();
		await addApplication(phone, 'Northwind GmbH');
		await phone.goto(link);
		// The link only fills the code in: nothing is joined until the person on this device says so.
		await expect(phone.getByTestId('pair-from-link')).toBeVisible();
		await expect(phone.getByTestId('pair-compare')).toBeHidden();
		await phone.getByRole('button', { name: 'Verbinden', exact: true }).click();

		// Both show the same six digits; only then does the laptop hand over the key.
		const onPhone = phone.getByTestId('pair-compare');
		const onLaptop = pairDialog.getByTestId('pair-compare');
		await expect(onPhone).toBeVisible({ timeout: 45_000 });
		await expect(onLaptop).toBeVisible();
		expect((await onPhone.textContent())!.replace(/\s/g, '')).toBe(
			(await onLaptop.textContent())!.replace(/\s/g, '')
		);
		await expect(phone).toHaveURL(/\/pair$/);
		await pairDialog.getByRole('button', { name: 'Ja, derselbe Code' }).click();

		// Scoped to the page: the live region announces the same sentence.
		await expect(
			phone
				.locator('#main-content')
				.getByText('Fertig. Dieses Gerät verwendet jetzt denselben Schlüssel')
		).toBeVisible({ timeout: 45_000 });
		await expect(pairDialog.getByText('Das Gerät ist verbunden.')).toBeVisible({ timeout: 45_000 });
		await phone.goto('/board');
		await expect(phone.locator('.card')).toHaveCount(2);
		await laptop.goto('/board');
		await expect(laptop.locator('.card')).toHaveCount(2);

		// Live: with both switched on, an edit on one appears on the other.
		await switchLiveOn(laptop);
		await switchLiveOn(phone);
		await expect(laptop.getByText('Live verbunden mit 1 Gerät(en).')).toBeVisible({
			timeout: 60_000
		});
		await phone.goto('/board');
		await expect(laptop.getByText('Live verbunden mit 1 Gerät(en).')).toBeVisible({
			timeout: 60_000
		});
		await laptop.goto('/board');
		const card = laptop.locator('.card', { hasText: 'Fabrikam AG' });
		await card.locator('.card-open-btn').click();
		const modal = laptop.locator('dialog.modal-content');
		await modal.locator('#title').fill('Senior Entwickler');
		await modal.getByRole('button', { name: 'Speichern' }).click();
		await expect(
			phone.locator('.card', { hasText: 'Fabrikam AG' }).locator('.card-title')
		).toHaveText('Senior Entwickler', { timeout: 60_000 });

		// The evening: the laptop is closed, and the phone changes something.
		await laptop.close();
		const northwind = phone.locator('.card', { hasText: 'Northwind GmbH' });
		await northwind.locator('.card-open-btn').click();
		const phoneModal = phone.locator('dialog.modal-content');
		await phoneModal.locator('#title').fill('Teamleitung');
		await phoneModal.getByRole('button', { name: 'Speichern' }).click();
		await expect(phoneModal).toBeHidden();

		// The morning: the laptop opens again while the phone is open, and
		// catches up by itself (no store in between).
		const morning = await page.context().newPage();
		await morning.goto('/board');
		await expect(
			morning.locator('.card', { hasText: 'Northwind GmbH' }).locator('.card-title')
		).toHaveText('Teamleitung', { timeout: 60_000 });

		await phoneContext.close();
	});

	test('a board bigger than one data channel message reaches the new device', async ({
		page,
		browser
	}, testInfo) => {
		// Forty cards with their job ads saved (#61) are well over the 256 KiB
		// one message may be; sent in one piece, nothing arrived.
		const laptop = page;
		laptop.on('dialog', (dialog) => dialog.accept());
		await laptop.goto('/board');
		const ad = 'Wir suchen eine Entwicklerin oder einen Entwickler für unser Team. '.repeat(150);
		await seedApplications(
			laptop,
			Array.from({ length: 40 }, (_, i) =>
				makeSeedApplication({ company: `Firma ${i}`, adText: `${i} ${ad}`, adSource: 'paste' })
			)
		);
		await setUpEncryption(laptop);

		await laptop.goto('/backup');
		await laptop.getByRole('button', { name: 'Gerät hinzufügen' }).click();
		const unlock = laptop.getByRole('dialog', { name: 'Gerät hinzufügen: Passwort bestätigen' });
		await unlock.locator('#vault-secret').fill(PASSPHRASE);
		await unlock.getByRole('button', { name: 'Weiter' }).click();
		const pairDialog = laptop.getByRole('dialog', { name: 'Gerät hinzufügen', exact: true });
		const link = (await pairDialog.getByTestId('pair-link').textContent())!.trim();

		const phoneContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL });
		const phone = await phoneContext.newPage();
		await phone.goto(link);
		await phone.getByRole('button', { name: 'Verbinden', exact: true }).click();
		await expect(pairDialog.getByTestId('pair-compare')).toBeVisible({ timeout: 45_000 });
		await pairDialog.getByRole('button', { name: 'Ja, derselbe Code' }).click();
		await expect(
			phone
				.locator('#main-content')
				.getByText('Fertig. Dieses Gerät verwendet jetzt denselben Schlüssel')
		).toBeVisible({ timeout: 90_000 });

		await phone.goto('/board');
		await expect(phone.locator('.card')).toHaveCount(40);
		await phoneContext.close();
	});
});
