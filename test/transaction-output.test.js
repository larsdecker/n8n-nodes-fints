import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FinTS4Client } from 'fints-lib';
import { FintsNode } from '../dist/nodes/FintsNode/FintsNode.node.js';
import { createTransactionIds } from '../dist/nodes/FintsNode/transactionId.js';

const transaction = (overrides) => ({
	amount: 9.99,
	isCredit: false,
	isExpense: true,
	currency: 'EUR',
	entryDate: '2026-01-02',
	valueDate: '2026-01-02',
	bankReference: 'NONREF',
	description: 'Shop',
	...overrides,
});

async function run(t, statements, outputMode) {
	const parameters = {
		debugMode: false,
		expertMode: true,
		blz: '12345678',
		fintsUrl: 'https://bank.example/fints',
		fintsProductId: '',
		fintsProtocol: '4.1',
		startDate: '',
		endDate: '',
		includeFireflyFields: true,
		tanWaitTimeout: 300,
		excludeAccounts: '',
		outputMode,
	};
	const noop = () => {};
	t.mock.method(FinTS4Client.prototype, 'accounts', async () => [{ iban: 'DE1' }, { iban: 'DE2' }]);
	t.mock.method(FinTS4Client.prototype, 'statements', async (account) => statements(account.iban));
	const [items] = await new FintsNode().execute.call({
		getExecutionId: () => 'test-execution',
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name) => parameters[name],
		getCredentials: async () => ({ userId: 'test-user', pin: 'test-pin' }),
		getNode: () => ({ name: 'FinTS', type: 'fintsNode', typeVersion: 1 }),
		logger: { info: noop, warn: noop, error: noop, debug: noop },
		helpers: { returnJsonArray: (data) => data.map((json) => ({ json })) },
	});
	return items.map((item) => item.json);
}

test('each transaction is an item of its own if selected', async (t) => {
	const statements = (iban) => [
		{ transactions: [transaction(), transaction({ amount: 5, isCredit: true })] },
		...(iban === 'DE1' ? [{ transactions: [transaction({ description: 'Next day' })] }] : []),
	];
	const items = await run(t, statements, 'transaction');
	assert.deepEqual(
		items.map(({ account, amount }) => [account, amount]),
		[
			['DE1', -9.99],
			['DE1', 5],
			['DE1', -9.99],
			['DE2', -9.99],
			['DE2', 5],
		],
	);
	assert.equal(new Set(items.map((item) => item.id)).size, 5);
	assert.equal(items[0].bank, '12345678');
	assert.ok(items[0].firefly);

	// The same IDs are available if the transactions are grouped by account.
	const accounts = await run(t, statements, 'account');
	assert.deepEqual(
		accounts.flatMap((account) => account.transactions.map(({ id }) => id)),
		items.map(({ id }) => id),
	);
});

test('accounts without transactions produce no items', async (t) => {
	assert.deepEqual(await run(t, () => [], 'transaction'), []);
});

test('the ID does not depend on the other transactions in the date range', () => {
	const old = transaction({ entryDate: '2026-01-01', description: 'Old' });
	const [, first, second] = createTransactionIds('DE1', [old, transaction(), transaction()]);
	assert.deepEqual(createTransactionIds('DE1', [transaction(), transaction()]), [first, second]);
	assert.notEqual(first, second, 'identical transactions are told apart');
	assert.match(first, /^[0-9a-f]{32}$/);
});

test('the ID differs if any relevant field differs', () => {
	const variants = [
		{},
		{ amount: 9.98 },
		{ isCredit: true },
		{ valueDate: '2026-01-03' },
		{ entryDate: '2026-01-03' },
		{ description: 'Other' },
		{ bankReference: 'REF' },
	];
	const ids = variants.map((variant) => createTransactionIds('DE1', [transaction(variant)])[0]);
	ids.push(createTransactionIds('DE2', [transaction()])[0]);
	assert.equal(new Set(ids).size, variants.length + 1);
});

test('the ID ignores the time of CAMT dates', () => {
	const withTime = (time) =>
		transaction({
			entryDate: undefined,
			date: new Date(`2026-01-02T${time}Z`),
			valueDate: new Date(`2026-01-02T${time}Z`),
		});
	assert.deepEqual(
		createTransactionIds('DE1', [withTime('00:00:00')]),
		createTransactionIds('DE1', [withTime('10:30:00')]),
	);
});

test('isExpense is the opposite of isCredit, regardless of the value from fints-lib', async (t) => {
	const transactions = [true, false].map((isCredit) => transaction({ isCredit }));
	const items = await run(
		t,
		(iban) => (iban === 'DE1' ? [{ transactions }] : [{ transactions: [] }]),
		'transaction',
	);
	assert.deepEqual(
		items.map(({ isCredit, isExpense }) => [isCredit, isExpense]),
		[
			[true, false],
			[false, true],
		],
	);
});
