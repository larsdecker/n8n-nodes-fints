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

async function getBalance(t, statements) {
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
	return item.json.balance;
}

const statement = (isCredit, value) => [
	{ transactions: [], closingBalance: { isCredit, value, currency: 'EUR', date: '2026-01-02' } },
];

for (const [name, statements, expected] of [
	['negative for an overdrawn account', statement(false, 150), -150],
	['positive for a credit balance', statement(true, 150), 150],
	['plain zero for a debit mark without an amount', statement(false, 0), 0],
	['null without statements', [], null],
]) {
	test(`balance is ${name}`, async (t) => {
		assert.strictEqual(await getBalance(t, statements), expected);
	});
}
