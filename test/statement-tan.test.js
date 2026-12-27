import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DecoupledTanState, HIKAZ, PinTanClient, TanRequiredError } from 'fints-lib';
import { withDecoupledTan } from '../dist/nodes/FintsNode/FintsNode.node.js';

const MT940 = [
	':20:STARTUMS',
	':25:12345678/1',
	':28C:0',
	':60F:C260101EUR100,00',
	':61:2601020102DR50,00NMSCNONREF',
	':86:105?00X',
	':62F:C260102EUR50,00',
	'-',
	'',
].join('\r\n');

const account = {
	iban: 'DE02120300000000202051',
	bic: 'BYLADEM1001',
	accountNumber: '202051',
	blz: '12030000',
};

function response({ bookedTransactions, codes = [], touchdown } = {}) {
	return {
		returnValues: () => new Map(codes.map((code) => [code, { code }])),
		findSegments: (segment) =>
			segment === HIKAZ && bookedTransactions !== undefined ? [{ bookedTransactions }] : [],
		getTouchdowns: () => new Map(touchdown ? [['HKKAZ', touchdown]] : []),
	};
}

function tanError(decoupled = true) {
	const error = new TanRequiredError('TAN required', 'REF', 'Please approve', Buffer.alloc(0), {});
	if (decoupled) error.decoupledTanState = DecoupledTanState.INITIATED;
	return error;
}

/** Answers each request with the next entry; errors are thrown. */
function createDialog(answers, approval, tanMethods = [{ name: 'App' }]) {
	const dialog = {
		requests: [],
		approvals: 0,
		msgNo: 3,
		hikazsVersion: 7,
		hktanVersion: 7,
		supportsTransactions: true,
		tanMethods,
		async send(request) {
			this.requests.push({
				types: request.segments.map((segment) => segment.type),
				touchdown: request.segments[0].touchdown,
			});
			this.msgNo++;
			const answer = answers.shift();
			if (answer instanceof Error) throw answer;
			return answer;
		},
		async handleDecoupledTan(reference) {
			assert.equal(reference, 'REF');
			this.approvals++;
			this.msgNo++;
			return approval;
		},
	};
	return dialog;
}

const fetchStatements = (dialog) =>
	new PinTanClient({
		url: 'https://bank.example',
		name: 'user',
		pin: 'pin',
		blz: '12030000',
	}).statements(account, new Date('2026-01-01'), new Date('2026-01-31'), withDecoupledTan(dialog));

test('statements are requested with HKTAN so that the bank can ask for a TAN', async () => {
	const dialog = createDialog([response({ bookedTransactions: MT940 })]);
	assert.equal((await fetchStatements(dialog)).length, 1);
	assert.deepEqual(dialog.requests[0].types, ['HKKAZ', 'HKTAN']);
	assert.equal(dialog.approvals, 0);
});

test('statements delivered with the approval are used without a second request', async () => {
	const dialog = createDialog([tanError()], response({ bookedTransactions: MT940 }));
	const statements = await fetchStatements(dialog);
	assert.equal(statements[0].transactions.length, 1);
	assert.equal(dialog.requests.length, 1);
	assert.equal(dialog.approvals, 1);
	assert.equal(dialog.msgNo, 5, 'the message number of the original dialog is kept up to date');
});

test('further pages are fetched after the approval', async () => {
	const dialog = createDialog(
		[tanError(), response({ bookedTransactions: MT940 })],
		response({ bookedTransactions: MT940, touchdown: 'PAGE2' }),
	);
	assert.equal((await fetchStatements(dialog)).length, 2);
	assert.deepEqual(
		dialog.requests.map((request) => request.touchdown),
		[undefined, 'PAGE2'],
	);
});

test('an approval without entries (3010) does not cause a second request', async () => {
	const dialog = createDialog([tanError()], response({ codes: ['3010'] }));
	assert.deepEqual(await fetchStatements(dialog), []);
	assert.equal(dialog.requests.length, 1);
});

test('the request is repeated if the approval contains no result', async () => {
	const dialog = createDialog([tanError(), response({ bookedTransactions: MT940 })], response());
	assert.equal((await fetchStatements(dialog)).length, 1);
	assert.equal(dialog.requests.length, 2);
	assert.equal(dialog.approvals, 1);
});

test('a decoupled TAN method is sufficient to wait for the approval', async () => {
	const dialog = createDialog([tanError(false)], response({ bookedTransactions: MT940 }), [
		{ name: 'App', decoupledMaxStatusRequests: 10 },
	]);
	assert.equal((await fetchStatements(dialog)).length, 1);
	assert.equal(dialog.approvals, 1);
});

test('a TAN that has to be typed in and other errors are passed on', async () => {
	for (const error of [tanError(false), new Error('network')]) {
		const dialog = createDialog([error]);
		await assert.rejects(fetchStatements(dialog), (actual) => actual === error);
		assert.equal(dialog.approvals, 0);
	}
});
