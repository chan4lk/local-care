import 'reflect-metadata';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import sqlite3 from 'sqlite3';
import Database from '../src/database/Database';
import { IPatient, ITransactionStatus, PaymentMethod } from '../src/types/electron-api';

// Reads the file with a second, independent connection, so a test sees only what
// really reached the disk and not what the app's own connection still holds.
function readRows<T>(file: string, sql: string): Promise<T[]> {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (openError) => {
            if (openError) {
                reject(openError);
                return;
            }
            db.all(sql, (queryError: Error | null, rows: T[]) => {
                db.close();
                if (queryError) {
                    reject(queryError);
                } else {
                    resolve(rows);
                }
            });
        });
    });
}

function count(file: string, table: string): Promise<number> {
    return readRows<{ n: number }>(file, `SELECT COUNT(*) AS n FROM "${table}"`).then((rows) => rows[0].n);
}

function newPatient(overrides: Partial<IPatient> = {}): IPatient {
    return {
        fullname: 'MRS. A B C PERERA',
        mobile: '0771234567',
        treatment: 'ORTHO TREATMENT',
        patientRegistrationId: '',
        invoice: {
            description: 'MRS. A B C PERERA',
            total: 575000,
            referenceNumber: 'REF-TEST-0001',
            transactions: [
                {
                    status: ITransactionStatus.Pending,
                    amount: 375000,
                    description: 'Pending Payment',
                    paymentMethod: PaymentMethod.None,
                },
                {
                    status: ITransactionStatus.Paid,
                    amount: 200000,
                    description: 'Paid Amount (cash)',
                    paymentMethod: PaymentMethod.cash,
                },
            ],
        },
        ...overrides,
    } as IPatient;
}

