import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FinTS4Client } from 'fints-lib';
import { FintsNode } from '../dist/nodes/FintsNode/FintsNode.node.js';

const parameters = {
	debugMode: false,
	expertMode: true,
	blz: '12345678',
	fintsUrl: 'https://bank.example/fints',
	fintsProductId: '',
	fintsProtocol: '4.1',
	startDate: '',
	endDate: '',
	includeFireflyFields: false,
	tanWaitTimeout: 300,
	excludeAccounts: '',
};

async function getAccount(t, statements) {
	const noop = () => {};
	t.mock.method(FinTS4Client.prototype, 'accounts', async () => [{ iban: 'DE00TEST' }]);
	t.mock.method(FinTS4Client.prototype, 'statements', async () => statements);
	const [[item]] = await new FintsNode().execute.call({
		getExecutionId: () => 'test-execution',
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name) => parameters[name],
		getCredentials: async () => ({ userId: 'test-user', pin: 'test-pin' }),
		getNode: () => ({ name: 'FinTS', type: 'fintsNode', typeVersion: 1 }),
		logger: { info: noop, warn: noop, error: noop, debug: noop },
		helpers: { returnJsonArray: (data) => data.map((json) => ({ json })) },
	});
	return item.json;
}

function statement(date, value, ...amounts) {
	return {
		transactions: amounts.map((amount) => ({
			amount,
			isCredit: true,
			isExpense: false,
			currency: 'EUR',
		})),
		closingBalance: date && { isCredit: true, value, currency: 'EUR', date },
	};
}

const amounts = (account) => account.transactions.map((transaction) => transaction.amount);

test('transactions of all statements are returned with the latest balance', async (t) => {
	const account = await getAccount(t, [
		statement('2026-01-02', 150, 50),
		statement('2026-01-03', 175, 25),
		statement('2026-01-05', 185, 7, 3),
	]);
	assert.deepEqual(amounts(account), [50, 25, 7, 3]);
	assert.equal(account.balance, 185);
	assert.equal(account.currency, 'EUR');
});

test('the latest balance is found if the newest statement comes first', async (t) => {
	// The CAMT parser returns Date objects, the MT940 parser strings.
	const account = await getAccount(t, [
		statement(new Date('2026-01-03'), 175, 25),
		statement(new Date('2026-01-02'), 150, 50),
	]);
	assert.deepEqual(amounts(account), [25, 50]);
	assert.equal(account.balance, 175);
});

test('the last statement of a day determines the balance', async (t) => {
	const account = await getAccount(t, [
		statement('2026-01-02', 150, 50),
		statement('2026-01-02', 160, 10),
	]);
	assert.equal(account.balance, 160);
});

test('statements without a closing balance are only skipped for the balance', async (t) => {
	const account = await getAccount(t, [
		statement('2026-01-02', 150, 50),
		statement(undefined, 0, 25),
	]);
	assert.deepEqual(amounts(account), [50, 25]);
	assert.equal(account.balance, 150);
});
