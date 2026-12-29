import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { PinTanClient } from 'fints-lib';
import { FintsNode } from '../dist/nodes/FintsNode/FintsNode.node.js';

const banks = createRequire(import.meta.url)('../dist/nodes/FintsNode/banks.json');

const defaults = {
	debugMode: false,
	expertMode: true,
	blz: '12345678',
	fintsUrl: 'https://bank.example/fints',
	fintsProductId: '',
	fintsProtocol: '3.0',
	startDate: '',
	endDate: '',
	includeFireflyFields: false,
	tanWaitTimeout: 300,
	excludeAccounts: '',
};
const giro = {
	iban: 'DE02120300000000202051',
	bic: 'BYLADEM1001',
	accountNumber: '202051',
	blz: '12030000',
};
const depot = { iban: '', bic: '', accountNumber: '4711', blz: '12030000' };

function createContext(parameters) {
	const noop = () => {};
	const values = { ...defaults, ...parameters };
	return {
		getExecutionId: () => 'test-execution',
		getInputData: () => [{ json: {} }],
		// Like n8n, fail for parameters that are neither set nor have a fallback.
		getNodeParameter: (name, _index, fallback) => {
			if (name in values) return values[name];
			if (fallback === undefined) throw new Error(`Could not get parameter ${name}`);
			return fallback;
		},
		getCurrentNodeParameter: (name) => values[name],
		getCredentials: async () => ({ userId: 'test-user', pin: 'test-pin' }),
		getNode: () => ({ name: 'FinTS', type: 'fintsNode', typeVersion: 1 }),
		logger: { info: noop, warn: noop, error: noop, debug: noop },
		helpers: { returnJsonArray: (data) => data.map((json) => ({ json })) },
	};
}

/** Replaces the bank and records the configuration of the client. */
function mockBank(t, methods, dialogProperties = {}) {
	const bank = { ended: 0 };
	const dialog = {
		supportsStandingOrders: true,
		sync: async () => {},
		init: async () => ({ returnValues: () => new Map(), findSegment: () => undefined }),
		end: async () => {
			bank.ended++;
		},
		...dialogProperties,
	};
	t.mock.method(PinTanClient.prototype, 'createDialog', function () {
		bank.config = this.config;
		return dialog;
	});
	for (const [name, implementation] of Object.entries({
		accounts: async () => [giro, depot],
		...methods,
	})) {
		t.mock.method(PinTanClient.prototype, name, implementation);
	}
	return bank;
}

const run = async (parameters) =>
	(await new FintsNode().execute.call(createContext(parameters)))[0];
const runJson = async (parameters) => (await run(parameters)).map((item) => item.json);

const {
	startDate: _start,
	endDate: _end,
	fintsProtocol: _protocol,
	includeFireflyFields: _firefly,
	...visible
} = defaults;

test('Get Many returns the accounts', async (t) => {
	const bank = mockBank(t, {
		accounts: async () => [
			{ ...giro, accountName: 'Girokonto', accountOwnerName: 'Erika', limitValue: 500 },
			depot,
		],
	});
	const items = await run({ operation: 'getAll' });
	assert.deepEqual(items[0], {
		json: {
			account: giro.iban,
			bank: '12345678',
			iban: giro.iban,
			bic: giro.bic,
			accountNumber: '202051',
			subAccount: null,
			name: 'Girokonto',
			owner: 'Erika',
			limit: 500,
		},
		pairedItem: { item: 0 },
	});
	assert.equal(items[1].json.account, '4711');
	assert.equal(bank.ended, 1);
});

test('Get Balance returns null for balances the bank does not report', async (t) => {
	mockBank(t, {
		balance: async (account) => ({
			account,
			productName: 'Giro',
			currency: 'EUR',
			bookedBalance: -12.5,
			availableBalance: 0,
		}),
	});
	const [balance] = await runJson({ operation: 'getBalance', excludeAccounts: '4711' });
	assert.equal(balance.bookedBalance, -12.5);
	assert.equal(balance.availableBalance, 0);
	assert.equal(balance.pendingBalance, null);
	assert.equal(balance.creditLimit, null);
});

test('Get Holdings skips accounts without securities', async (t) => {
	mockBank(t, {
		holdings: async (account) => {
			if (account === giro) throw new Error('Not a custody account');
			return [{ isin: 'DE0001234567', name: 'Fund', pieces: 3, totalValue: 30 }];
		},
	});
	const holdings = await runJson({ operation: 'getHoldings' });
	assert.equal(holdings.length, 1);
	assert.equal(holdings[0].account, '4711');
	assert.equal(holdings[0].isin, 'DE0001234567');
});

test('Get Standing Orders returns one item per order', async (t) => {
	mockBank(t, {
		standingOrders: async (account) =>
			account === giro
				? [
						{
							amount: '50.25',
							paymentPurpose: 'Rent',
							timeUnit: 'M',
							interval: 1,
							orderDay: 1,
							creditor: { name: 'Landlord', iban: 'DE1', bic: 'B' },
						},
					]
				: [],
	});
	const [order, ...others] = await runJson({ operation: 'getStandingOrders' });
	assert.equal(others.length, 0);
	assert.equal(order.amount, 50.25);
	assert.equal(order.recipientName, 'Landlord');
	assert.equal(order.lastOrderDate, null);
});

