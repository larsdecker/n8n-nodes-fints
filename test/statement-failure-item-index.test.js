import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { FinTS4Client } from 'fints-lib';
import { FintsNode } from '../dist/nodes/FintsNode/FintsNode.node.js';

// Load the CommonJS build, which is the one the compiled node uses.
const { NodeOperationError } = createRequire(import.meta.url)('n8n-workflow');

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

function createContext(itemCount) {
	const noop = () => {};
	return {
		getExecutionId: () => 'test-execution',
		getInputData: () => Array.from({ length: itemCount }, () => ({ json: {} })),
		getNodeParameter: (name) => parameters[name],
		getCredentials: async () => ({ userId: 'test-user', pin: 'test-pin' }),
		getNode: () => ({ name: 'FinTS', type: 'fintsNode', typeVersion: 1 }),
		logger: { info: noop, warn: noop, error: noop, debug: noop },
		helpers: { returnJsonArray: (data) => data.map((json) => ({ json })) },
	};
}

test('execute attributes an all-accounts statement failure to the failing input item', async (t) => {
	let statementCalls = 0;
	t.mock.method(FinTS4Client.prototype, 'accounts', async () => [{ iban: 'DE00TEST' }]);
	t.mock.method(FinTS4Client.prototype, 'statements', async () => {
		statementCalls++;
		if (statementCalls === 1) {
			return [];
		}
		throw new Error('Bank unavailable');
	});

	await assert.rejects(new FintsNode().execute.call(createContext(2)), (error) => {
		assert.ok(error instanceof NodeOperationError);
		assert.match(error.message, /No account data could be retrieved/);
		assert.match(error.message, /Bank unavailable/);
		assert.equal(error.context.itemIndex, 1);
		return true;
	});
	assert.equal(statementCalls, 2);
});
