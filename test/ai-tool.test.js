import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FinTS4Client, FinTS4ResponseError, PinError, PinTanClient } from 'fints-lib';
import { FintsNode } from '../dist/nodes/FintsNode/FintsNode.node.js';

const parameters = {
	debugMode: false,
	expertMode: true,
	blz: '12345678',
	fintsUrl: 'https://bank.example/fints',
	operation: 'getBalance',
	tanWaitTimeout: 300,
	excludeAccounts: '',
};

function createContext({
	executionId,
	userId = 'user',
	rawParameters = {},
	type = 'fintsNodeTool',
}) {
	const noop = () => {};
	return {
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name, _index, fallback) =>
			({ ...parameters, ...rawParameters })[name] ?? fallback,
		getCredentials: async () => ({ userId, pin: 'wrong' }),
		getNode: () => ({ name: 'FinTS', type, parameters: rawParameters }),
		getExecutionId: () => executionId,
		logger: { info: noop, warn: noop, error: noop, debug: noop },
		helpers: { returnJsonArray: (data) => data.map((json) => ({ json })) },
	};
}

function mockLogin(t, createError) {
	const bank = { logins: 0 };
	t.mock.method(PinTanClient.prototype, 'createDialog', () => ({
		sync: async () => {
			bank.logins++;
			throw createError();
		},
		end: async () => {},
	}));
	return bank;
}

const run = (options) => new FintsNode().execute.call(createContext(options));

test('the node can be used by AI agents and only offers operations that read', () => {
	const { description } = new FintsNode();
	assert.equal(description.usableAsTool, true);
	const { options } = description.properties.find(({ name }) => name === 'operation');
	for (const { value, action } of options) {
		assert.match(value, /^get[A-Z]/);
		assert.match(action, /^Get .*accounts$/);
	}
});

test('a rejected login is not repeated in the same execution', async (t) => {
	const bank = mockLogin(t, () => new PinError('PIN wrong', '9942'));
	await assert.rejects(run({ executionId: '1' }), /Incorrect PIN/);
	await assert.rejects(run({ executionId: '1' }), /already rejected the login/);
	assert.equal(bank.logins, 1);

	await assert.rejects(run({ executionId: '1', userId: 'other' }), /Incorrect PIN/);
	await assert.rejects(run({ executionId: '2' }), /Incorrect PIN/);
	assert.equal(bank.logins, 3);
});

test('a rejected login is not repeated with FinTS 4.1 either', async (t) => {
	let logins = 0;
	t.mock.method(FinTS4Client.prototype, 'accounts', async () => {
		logins++;
		throw new FinTS4ResponseError({
			returnValues: [{ code: '9942', message: 'PIN wrong', isError: true }],
		});
	});
	const rawParameters = { operation: 'getStatements', fintsProtocol: '4.1' };
	await assert.rejects(run({ executionId: '6', rawParameters }), /9942/);
	await assert.rejects(run({ executionId: '6', rawParameters }), /already rejected the login/);
	assert.equal(logins, 1);
});

test('a login that failed for another reason can be repeated', async (t) => {
	const bank = mockLogin(t, () => new Error('Connection reset'));
	await assert.rejects(run({ executionId: '3' }), /Connection reset/);
	await assert.rejects(run({ executionId: '3' }), /Connection reset/);
	assert.equal(bank.logins, 2);
});

for (const [name, label] of [
	['fintsUrl', 'FinTS Server URL'],
	['bank', 'Select Bank'],
]) {
	test(`the AI model must not set the parameter ${name}`, async (t) => {
		const bank = mockLogin(t, () => new Error('must not connect'));
		await assert.rejects(
			run({
				executionId: '4',
				rawParameters: { [name]: `={{ $fromAI('${name}', '', 'string') }}` },
			}),
			new RegExp(`"${label}" must not be set by the AI model`),
		);
		assert.equal(bank.logins, 0);
	});
}

test('an AI agent is told that there are no entries, a workflow receives no items', async (t) => {
	t.mock.method(PinTanClient.prototype, 'createDialog', () => ({
		supportsStandingOrders: true,
		sync: async () => {},
		init: async () => ({ returnValues: () => new Map(), findSegment: () => undefined }),
		end: async () => {},
	}));
	t.mock.method(PinTanClient.prototype, 'accounts', async () => [{ iban: 'DE02' }]);
	t.mock.method(PinTanClient.prototype, 'standingOrders', async () => []);
	const rawParameters = { operation: 'getStandingOrders' };

	const [toolItems] = await run({ executionId: '5', rawParameters });
	assert.deepEqual(
		toolItems.map(({ json }) => json),
		[{ message: 'No entries found' }],
	);
	assert.deepEqual(await run({ executionId: '5', rawParameters, type: 'fintsNode' }), [[]]);
});
