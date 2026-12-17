import Patient from './models/Patient';
import { DataSource, Raw } from "typeorm"
import Invoice from './models/Invoice';
import Transaction from './models/Transaction';
import { IPatient, ITransaction, ITransactionStatus } from '../types/electron-api';
export default class Database {
    private readonly connection: DataSource;
    // The attempt to open the data file that is running or has succeeded.
    // It is cleared when an attempt fails, so the next call tries again.
    private opening: Promise<DataSource> | null = null;
    // Saves run one after another. SQLite gives TypeORM a single connection, so two
    // saves running together would share one transaction and one failing save
    // would also undo the other, which had already reported success.
    private saveQueue: Promise<unknown> = Promise.resolve();

    constructor(databasePath: string) {
        this.connection = new DataSource({
            type: 'sqlite',
            database: databasePath,
            entities: [Patient, Invoice, Transaction],
            synchronize: true,
            // If another program is reading the file at the moment of a save,
            // wait up to 3 seconds for it instead of failing at once.
            busyTimeout: 3000
        })

        // Open the file at startup. A failure is logged in getConnection and
        // is reported again to whichever screen asks for data next.
        this.getConnection().catch((): undefined => undefined);
    }

    /**
     * Waits until the data file is open. If it could not be opened this throws,
     * so a save can never look successful while nothing was written.
     * After a failure the next call tries to open the file again, so the user
     * can retry without restarting the app.
     */
    private getConnection(): Promise<DataSource> {
        if (!this.opening) {
            this.opening = this.connection.initialize()
                .then((dataSource) => {
                    console.log("Data Source has been initialized!")
                    return dataSource;
                })
                .catch((err) => {
                    console.error("Error during Data Source initialization", err)
                    this.opening = null;
                    throw err;
                });
        }
        return this.opening;
    }

    public async close(): Promise<void> {
        await this.saveQueue;
        if (this.opening) {
            await this.opening.catch((): undefined => undefined);
        }
        if (this.connection.isInitialized) {
            await this.connection.destroy();
        }
    }

    /**
     * Saves the patient, the invoice and every payment row as one unit.
     * Either all of them are on disk when this returns, or none of them are and it throws.
     * The bill is printed straight after this call, so it must not return early.
     * Saves are queued, so each one finishes before the next one starts.
     */
    public insert(patientDetails: IPatient): Promise<Patient> {
        const save = this.saveQueue.then(() => this.insertNow(patientDetails));
        this.saveQueue = save.catch((): undefined => undefined);
        return save;
    }

    private async insertNow(patientDetails: IPatient): Promise<Patient> {
        const connection = await this.getConnection();

        try {
            return await connection.transaction(async (manager) => {
                const patient = await manager.getRepository(Patient).save(patientDetails);

                const invoice = patientDetails.invoice as unknown as Invoice;
                invoice.patient = patient;
                await manager.getRepository(Invoice).save(invoice);

                const transactionRepository = manager.getRepository(Transaction);
                for (const element of invoice.transactions) {
                    element.invoice = invoice;
                    await transactionRepository.save(element);
                }
                return patient;
            });
        } catch (error) {
            // A failed COMMIT leaves TypeORM's transaction counter wrong, and then
            // every later save fails until the app is restarted. Closing the
            // connection here makes the next call open a clean one.
            await this.resetConnection();
            throw error;
        }
    }

    private async resetConnection(): Promise<void> {
        this.opening = null;
        if (this.connection.isInitialized) {
            await this.connection.destroy().catch((err) => {
                console.error("Error while closing the data file after a failed save", err)
            });
        }
    }

    /**
     * Finds patients whose name or mobile contains the keyword anywhere,
     * so "perera" finds "MRS. A B C PERERA" and "771234567" finds "0771234567".
     */
    public async fetchByNameOrMobile({ keyword }: { keyword: string }): Promise<Patient[]> {
        const connection = await this.getConnection();
        const patientRepository = connection.getRepository(Patient);

        const text = (keyword ?? '').trim();
        if (!text) {
            return [];
        }

        // % and _ are wildcards in LIKE. Escape them so they are matched as typed.
        const pattern = `%${text.replace(/[\\%_]/g, '\\$&')}%`;
        const contains = (parameter: string) =>
            Raw((column) => `${column} LIKE :${parameter} ESCAPE '\\'`, { [parameter]: pattern });

        return patientRepository
            .find({
                where: [
                    { fullname: contains('nameKeyword') },
                    { mobile: contains('mobileKeyword') }
                ],
                relations: {
                    invoice: {
                        transactions: true
                    }
                }
            })
    }

    public async fetchAll(): Promise<Patient[]> {
        const connection = await this.getConnection();
        const patientRepository = connection.getRepository(Patient);

        return patientRepository.find({
            relations: {
                invoice: {
                    transactions: true
                }
            }
        });
    }

    public async fetchTransactionsByDate({ start, end, mobile }: { start: Date, end: Date, mobile?: string }): Promise<ITransaction[]> {
        const connection = await this.getConnection();
        const transactionRepository = connection.getRepository(Transaction);

        const startDate = new Date(start.getTime()); // Creates a new Date object representing the current date and time
        startDate.setHours(0);
        startDate.setMinutes(0);
        startDate.setSeconds(0);

        const endDate = new Date(end.getTime()); // Creates a new Date object with the same date and time as startDate
        endDate.setHours(23); // Sets the time to 23:59:59 for the same day
        endDate.setMinutes(59);
        endDate.setSeconds(59);
        console.log("report", startDate, endDate, mobile);
        let query = await transactionRepository
            .createQueryBuilder('transaction')
            .innerJoin('transaction.invoice', 'invoice')
            .innerJoin('invoice.patient', 'patient')  // <--- join invoice.patient to get patient data
            .where('transaction.status = :status', { status: ITransactionStatus.Paid })
            .andWhere("transaction.createdAt BETWEEN :startDate AND :endDate", {
                startDate,
                endDate,
            });

        if (mobile) {
            query = query.andWhere("patient.mobile = :mobile", { mobile })
        }

        return query
            .select([
                'transaction.id AS id',
                "datetime(transaction.createdAt, 'localtime') AS createdAt",
                "datetime(transaction.updatedAt, 'localtime') AS updatedAt",
                'transaction.description AS description',
                'transaction.status AS status',
                'transaction.amount AS amount',
                'transaction.paymentMethod AS paymentMethod',
                'patient.fullname AS name', // alias fullname as name
                'patient.mobile AS mobile', // alias mobile as mobile
            ])
            .getRawMany();
    }

    public async fetchPendingTransactions(): Promise<ITransaction[]> {
        const connection = await this.getConnection();
        const transactionRepository = connection.getRepository(Transaction);

        return await transactionRepository
            .createQueryBuilder('transaction')
            .innerJoin('transaction.invoice', 'invoice')
            .innerJoin('invoice.patient', 'patient')  // <--- join invoice.patient to get patient data
            .where('transaction.status = :status', { status: ITransactionStatus.Pending })
            .select([
                'transaction.id AS id',
                "datetime(transaction.createdAt, 'localtime') AS createdAt",
                "datetime(transaction.updatedAt, 'localtime') AS updatedAt",
                'transaction.description AS description',
                'transaction.status AS status',
                'transaction.amount AS amount',
                'transaction.paymentMethod AS paymentMethod',
                'invoice.total AS total',
                'patient.fullname AS name', // alias fullname as name
                'patient.mobile AS mobile', // alias mobile as mobile
            ])
            .getRawMany();
    }
}
