import type { Balance, Holding, SEPAAccount, StandingOrder } from 'fints-lib/';
import type { IDataObject } from 'n8n-workflow';

// Values not reported by the bank are returned as `null`, so that all items have the same fields.

function getAccountIdentifier(account: SEPAAccount): string | null {
	return account.iban || account.accountNumber || null;
}

/**
 * Formats a date without a time, so that it does not shift to another day in a different time zone.
 * fints-lib parses the dates of standing orders in local time and those of holdings in UTC.
 */
function toDay(date: Date | null | undefined, timeZone: 'local' | 'utc'): string | null {
	if (!date || Number.isNaN(date.getTime())) {
		return null;
	}
	const [year, month, day] =
		timeZone === 'utc'
			? [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
			: [date.getFullYear(), date.getMonth(), date.getDate()];
	return [
		String(year).padStart(4, '0'),
		String(month + 1).padStart(2, '0'),
		String(day).padStart(2, '0'),
	].join('-');
}

export function toAccountDetails(account: SEPAAccount, bankCode: string): IDataObject {
	return {
		account: getAccountIdentifier(account),
		bank: bankCode,
		iban: account.iban || null,
		bic: account.bic || null,
		accountNumber: account.accountNumber || null,
		subAccount: account.subAccount || null,
		name: account.accountName ?? null,
		owner: account.accountOwnerName ?? null,
		limit: account.limitValue ?? null,
	};
}

export function toBalanceDetails(balance: Balance, bankCode: string): IDataObject {
	return {
		account: getAccountIdentifier(balance.account),
		bank: bankCode,
		productName: balance.productName || null,
		currency: balance.currency || null,
		bookedBalance: balance.bookedBalance ?? null,
		pendingBalance: balance.pendingBalance ?? null,
		availableBalance: balance.availableBalance ?? null,
		creditLimit: balance.creditLimit ?? null,
	};
}

export function toHoldingDetails(
	account: SEPAAccount,
	holding: Holding,
	bankCode: string,
): IDataObject {
	return {
		account: getAccountIdentifier(account),
		bank: bankCode,
		isin: holding.isin ?? null,
		name: holding.name ?? null,
		pieces: holding.pieces ?? null,
		currency: holding.currency ?? null,
		marketPrice: holding.marketPrice ?? null,
		totalValue: holding.totalValue ?? null,
		acquisitionPrice: holding.acquisitionPrice ?? null,
		valuationDate: toDay(holding.valuationDate, 'utc'),
	};
}

export function toStandingOrderDetails(
	account: SEPAAccount,
	standingOrder: StandingOrder,
	bankCode: string,
): IDataObject {
	const { creditor } = standingOrder;
	return {
		account: getAccountIdentifier(account),
		bank: bankCode,
		amount: Number(standingOrder.amount),
		recipientName: creditor?.name ?? null,
		recipientIban: creditor?.iban ?? null,
		recipientBic: creditor?.bic ?? null,
		purpose: standingOrder.paymentPurpose ?? null,
		timeUnit: standingOrder.timeUnit ?? null,
		interval: standingOrder.interval ?? null,
		orderDay: standingOrder.orderDay ?? null,
		nextOrderDate: toDay(standingOrder.nextOrderDate, 'local'),
		lastOrderDate: toDay(standingOrder.lastOrderDate, 'local'),
		creationDate: standingOrder.creationDate ?? null,
	};
}