test('no standing orders are an empty result, a bank without support is an error', async (t) => {
	mockBank(t, { standingOrders: async () => [] });
	assert.deepEqual(await run({ operation: 'getStandingOrders' }), []);
	t.mock.restoreAll();
	mockBank(t, {}, { supportsStandingOrders: false });
	await assert.rejects(run({ operation: 'getStandingOrders' }), /not supported by this bank/);
});

test('an operation fails if no account can be read', async (t) => {
	const bank = mockBank(t, {
		balance: async () => {
			throw new Error('Rejected');
		},
	});
	await assert.rejects(
		run({ operation: 'getBalance' }),
		/No account data could be retrieved[\s\S]*4711: Rejected/,
	);
	assert.equal(bank.ended, 1);
});

test('the other operations do not read the parameters of Get Statements', async (t) => {
	mockBank(t, {});
	const context = createContext({ operation: 'getAll' });
	const read = [];
	context.getNodeParameter = (name, _index, fallback) => {
		read.push(name);
		if (name === 'operation') return 'getAll';
		if (name in visible) return visible[name];
		if (fallback === undefined) throw new Error(`Could not get parameter ${name}`);
		return fallback;
	};
	assert.equal((await new FintsNode().execute.call(context))[0].length, 2);
	assert.ok(!read.includes('startDate') && !read.includes('fintsProtocol'));
});

test('the selected TAN method and medium are passed to fints-lib', async (t) => {
	const bank = mockBank(t, {});
	await run({ operation: 'getAll', tanMethod: 946, tanMedium: ' My Phone ' });
	assert.equal(bank.config.tanMethodId, '946');
	assert.equal(bank.config.tanMedium, 'My Phone');

	await run({ operation: 'getAll', tanMethod: '', tanMedium: '' });
	assert.ok(!('tanMethodId' in bank.config) && !('tanMedium' in bank.config));
});

test('the TAN methods are listed without applying the current selection', async (t) => {
	let config;
	t.mock.method(PinTanClient.prototype, 'tanMethods', async function () {
		config = this.config;
		return [
			{ name: 'SecureGo plus', securityFunction: '946' },
			{ name: 'chipTAN', securityFunction: '962' },
		];
	});
	const { searchTanMethods } = new FintsNode().methods.listSearch;
	const context = createContext({ tanMethod: '900' });
	assert.deepEqual(await searchTanMethods.call(context), {
		results: [
			{ name: 'SecureGo plus (946)', value: '946' },
			{ name: 'chipTAN (962)', value: '962' },
		],
	});
	assert.ok(!('tanMethodId' in config));
	assert.equal((await searchTanMethods.call(context, 'CHIP')).results.length, 1);
	assert.equal((await searchTanMethods.call(context, '946')).results.length, 1);
});

test('the TAN media are listed for the selected TAN method', async (t) => {
	let config;
	t.mock.method(PinTanClient.prototype, 'tanMedia', async function () {
		config = this.config;
		return [{ name: 'My Phone', phoneNumber: '+49***12' }, { mediumClass: 'A' }];
	});
	const { searchTanMedia } = new FintsNode().methods.listSearch;
	assert.deepEqual(await searchTanMedia.call(createContext({ tanMethod: '946' })), {
		results: [{ name: 'My Phone (+49***12)', value: 'My Phone' }],
	});
	assert.equal(config.tanMethodId, '946');

	t.mock.method(PinTanClient.prototype, 'tanMedia', async () => {
		throw new Error('Not supported');
	});
	await assert.rejects(
		searchTanMedia.call(createContext({})),
		/TAN media could not be loaded: Not supported/,
	);
});

test('the bank list is consistent', () => {
	for (const { displayName, blz, fintsUrl } of banks) {
		assert.match(blz, /^\d{8}$/, displayName);
		assert.equal(new URL(fintsUrl).protocol, 'https:', displayName);
	}
	for (const key of ['value', 'displayName', 'blz']) {
		assert.equal(
			new Set(banks.map((bank) => bank[key])).size,
			banks.length,
			`${key} must be unique`,
		);
	}
});

test('banks which were removed from the list are explained', async () => {
	await assert.rejects(
		run({ expertMode: false, bank: 'Volksbanken' }),
		/"Volksbanken" is no longer available.*expert mode/,
	);
	await assert.rejects(run({ expertMode: false, bank: 'Other' }), /Unknown bank: Other/);
});

test('dates without a time do not shift to another day', async () => {
	const { toHoldingDetails, toStandingOrderDetails } =
		await import('../dist/nodes/FintsNode/accountData.js');
	const order = toStandingOrderDetails(
		giro,
		{ amount: 1, nextOrderDate: new Date(2026, 0, 1), lastOrderDate: new Date(Number.NaN) },
		'1',
	);
	assert.equal(order.nextOrderDate, '2026-01-01');
	assert.equal(order.lastOrderDate, null);
	const holding = toHoldingDetails(depot, { valuationDate: new Date(Date.UTC(2026, 0, 1)) }, '1');
	assert.equal(holding.valuationDate, '2026-01-01');
});