describe('Database', () => {
    let folder: string;
    let file: string;
    let database: Database;

    beforeEach(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'local-care-test-'));
        file = path.join(folder, 'doc_app.sqlite');
        database = new Database(file);
    });

    afterEach(async () => {
        await database.close();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    it('has every payment row on disk when insert returns', async () => {
        await database.insert(newPatient());

        // No waiting here on purpose: the bill is printed right after insert returns.
        const rows = await readRows<{ status: string; amount: number }>(
            file,
            'SELECT status, amount FROM "transaction" ORDER BY status',
        );

        assert.deepEqual(
            rows.map((r) => [r.status, Number(r.amount)]),
            [
                ['paid', 200000],
                ['pending', 375000],
            ],
        );
    });

    it('fails loudly and stores nothing when a payment row cannot be saved', async () => {
        const patient = newPatient();
        // amount is NOT NULL in the table, so this row cannot be saved.
        (patient.invoice.transactions[1] as { amount: unknown }).amount = null;

        await assert.rejects(database.insert(patient));

        assert.equal(await count(file, 'Patient'), 0);
        assert.equal(await count(file, 'invoice'), 0);
        assert.equal(await count(file, 'transaction'), 0);
    });

    it('keeps the earlier payments when a later payment cannot be saved', async () => {
        await database.insert(newPatient());
        const [saved] = await database.fetchByNameOrMobile({ keyword: '0771234567' });

        const secondVisit = {
            ...saved,
            invoice: {
                ...saved.invoice,
                transactions: [
                    ...saved.invoice.transactions.filter((t) => t.status === ITransactionStatus.Paid),
                    {
                        id: saved.invoice.transactions.find((t) => t.status === ITransactionStatus.Pending)?.id,
                        status: ITransactionStatus.Pending,
                        amount: 175000,
                        description: 'Pending Payment',
                        paymentMethod: PaymentMethod.None,
                    },
                    {
                        status: ITransactionStatus.Paid,
                        amount: null as unknown as number,
                        description: 'Paid Amount',
                        paymentMethod: PaymentMethod.cash,
                    },
                ],
            },
        } as unknown as IPatient;

        await assert.rejects(database.insert(secondVisit));

        const rows = await readRows<{ status: string; amount: number }>(
            file,
            'SELECT status, amount FROM "transaction" ORDER BY status',
        );
        assert.deepEqual(
            rows.map((r) => [r.status, Number(r.amount)]),
            [
                ['paid', 200000],
                ['pending', 375000],
            ],
        );
    });

    it('saves a second instalment for an existing patient', async () => {
        await database.insert(newPatient());
        const [saved] = await database.fetchByNameOrMobile({ keyword: '0771234567' });

        const secondVisit = {
            ...saved,
            invoice: {
                ...saved.invoice,
                transactions: [
                    ...saved.invoice.transactions.filter((t) => t.status === ITransactionStatus.Paid),
                    {
                        id: saved.invoice.transactions.find((t) => t.status === ITransactionStatus.Pending)?.id,
                        status: ITransactionStatus.Pending,
                        amount: 175000,
                        description: 'Pending Payment',
                        paymentMethod: PaymentMethod.None,
                    },
                    {
                        status: ITransactionStatus.Paid,
                        amount: 200000,
                        description: 'Paid Amount',
                        paymentMethod: PaymentMethod.card,
                    },
                ],
            },
        } as unknown as IPatient;

        await database.insert(secondVisit);

        const rows = await readRows<{ status: string; amount: number }>(
            file,
            'SELECT status, amount FROM "transaction" ORDER BY status, id',
        );
        assert.deepEqual(
            rows.map((r) => [r.status, Number(r.amount)]),
            [
                ['paid', 200000],
                ['paid', 200000],
                ['pending', 175000],
            ],
        );
        assert.equal(await count(file, 'Patient'), 1);
        assert.equal(await count(file, 'invoice'), 1);
    });

    it('finds a patient by a word in the middle of the name', async () => {
        await database.insert(newPatient());

        const found = await database.fetchByNameOrMobile({ keyword: 'perera' });

        assert.deepEqual(found.map((p) => p.fullname), ['MRS. A B C PERERA']);
    });

    it('finds a patient by the phone number typed without the leading zero', async () => {
        await database.insert(newPatient());

        const found = await database.fetchByNameOrMobile({ keyword: '771234567' });

        assert.deepEqual(found.map((p) => p.mobile), ['0771234567']);
    });

    it('treats % and _ in the search box as plain text', async () => {
        await database.insert(newPatient());

        assert.equal((await database.fetchByNameOrMobile({ keyword: '%' })).length, 0);
        assert.equal((await database.fetchByNameOrMobile({ keyword: '_' })).length, 0);
    });

    it('returns nothing for a blank search', async () => {
        await database.insert(newPatient());

        assert.equal((await database.fetchByNameOrMobile({ keyword: '   ' })).length, 0);
    });

    it('keeps a successful save when another save running at the same time fails', async () => {
        const bad = newPatient({ fullname: 'MR. BAD ROW', mobile: '0770000002' });
        (bad.invoice.transactions[1] as { amount: unknown }).amount = null;

        for (const order of ['good first', 'bad first']) {
            const good = newPatient({ fullname: `MRS. GOOD ${order}`, mobile: '0770000001' });
            const [goodResult, badResult] = await Promise.allSettled(
                order === 'good first'
                    ? [database.insert(good), database.insert(structuredClone(bad))]
                    : [database.insert(structuredClone(bad)), database.insert(good)].reverse(),
            );

            assert.equal(goodResult.status, 'fulfilled', order);
            assert.equal(badResult.status, 'rejected', order);
            const names = await readRows<{ fullname: string }>(file, 'SELECT fullname FROM Patient');
            assert.ok(names.some((r) => r.fullname === `MRS. GOOD ${order}`), `${order}: good save is on disk`);
            assert.ok(!names.some((r) => r.fullname === 'MR. BAD ROW'), `${order}: bad save left nothing`);
        }
        assert.equal(await count(file, 'transaction'), 4);
    });

    it('saves two bills entered at the same time as two separate bills', async () => {
        await Promise.all([
            database.insert(newPatient({ fullname: 'PATIENT ONE', mobile: '0770000011' })),
            database.insert(newPatient({ fullname: 'PATIENT TWO', mobile: '0770000012' })),
        ]);

        assert.equal(await count(file, 'Patient'), 2);
        assert.equal(await count(file, 'invoice'), 2);
        assert.equal(await count(file, 'transaction'), 4);
        const orphans = await readRows(file, 'SELECT id FROM "transaction" WHERE invoiceId IS NULL');
        assert.equal(orphans.length, 0);
    });

    it('opens the data file on a later try after the first try failed', async () => {
        // A folder sits where the data file should be, so the first open fails.
        const blocked = path.join(folder, 'blocked.sqlite');
        fs.mkdirSync(blocked);
        const retried = new Database(blocked);

        await assert.rejects(retried.insert(newPatient()));

        // The obstacle is removed. No restart: the same Database object is used again.
        fs.rmdirSync(blocked);
        await retried.insert(newPatient());
        assert.equal((await retried.fetchAll()).length, 1);
        await retried.close();

        assert.equal(await count(blocked, 'transaction'), 2);
    });

    it('can save again after a save failed because another program was reading the file', async () => {
        await database.insert(newPatient({ fullname: 'FIRST PATIENT', mobile: '0770000021' }));

        // A second program opens the file and holds a read lock, like a second
        // copy of the app or a database viewer would.
        const reader = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
        const run = (sql: string) =>
            new Promise<void>((resolve, reject) => reader.all(sql, (e: Error | null) => (e ? reject(e) : resolve())));
        try {
            await run('BEGIN');
            await run('SELECT * FROM Patient');

            await assert.rejects(database.insert(newPatient({ fullname: 'BLOCKED PATIENT', mobile: '0770000022' })));

            await run('COMMIT');
        } finally {
            // Always release the file, so a failure above is not hidden by a cleanup error.
            await new Promise<void>((resolve) => reader.close(() => resolve()));
        }

        // Same Database object, no restart.
        await database.insert(newPatient({ fullname: 'LATER PATIENT', mobile: '0770000023' }));
        const names = (await readRows<{ fullname: string }>(file, 'SELECT fullname FROM Patient ORDER BY id'))
            .map((r) => r.fullname);
        assert.deepEqual(names, ['FIRST PATIENT', 'LATER PATIENT']);
        assert.equal(await count(file, 'transaction'), 4);
        assert.equal((await database.fetchAll()).length, 2);
    });

    it('reports an error instead of saving nothing when the data file cannot be opened', async () => {
        // A folder is not a file, so SQLite cannot open it.
        const broken = new Database(folder);

        await assert.rejects(broken.insert(newPatient()));
        await assert.rejects(broken.fetchAll());
        await broken.close();
    });
});
