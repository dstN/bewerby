import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { BewerbyDatabase, type Application } from '#lib/db/index.js';
import {
	blobToBase64,
	base64ToBlob,
	buildBackupPayload,
	parseBackupPayload,
	prepareImportRows,
	BACKUP_FORMAT_VERSION,
	READABLE_BACKUP_VERSIONS
} from './backup.js';

// Stand-in for OPFS (unavailable under Node/vitest): a Map keyed by the same
// kind of ref string writePdfToOpfs would hand out, so the payload/roundtrip
// logic is exercised exactly as it runs in the browser.
function makeFakeOpfs(prefix = 'pdf') {
	const files = new Map<string, Blob>();
	let counter = 0;
	return {
		files,
		writePdfToOpfs: async (blob: Blob) => {
			const ref = `${prefix}-${++counter}.pdf`;
			files.set(ref, blob);
			return ref;
		},
		readPdfFromOpfs: async (ref: string) => files.get(ref) ?? null
	};
}

function uniqueDbName(): string {
	return `bewerby-backup-test-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

function baseApp(overrides: Partial<Application> = {}): Application {
	return {
		title: 'Frontend Developer',
		company: 'Acme GmbH',
		url: '',
		salary: '',
		contactName: '',
		contactEmail: '',
		contactPhone: '',
		notes: '',
		priority: 'medium',
		status: 'draft',
		tags: [],
		reminderInterval: 'none',
		createdAt: 1_000_000,
		updatedAt: 1_000_000,
		history: [],
		...overrides
	};
}

describe('blobToBase64 / base64ToBlob', () => {
	it('roundtrips arbitrary bytes exactly', async () => {
		const original = new Blob([new Uint8Array([0, 1, 2, 253, 254, 255]) as BlobPart], {
			type: 'application/pdf'
		});
		const base64 = await blobToBase64(original);
		const restored = base64ToBlob(base64, original.type);
		expect(restored.type).toBe(original.type);
		await expect(restored.text()).resolves.toBe(await original.text());
	});

	it('roundtrips a payload larger than the base64 chunk size (0x8000 bytes)', async () => {
		const bytes = new Uint8Array(0x8000 * 3 + 17);
		for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
		const original = new Blob([bytes as BlobPart]);
		const restored = base64ToBlob(await blobToBase64(original));
		await expect(restored.text()).resolves.toBe(await original.text());
	});
});

describe('buildBackupPayload / parseBackupPayload', () => {
	it('includes an attached PDF as base64 and skips applications without one', async () => {
		const opfs = makeFakeOpfs();
		const blob = new Blob([new TextEncoder().encode('%PDF-1.4 fake') as BlobPart], {
			type: 'application/pdf'
		});
		const ref = await opfs.writePdfToOpfs(blob);

		const payload = await buildBackupPayload(
			[baseApp({ pdfRef: ref }), baseApp({ company: 'No PDF GmbH' })],
			opfs.readPdfFromOpfs
		);

		expect(payload.version).toBe(BACKUP_FORMAT_VERSION);
		expect(Object.keys(payload.pdfs)).toEqual([ref]);
		expect(payload.applications).toHaveLength(2);
	});

	it('a payload built by buildBackupPayload round-trips through JSON and parseBackupPayload', async () => {
		const opfs = makeFakeOpfs();
		const blob = new Blob([new TextEncoder().encode('%PDF-1.4 fake') as BlobPart]);
		const ref = await opfs.writePdfToOpfs(blob);
		const payload = await buildBackupPayload([baseApp({ pdfRef: ref })], opfs.readPdfFromOpfs);

		const json = JSON.stringify(payload);
		const parsed = parseBackupPayload(json);

		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.data.applications).toHaveLength(1);
			expect(parsed.data.pdfs[ref]).toBe(payload.pdfs[ref]);
		}
	});

	it('rejects a file with the wrong format version', () => {
		const parsed = parseBackupPayload(JSON.stringify({ version: 1, applications: [] }));
		expect(parsed).toEqual({ ok: false, error: 'format' });
	});

	it('rejects malformed JSON', () => {
		expect(parseBackupPayload('{not json')).toEqual({ ok: false, error: 'format' });
	});

	it('rejects a structurally invalid application row (missing required fields)', () => {
		const parsed = parseBackupPayload(
			JSON.stringify({
				version: BACKUP_FORMAT_VERSION,
				applications: [{ title: 'Missing everything else' }]
			})
		);
		expect(parsed).toEqual({ ok: false, error: 'validation' });
	});
});

describe('prepareImportRows', () => {
	it('assigns every restored PDF a fresh ref, never reusing the backup file ref', async () => {
		const opfs = makeFakeOpfs();
		const payload = {
			version: BACKUP_FORMAT_VERSION,
			exportedAt: Date.now(),
			applications: [baseApp({ id: 42, pdfRef: 'old-ref.pdf' })],
			pdfs: { 'old-ref.pdf': await blobToBase64(new Blob([new Uint8Array([1, 2, 3]) as BlobPart])) }
		};

		const { rows } = await prepareImportRows(payload, opfs.writePdfToOpfs);

		expect(rows).toHaveLength(1);
		expect(rows[0].pdfRef).not.toBe('old-ref.pdf');
		expect(rows[0].pdfRef).toBeDefined();
		expect(opfs.files.has(rows[0].pdfRef as string)).toBe(true);
	});

	it('strips the id from every row so imported data never collides with local autoincrement ids', async () => {
		const opfs = makeFakeOpfs();
		const payload = {
			version: BACKUP_FORMAT_VERSION,
			exportedAt: Date.now(),
			applications: [baseApp({ id: 7 })],
			pdfs: {}
		};
		const { rows } = await prepareImportRows(payload, opfs.writePdfToOpfs);
		expect(rows[0].id).toBeUndefined();
	});

	it('leaves pdfRef undefined for applications that never had a PDF attached', async () => {
		const opfs = makeFakeOpfs();
		const payload = {
			version: BACKUP_FORMAT_VERSION,
			exportedAt: Date.now(),
			applications: [baseApp()],
			pdfs: {}
		};
		const { rows } = await prepareImportRows(payload, opfs.writePdfToOpfs);
		expect(rows[0].pdfRef).toBeUndefined();
	});
});

describe('end-to-end backup roundtrip with a PDF, through a real Dexie database', () => {
	let opfs: ReturnType<typeof makeFakeOpfs>;

	beforeEach(() => {
		opfs = makeFakeOpfs();
	});

	it('survives export -> JSON -> clear -> import with the PDF bytes intact', async () => {
		const sourceDb = new BewerbyDatabase(uniqueDbName());
		await sourceDb.open();
		const pdfBytes = new TextEncoder().encode('%PDF-1.4 a real-ish cover letter');
		const pdfBlob = new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
		const ref = await opfs.writePdfToOpfs(pdfBlob);
		await sourceDb.applications.add(baseApp({ company: 'Roundtrip GmbH', pdfRef: ref }));

		// TIER 1 export
		const exported = await buildBackupPayload(
			await sourceDb.applications.toArray(),
			opfs.readPdfFromOpfs
		);
		const json = JSON.stringify(exported);
		sourceDb.close();

		// Simulate "Alle Daten löschen" followed by a fresh import into a clean database.
		const targetDb = new BewerbyDatabase(uniqueDbName());
		await targetDb.open();

		const parsed = parseBackupPayload(json);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		const { rows } = await prepareImportRows(parsed.data, opfs.writePdfToOpfs);
		await targetDb.transaction('rw', targetDb.applications, async () => {
			await targetDb.applications.bulkAdd(rows);
		});

		const restored = await targetDb.applications.toArray();
		expect(restored).toHaveLength(1);
		expect(restored[0].company).toBe('Roundtrip GmbH');
		expect(restored[0].pdfRef).toBeDefined();
		expect(restored[0].pdfRef).not.toBe(ref);

		const restoredBlob = await opfs.readPdfFromOpfs(restored[0].pdfRef as string);
		expect(restoredBlob).not.toBeNull();
		await expect(restoredBlob?.text()).resolves.toBe(await pdfBlob.text());

		targetDb.close();
	});
});

describe('backup format versioning', () => {
	it('writes the current version', () => {
		expect(BACKUP_FORMAT_VERSION).toBe(3);
	});

	it('still reads a version-2 file', async () => {
		// Version 3 only adds the profile block and the per-application CV, so
		// every backup users already exported has to keep importing. A bare
		// equality check on the current version would silently orphan them.
		const legacy = JSON.stringify({
			version: 2,
			exportedAt: Date.now(),
			applications: [baseApp()],
			pdfs: {}
		});

		const parsed = parseBackupPayload(legacy);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.data.version).toBe(2);
		expect(parsed.data.applications).toHaveLength(1);
		expect(parsed.data.profile).toBeUndefined();
	});

	it('reads rows whose optional fields an older instance exported as null', () => {
		// Real 1.5.0 exports carry rows like this: imported long ago, before
		// rows were validated, with a string id and `appliedAt: null`. The app
		// reads them fine, so its own export of them has to import again.
		const legacyRow = {
			...baseApp({ status: 'sent' }),
			id: '029e7295-0000-4000-8000-000000000000',
			appliedAt: null
		};
		const parsed = parseBackupPayload(
			JSON.stringify({ version: 3, exportedAt: Date.now(), applications: [legacyRow], pdfs: {} })
		);

		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.data.applications[0]).not.toHaveProperty('appliedAt');
	});

	it('still rejects a row whose required field is null', () => {
		const parsed = parseBackupPayload(
			JSON.stringify({
				version: BACKUP_FORMAT_VERSION,
				applications: [{ ...baseApp(), title: null }],
				pdfs: {}
			})
		);
		expect(parsed).toEqual({ ok: false, error: 'validation' });
	});

	it('rejects a version outside the readable range', () => {
		const future = JSON.stringify({
			version: 99,
			exportedAt: Date.now(),
			applications: [],
			pdfs: {}
		});
		expect(parseBackupPayload(future)).toEqual({ ok: false, error: 'format' });
		expect(READABLE_BACKUP_VERSIONS).not.toContain(99);
	});
});

describe('profile and CV attachments in a backup', () => {
	it('carries the global CV, a per-application CV and the job ad', async () => {
		const opfs = makeFakeOpfs();
		const adRef = await opfs.writePdfToOpfs(new Blob(['job ad'], { type: 'application/pdf' }));
		const appCvRef = await opfs.writePdfToOpfs(
			new Blob(['tailored cv'], { type: 'application/pdf' })
		);
		const globalCvRef = await opfs.writePdfToOpfs(
			new Blob(['default cv'], { type: 'application/pdf' })
		);

		const payload = await buildBackupPayload(
			[baseApp({ pdfRef: adRef, cvRef: appCvRef, coverLetter: '**Sehr geehrte**' })],
			opfs.readPdfFromOpfs,
			{
				cvRef: globalCvRef,
				cvName: 'lebenslauf.pdf',
				senderName: 'Petra Musterfrau',
				senderStreet: 'Musterweg 1',
				senderCity: '12345 Musterstadt',
				senderEmail: 'petra@example.com',
				senderPhone: '+49 30 12345678'
			}
		);

		expect(Object.keys(payload.pdfs).sort()).toEqual([adRef, appCvRef, globalCvRef].sort());
		expect(payload.profile?.senderName).toBe('Petra Musterfrau');
	});

	it('remaps every ref on import, including the profile CV', async () => {
		const source = makeFakeOpfs();
		const adRef = await source.writePdfToOpfs(new Blob(['job ad'], { type: 'application/pdf' }));
		const appCvRef = await source.writePdfToOpfs(
			new Blob(['tailored cv'], { type: 'application/pdf' })
		);
		const globalCvRef = await source.writePdfToOpfs(
			new Blob(['default cv'], { type: 'application/pdf' })
		);

		const payload = await buildBackupPayload(
			[baseApp({ pdfRef: adRef, cvRef: appCvRef })],
			source.readPdfFromOpfs,
			{
				cvRef: globalCvRef,
				cvName: 'lebenslauf.pdf',
				senderName: 'Petra Musterfrau',
				senderStreet: '',
				senderCity: '',
				senderEmail: '',
				senderPhone: ''
			}
		);

		// A distinct prefix, so a ref that was wrongly reused verbatim is
		// visible rather than masked by both fakes counting from one.
		const target = makeFakeOpfs('imported');
		const { rows, profile } = await prepareImportRows(payload, target.writePdfToOpfs);

		// Refs from a foreign export must never be reused verbatim; they could
		// collide with a file this browser already holds.
		expect(rows[0].pdfRef).not.toBe(adRef);
		expect(rows[0].cvRef).not.toBe(appCvRef);
		expect(profile?.cvRef).not.toBe(globalCvRef);

		expect(await target.readPdfFromOpfs(rows[0].cvRef!).then((b) => b?.text())).toBe('tailored cv');
		expect(await target.readPdfFromOpfs(profile!.cvRef!).then((b) => b?.text())).toBe('default cv');
	});

	it('preserves the cover letter through a roundtrip', async () => {
		const opfs = makeFakeOpfs();
		const payload = await buildBackupPayload(
			[
				baseApp({
					coverLetter: ['Sehr geehrte Frau Musterfrau,', '', '**mit Interesse**'].join('\n')
				})
			],
			opfs.readPdfFromOpfs
		);
		const parsed = parseBackupPayload(JSON.stringify(payload));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const { rows } = await prepareImportRows(parsed.data, opfs.writePdfToOpfs);
		expect(rows[0].coverLetter).toContain('**mit Interesse**');
	});

	it('preserves the saved job ad through a roundtrip (#61)', async () => {
		const opfs = makeFakeOpfs();
		const payload = await buildBackupPayload(
			[baseApp({ adText: 'Ihre Aufgaben:\n- Svelte', adSavedAt: 42, adSource: 'url' })],
			opfs.readPdfFromOpfs
		);
		const parsed = parseBackupPayload(JSON.stringify(payload));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const { rows } = await prepareImportRows(parsed.data, opfs.writePdfToOpfs);
		expect(rows[0]).toMatchObject({
			adText: 'Ihre Aufgaben:\n- Svelte',
			adSavedAt: 42,
			adSource: 'url'
		});
	});

	it('degrades a tampered profile block instead of trusting it', async () => {
		const tampered = JSON.stringify({
			version: 3,
			exportedAt: Date.now(),
			applications: [],
			pdfs: {},
			profile: { senderName: { not: 'a string' }, cvRef: 12345 }
		});

		const parsed = parseBackupPayload(tampered);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.data.profile?.senderName).toBe('');
		expect(parsed.data.profile?.cvRef).toBeUndefined();
	});
});
