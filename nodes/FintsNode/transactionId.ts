import { createHash } from 'node:crypto';
import type { Transaction } from 'fints-lib/';

/**
 * Creates an ID for each transaction of an account, which stays the same in later executions.
 *
 * Banks do not provide a reliable ID, so it is derived from the content of the transaction.
 * Identical transactions, e.g. two equal purchases on the same day, are numbered. As they have
 * the same booking day, they are always fetched together and the numbers do not depend on the
 * date range.
 */
export function createTransactionIds(
	accountIdentifier: string | null,
	transactions: Transaction[],
): string[] {
	const occurrences = new Map<string, number>();

	return transactions.map((transaction) => {
		const content = JSON.stringify([
			accountIdentifier,
			toDay(transaction.entryDate),
			toDay((transaction as { date?: string | Date }).date),
			toDay(transaction.valueDate),
			transaction.isCredit,
			Number(transaction.amount).toFixed(2),
			transaction.currency ?? '',
			transaction.code ?? '',
			transaction.customerReference ?? '',
			transaction.bankReference ?? '',
			transaction.description ?? '',
		]);
		const occurrence = (occurrences.get(content) ?? 0) + 1;
		occurrences.set(content, occurrence);

		return createHash('sha256').update(`${content}#${occurrence}`).digest('hex').slice(0, 32);
	});
}

/** The MT940 parser returns strings, the CAMT parser `Date` objects. */
function toDay(date?: string | Date): string {
	return date instanceof Date ? date.toISOString().slice(0, 10) : (date ?? '');
}
