import { test, expect, type Page } from '@playwright/test';
import { makeSeedApplication, seedApplications } from './fixtures/seed.js';

/**
 * The job ad saved on the card (#61): filled from the paste box and the
 * link import, kept across a reload, searchable, and flagged when a card
 * has a link but nothing to read once that link is dead.
 */

const AD = [
	'Frontend Entwickler (m/w/d)',
	'Contoso GmbH',
	'Ihre Aufgaben:',
	'- Komponenten in Svelte bauen',
	'- Barrierefreiheit nach WCAG 2.2 sicherstellen'
].join('\n');

const dialog = (page: Page) => page.locator('dialog.modal-content');

async function openCard(page: Page, company: string) {
	await page.locator('.card', { hasText: company }).locator('.card-open-btn').click();
	await expect(dialog(page)).toBeVisible();
}

async function openAdSection(page: Page) {
	const toggle = dialog(page).getByRole('button', { name: 'Stellenanzeige', exact: true });
	await expect(toggle).toHaveAttribute('aria-expanded', 'false');
	await toggle.click();
	await expect(toggle).toHaveAttribute('aria-expanded', 'true');
	return dialog(page).locator('#adText');
}

test.describe('Saved job ad', () => {
	test('a pasted ad is saved with the card and still there after a reload', async ({ page }) => {
		await page.goto('/board');
		await page.getByRole('button', { name: 'Bewerbung hinzufügen' }).click();
		await expect(dialog(page)).toBeVisible();

		await dialog(page).getByRole('button', { name: 'Stattdessen Anzeigentext einfügen' }).click();
		await dialog(page).locator('#paste-ad-text').fill(AD);
		await dialog(page).getByRole('button', { name: 'Text auswerten' }).click();
		await dialog(page).getByRole('button', { name: 'Übernehmen' }).click();
		// Whatever the parser made of it, the card needs these two to save.
		await dialog(page).locator('#title').fill('Frontend Entwickler');
		await dialog(page).locator('#company').fill('Contoso GmbH');
		await dialog(page).getByRole('button', { name: 'Speichern' }).click();
		await expect(dialog(page)).toBeHidden();

		await page.reload();
		await openCard(page, 'Contoso GmbH');
		await expect(dialog(page).locator('#ad-status')).toContainText('Gesichert am');
		await expect(dialog(page).locator('#ad-status')).toContainText('eingefügt');
		const text = await openAdSection(page);
		await expect(text).toHaveValue(AD);
	});

	test('a card with a link but no saved ad offers to fetch it, and then no longer does', async ({
		page
	}) => {
		await page.route('**/api/fetch-ad', (route) =>
			route.fulfill({
				json: {
					text: AD,
					fields: { title: 'Frontend Entwickler (m/w/d)', company: 'Contoso GmbH' }
				}
			})
		);
		await page.goto('/board');
		await seedApplications(page, [
			makeSeedApplication({ company: 'Contoso GmbH', url: 'https://contoso.example/jobs/42' }),
			makeSeedApplication({ company: 'Fabrikam AG', url: '' })
		]);

		await openCard(page, 'Fabrikam AG');
		await expect(dialog(page).getByText('Die Anzeige ist nicht gesichert.')).toBeHidden();
		await dialog(page).getByRole('button', { name: 'Abbrechen' }).last().click();
		await expect(dialog(page)).toBeHidden();

		await openCard(page, 'Contoso GmbH');
		const hint = dialog(page).getByText('Die Anzeige ist nicht gesichert.');
		await expect(hint).toBeVisible();
		await dialog(page).getByRole('button', { name: 'Anzeige jetzt abrufen' }).click();
		await expect(dialog(page).locator('#ad-url')).toHaveValue('https://contoso.example/jobs/42');
		await dialog(page).getByRole('button', { name: 'Übernehmen' }).click();
		await expect(hint).toBeHidden();
		await dialog(page).getByRole('button', { name: 'Speichern' }).click();
		await expect(dialog(page)).toBeHidden();

		await page.reload();
		await openCard(page, 'Contoso GmbH');
		await expect(dialog(page).getByText('Die Anzeige ist nicht gesichert.')).toBeHidden();
		await expect(dialog(page).locator('#ad-status')).toContainText('vom Link abgerufen');
		await expect(await openAdSection(page)).toHaveValue(AD);
	});

	test('"Text einfügen" opens the section and puts the cursor in it', async ({ page }) => {
		await page.goto('/board');
		await seedApplications(page, [
			makeSeedApplication({ company: 'Contoso GmbH', url: 'https://contoso.example/jobs/42' })
		]);
		await openCard(page, 'Contoso GmbH');
		await dialog(page).getByRole('button', { name: 'Text einfügen', exact: true }).click();
		await expect(dialog(page).locator('#adText')).toBeFocused();
		await page.keyboard.type('Ihre Aufgaben: Svelte');
		await expect(dialog(page).getByText('Die Anzeige ist nicht gesichert.')).toBeHidden();
		await dialog(page).getByRole('button', { name: 'Speichern' }).click();
		await expect(dialog(page)).toBeHidden();

		// The board's search reads the saved ad too.
		await page.getByLabel('Suchen', { exact: true }).fill('svelte');
		await expect(page.locator('.card', { hasText: 'Contoso GmbH' })).toBeVisible();
		await page.getByLabel('Suchen', { exact: true }).fill('cobol');
		await expect(page.locator('.card', { hasText: 'Contoso GmbH' })).toHaveCount(0);
	});

	test('a saved ad is only replaced after asking', async ({ page }) => {
		await page.goto('/board');
		await seedApplications(page, [
			makeSeedApplication({
				company: 'Contoso GmbH',
				adText: 'Die alte Anzeige',
				adSavedAt: Date.now() - 86_400_000,
				adSource: 'url'
			})
		]);
		await openCard(page, 'Contoso GmbH');

		const asked: string[] = [];
		page.once('dialog', (prompt) => {
			asked.push(prompt.message());
			void prompt.dismiss();
		});
		await dialog(page).getByRole('button', { name: 'Stattdessen Anzeigentext einfügen' }).click();
		await dialog(page).locator('#paste-ad-text').fill(AD);
		await dialog(page).getByRole('button', { name: 'Text auswerten' }).click();
		await dialog(page).getByRole('button', { name: 'Übernehmen' }).click();
		expect(asked).toHaveLength(1);
		await expect(await openAdSection(page)).toHaveValue('Die alte Anzeige');
		await expect(dialog(page).locator('#ad-status')).toContainText('vom Link abgerufen');
	});
});
