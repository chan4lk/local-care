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
            referenceNumber: 'REF-26112916423574214',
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

    it('reports an error instead of saving nothing when the data file cannot be opened', async () => {
        // A folder is not a file, so SQLite cannot open it.
        const broken = new Database(folder);

        await assert.rejects(broken.insert(newPatient()));
        await assert.rejects(broken.fetchAll());
        await broken.close();
    });
});
