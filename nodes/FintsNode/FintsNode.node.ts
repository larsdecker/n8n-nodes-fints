import type {
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeListSearchResult,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import {
	FinTS4Client,
	PinTanClient,
	type Dialog,
	type Request,
	type Response,
	type FinTS4ClientConfig,
	type PinTanClientConfig,
	type SEPAAccount,
	type Statement,
	type Transaction,
	type StructuredDescription,
	type TanMethod,
	TanRequiredError,
	DecoupledTanState,
	PinError,
	AuthenticationError,
	ResponseError,
	HICAZ,
	HICDB,
	HIKAZ,
	HIRMG,
	HIRMS,
	HISAL,
	HISPA,
	HIWPD,
} from 'fints-lib/';
import { HITAN } from 'fints-lib/dist/segments/hitan';
import {
	toAccountDetails,
	toBalanceDetails,
	toHoldingDetails,
	toStandingOrderDetails,
} from './accountData';
import banks from './banks.json';
import { createTransactionIds } from './transactionId';

// Build dropdown options from banks.json for the UI
const bankOptions = banks.map((b) => ({ name: b.displayName, value: b.value }));

// Create a lookup map for quick access to bank configuration by bank identifier
const bankMap: Record<string, { blz: string; fintsUrl: string }> = banks.reduce(
	(acc, b) => {
		acc[b.value] = { blz: b.blz, fintsUrl: b.fintsUrl };
		return acc;
	},
	{} as Record<string, { blz: string; fintsUrl: string }>,
);

// Default period for fetching statements when no date range is specified
const DEFAULT_LOOKBACK_DAYS = 14;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

// Bank code (BLZ) must be exactly 8 digits
const BLZ_PATTERN = /^\d{8}$/;

// Return codes for a wrong PIN (9340, 9942) and a locked access (9910, 9930, 9931)
const LOGIN_REJECTED_CODES = new Set(['9340', '9910', '9930', '9931', '9942']);

// Logins the bank rejected, by execution. An AI agent or "Retry On Fail" would otherwise repeat
// the login with the same wrong PIN until the bank locks the access.
const rejectedLogins = new Set<string>();
const MAX_REJECTED_LOGINS = 1000;

// Parameters which decide where the PIN is sent to
const CONNECTION_PARAMETERS = { bank: 'Select Bank', fintsUrl: 'FinTS Server URL' };
const FROM_AI_PATTERN = /\$fromAI\s*\(/i;

// Offered by earlier versions, although there is no server for them to connect to
const UNAVAILABLE_BANKS = [
	'BayernLB',
	'DZ Bank',
	'Helaba',
	'KfW',
	'NRW Bank',
	'PSD Bank',
	'Santander',
	'Volksbanken',
];

type Operation = 'getStatements' | 'getAll' | 'getBalance' | 'getHoldings' | 'getStandingOrders';
type OutputMode = 'account' | 'transaction';

type ParameterReader = (name: string) => unknown;

type BankConfiguration = { blz: string; fintsUrl: string };
type FintsProtocol = '3.0' | '4.1' | 'auto';
type ResolvedFintsProtocol = '3.0' | '4.1';

interface FireflyFields extends IDataObject {
	transactionId?: string;
	transactionType?: string;
	description?: string;
	date?: string | Date;
	sendingAccount?: string;
	targetAccount?: string;
	notes?: string;
	endToEndRef?: string;
}

interface TransactionSummary extends IDataObject {
	id: string;
	currency: string | null;
	amount: number;
	valueDate: string | Date;
	text?: string;
	reference?: string;
	isCredit: boolean;
	isExpense: boolean;
	firefly?: FireflyFields;
}

interface AccountSummary extends IDataObject {
	account: string | null;
	bank: string;
	balance: number | null;
	currency: string | null;
	transactions: TransactionSummary[];
}

interface DateRange {
	startDate: Date;
	endDate: Date;
}

interface FintsRequestMetadata {
	config: PinTanClientConfig;
	bankCode: string;
	dateRange?: DateRange;
	protocol: FintsProtocol;
}

interface ResolvedFintsRequestMetadata extends Omit<FintsRequestMetadata, 'protocol'> {
	protocol: ResolvedFintsProtocol;
}

type FintsCredentialData = { userId: string; pin: string };

/**
 * Builds the client configuration from the credentials and the parameters of the node.
 * @param context - The execution context or the context of a list in the editor
 * @param credentials - The credentials of the user
 * @param readParameter - Reads the value of a node parameter
 * @param itemIndex - The index of the current item, missing in the editor
 */
function buildClientConfig(
	context: IExecuteFunctions | ILoadOptionsFunctions,
	credentials: FintsCredentialData,
	readParameter: ParameterReader,
	itemIndex?: number,
): PinTanClientConfig {
	const { blz, fintsUrl } = resolveBankConfiguration(context, readParameter, itemIndex);
	const fintsProductId = ((readParameter('fintsProductId') as string) || '').trim();
	const tanMethodId = String(readParameter('tanMethod') || '').trim();
	const tanMedium = String(readParameter('tanMedium') || '').trim();

	return {
		url: fintsUrl,
		name: credentials.userId,
		pin: credentials.pin,
		blz,
		...(fintsProductId !== '' ? { productId: fintsProductId } : {}),
		...(tanMethodId !== '' ? { tanMethodId } : {}),
		...(tanMedium !== '' ? { tanMedium } : {}),
	};
}

/**
 * Prevents that an AI agent chooses the server which receives the PIN, as the agent could be
 * manipulated by the content it reads, e.g. by the text of a transaction.
 */
function assertConnectionNotSetByAi(context: IExecuteFunctions, itemIndex: number): void {
	const node = context.getNode();
	for (const [name, displayName] of Object.entries(CONNECTION_PARAMETERS)) {
		const value = node.parameters?.[name];
		if (typeof value === 'string' && FROM_AI_PATTERN.test(value)) {
			throw new NodeOperationError(
				node,
				`"${displayName}" must not be set by the AI model, because your PIN is sent to this address. Enter a fixed value.`,
				{ itemIndex },
			);
		}
	}
}

/**
 * Builds the metadata required for a FinTS request, including client configuration and date range.
 * @param context - The execution context
 * @param itemIndex - The index of the current item being processed
 * @param operation - The selected operation
 * @returns Promise resolving to the FinTS request metadata
 */
async function buildFintsRequestMetadata(
	context: IExecuteFunctions,
	itemIndex: number,
	operation: Operation,
): Promise<FintsRequestMetadata> {
	assertConnectionNotSetByAi(context, itemIndex);
	const credentials = await context.getCredentials<FintsCredentialData>('fintsApi', itemIndex);
	const config = buildClientConfig(
		context,
		credentials,
		(name) => context.getNodeParameter(name, itemIndex, '', { extractValue: true }),
		itemIndex,
	);

	if (operation !== 'getStatements') {
		// The other operations are only available with FinTS 3.0 and have no date range.
		return { config, bankCode: config.blz, protocol: '3.0' };
	}

	return {
		config,
		bankCode: config.blz,
		dateRange: resolveDateRange(context, itemIndex),
		protocol: context.getNodeParameter('fintsProtocol', itemIndex, '3.0') as FintsProtocol,
	};
}

function createFinTS4ClientConfig(config: PinTanClientConfig): FinTS4ClientConfig {
	return {
		blz: config.blz,
		name: config.name,
		pin: config.pin,
		url: config.url,
		productId: config.productId,
		debug: config.debug,
		timeout: config.timeout,
		maxRetries: config.maxRetries,
		retryDelay: config.retryDelay,
		preferredHbciVersion: '4.1',
	};
}

/**
 * Resolves the bank configuration (BLZ and FinTS URL) from node parameters.
 * In expert mode, uses manually entered values. Otherwise, uses predefined bank settings.
 * @param context - The execution context or the context of a list in the editor
 * @param readParameter - Reads the value of a node parameter
 * @param itemIndex - The index of the current item, missing in the editor
 * @returns Bank configuration with BLZ and FinTS URL
 * @throws NodeOperationError if configuration is invalid or bank is not found
 */
function resolveBankConfiguration(
	context: IExecuteFunctions | ILoadOptionsFunctions,
	readParameter: ParameterReader,
	itemIndex?: number,
): BankConfiguration {
	const expertMode = readParameter('expertMode') === true;

	if (expertMode) {
		const blz = ((readParameter('blz') as string) || '').trim();
		const fintsUrl = ((readParameter('fintsUrl') as string) || '').trim();

		if (blz === '' || fintsUrl === '') {
			throw new NodeOperationError(
				context.getNode(),
				'BLZ and FinTS URL are required when expert mode is enabled.',
				{ itemIndex },
			);
		}

		// Validate BLZ format (should be 8 digits)
		if (!BLZ_PATTERN.test(blz)) {
			throw new NodeOperationError(context.getNode(), 'BLZ must be exactly 8 digits.', {
				itemIndex,
			});
		}

		// Validate FinTS URL format - must be a valid URL with protocol
		const urlPattern = /^https?:\/\/.+/i;
		if (!urlPattern.test(fintsUrl)) {
			throw new NodeOperationError(
				context.getNode(),
				'FinTS URL must be a valid URL starting with http:// or https://.',
				{ itemIndex },
			);
		}

		return { blz, fintsUrl };
	}

	const bank = readParameter('bank') as string;
	const configuration = bankMap[bank];

	if (!configuration && UNAVAILABLE_BANKS.includes(bank)) {
		throw new NodeOperationError(
			context.getNode(),
			`"${bank}" is no longer available, because the address stored for it did not work. Select your bank from the list, or enable expert mode and enter the bank code and the FinTS URL of your bank. See the README for the addresses of the Volksbanken.`,
			{ itemIndex },
		);
	}

	if (!configuration) {
		throw new NodeOperationError(
			context.getNode(),
			`Unknown bank: ${bank}. Please select a valid bank from the list or use expert mode.`,
			{ itemIndex },
		);
	}

	return configuration;
}

/**
 * Resolves and validates the date range for fetching account statements.
 * If not specified, defaults to 14 days lookback period ending today.
 * @param context - The execution context
 * @param itemIndex - The index of the current item being processed
 * @returns Object containing validated start and end dates
 * @throws NodeOperationError if start date is after end date
 */
function resolveDateRange(context: IExecuteFunctions, itemIndex: number): DateRange {
	const startDateValue = (context.getNodeParameter('startDate', itemIndex) as string) || '';
	const endDateValue = (context.getNodeParameter('endDate', itemIndex) as string) || '';

	const endDate =
		endDateValue !== ''
			? parseDateParameter(context, endDateValue, 'End Date', itemIndex)
			: new Date();

	const startDate =
		startDateValue !== ''
			? parseDateParameter(context, startDateValue, 'Start Date', itemIndex)
			: new Date(endDate.getTime() - DEFAULT_LOOKBACK_DAYS * MILLISECONDS_PER_DAY);

	if (startDate > endDate) {
		throw new NodeOperationError(
			context.getNode(),
			'Start Date must be before or equal to End Date.',
			{ itemIndex },
		);
	}

	return { startDate, endDate };
}

function describeDateRange(dateRange?: DateRange): string {
	if (!dateRange) {
		return 'No date range';
	}
	const [start, end] = [dateRange.startDate, dateRange.endDate].map(
		(date) => date.toISOString().split('T')[0],
	);
	return `Date range: ${start} to ${end}`;
}

/**
 * Parses a date parameter string into a Date object with validation.
 * @param context - The execution context
 * @param value - The date string to parse
 * @param parameterName - Name of the parameter (for error messages)
 * @param itemIndex - The index of the current item being processed
 * @returns Parsed Date object
 * @throws NodeOperationError if the date string is invalid
 */
function parseDateParameter(
	context: IExecuteFunctions,
	value: string,
	parameterName: string,
	itemIndex: number,
): Date {
	const date = new Date(value);

	if (Number.isNaN(date.getTime())) {
		throw new NodeOperationError(context.getNode(), `${parameterName} must be a valid date.`, {
			itemIndex,
		});
	}

	return date;
}

/**
 * Some banks (e.g. Sparda with SpardaSecure) send return code 0030 for a push-TAN
 * without the SCA indicator codes 3956/3076 that fints-lib uses to set
 * decoupledTanState. The TAN method itself is the authoritative indicator:
 * tanProcess="2" or decoupledMaxStatusRequests defined means decoupled flow.
 */
function hasDecoupledTanMethod(tanMethods: TanMethod[]): boolean {
	return tanMethods.some((m) => m.decoupledMaxStatusRequests !== undefined || m.tanProcess === '2');
}

function getReturnValues(response: Response) {
	return [...response.findSegments(HIRMG), ...response.findSegments(HIRMS)].flatMap((segment) =>
		Array.from(segment.returnValues.values()),
	);
}

/** Whether the bank refused the login, e.g. because of a wrong PIN or a locked access. */
function isLoginRejected(error: unknown): boolean {
	if (error instanceof PinError || error instanceof AuthenticationError) {
		return true;
	}
	const codes =
		error instanceof ResponseError
			? getReturnValues(error.response).map(({ code }) => code)
			: [(error as { code?: unknown } | undefined)?.code];
	return codes.some((code) => LOGIN_REJECTED_CODES.has(String(code)));
}

function rememberRejectedLogin(login: string): void {
	rejectedLogins.add(login);
	if (rejectedLogins.size > MAX_REJECTED_LOGINS) {
		const [oldest] = rejectedLogins;
		rejectedLogins.delete(oldest);
	}
}

export function formatFinTSError(error: unknown): string {
	if (error instanceof ResponseError) {
		const returnValues = getReturnValues(error.response).map(
			({ code, message }) => `[${code}] ${message}`,
		);
		if (returnValues.length > 0) {
			return returnValues.join('; ');
		}
	}

	return error instanceof Error ? error.message : String(error);
}

/**
 * Creates and fully authenticates a FinTS 3.0 dialog ready for use with accounts/statements.
 *
 * Handles two distinct decoupled TAN scenarios at init time:
 *
 * 1. Standard 0030 flow: `dialog.init()` throws `TanRequiredError` when the bank responds
 *    with return code 0030 alongside 3956/3076 or a decoupled TAN method. The error carries
 *    the transaction reference from HITAN. We poll until the user confirms in the app, then
 *    return the now-authenticated dialog (no re-init needed).
 *
 * 2. Sparda Bank (3955) flow: `dialog.init()` returns *successfully* with return code 3955
 *    ("Sicherheitsfreigabe erfolgt über anderen Kanal") + HITAN, but *without* 0030. The
 *    library treats 3xxx codes as warnings and returns normally, which would let HKSPA/HKKAZ
 *    fire before the push is confirmed and fail with 9050/9800. We detect the HITAN segment
 *    in the init response and poll before any further request is sent.
 *
 * Sharing the authenticated dialog across all subsequent accounts() and statements() calls
 * avoids triggering a new push notification per request (which would happen if each call
 * did its own sync+init).
 */
async function initFinTs3Dialog(
	client: PinTanClient,
	logCallback?: (msg: string) => void,
): Promise<Dialog> {
	const dialog = client.createDialog();
	await dialog.sync();

	let initResponse: Response;
	try {
		initResponse = await dialog.init();
	} catch (error) {
		if (error instanceof TanRequiredError) {
			const isDecoupled =
				error.isDecoupledTan() ||
				(error.dialog?.tanMethods?.length > 0 && hasDecoupledTanMethod(error.dialog.tanMethods));
			if (isDecoupled) {
				if (!error.isDecoupledTan()) {
					error.decoupledTanState = DecoupledTanState.INITIATED;
				}
				logCallback?.(
					`Decoupled TAN challenge in init (0030): "${error.challengeText}". Polling for app confirmation...`,
				);
				await error.dialog.handleDecoupledTan(
					error.transactionReference,
					error.challengeText,
					(status) => {
						logCallback?.(
							`Decoupled TAN status: ${status.state} (attempt ${status.statusRequestCount})`,
						);
					},
				);
				logCallback?.('Decoupled TAN confirmed. Proceeding...');
				return error.dialog;
			}
		}
		throw error;
	}

	// Sparda Bank scenario: init returned 3955 + HITAN without 0030.
	// 3955 = "Sicherheitsfreigabe erfolgt über anderen Kanal" (approval via other channel).
	// 3956 = SCA pending (standard indicator, may also appear without 0030 at some banks).
	const rvMap = initResponse.returnValues();
	const hitan = initResponse.findSegment(HITAN);

	if (hitan?.transactionReference && (rvMap.has('3955') || rvMap.has('3956'))) {
		const code = rvMap.has('3956') ? '3956' : '3955';
		const challengeText = hitan.challengeText ?? '';
		logCallback?.(
			`Decoupled TAN challenge in init response (code ${code}): "${challengeText}". Polling for app confirmation...`,
		);
		await dialog.handleDecoupledTan(hitan.transactionReference, challengeText, (status) => {
			logCallback?.(`Decoupled TAN status: ${status.state} (attempt ${status.statusRequestCount})`);
		});
		logCallback?.('Decoupled TAN confirmed. Proceeding...');
	}

	return dialog;
}

/**
 * Whether the response to an approved request already contains its result. Code 3010 means
 * that the bank processed the request but has no entries to report.
 */
function containsRequestResult(response: Response): boolean {
	return (
		response.returnValues().has('3010') ||
		response.findSegments(HISPA).length > 0 ||
		response.findSegments(HIKAZ).length > 0 ||
		response.findSegments(HICAZ).length > 0 ||
		response.findSegments(HISAL).length > 0 ||
		response.findSegments(HICDB).length > 0 ||
		response.findSegments(HIWPD).length > 0
	);
}

/**
 * Wraps an existing session dialog so that `send()` transparently handles a decoupled TAN
 * challenge (return code 0030 or 3955) for the requests following the login.
 *
 * The bank delivers the result of the original request together with the confirmation, so that
 * response is handed to fints-lib as the answer to the request. Sending the request again would
 * be a new order, for which the bank may ask for another approval. It is only repeated if the
 * bank confirmed the approval without delivering a result.
 *
 * All other access goes to the original dialog, which keeps track of the message numbers. The
 * caller owns that dialog and is responsible for ending it.
 */
export function withDecoupledTan(dialog: Dialog, logCallback?: (msg: string) => void): Dialog {
	const send = async (request: Request): Promise<Response> => {
		try {
			return await dialog.send(request);
		} catch (error) {
			if (
				!(error instanceof TanRequiredError) ||
				!(error.isDecoupledTan() || hasDecoupledTanMethod(dialog.tanMethods ?? []))
			) {
				throw error;
			}
			logCallback?.(
				`Decoupled TAN challenge: "${error.challengeText}". Polling for app confirmation...`,
			);
			const response = await dialog.handleDecoupledTan(
				error.transactionReference,
				error.challengeText,
				(status) => {
					logCallback?.(
						`Decoupled TAN status: ${status.state} (attempt ${status.statusRequestCount})`,
					);
				},
			);
			if (containsRequestResult(response)) {
				logCallback?.('Decoupled TAN confirmed. Proceeding...');
				return response;
			}
			logCallback?.('Decoupled TAN confirmed without a result. Repeating request...');
			return await dialog.send(request);
		}
	};

	return new Proxy(dialog, {
		get: (target, property) => (property === 'send' ? send : Reflect.get(target, property)),
	});
}

/**
 * Executes a FinTS operation and transparently handles decoupled TAN (push TAN / AppTAN)
 * authentication challenges that require polling for user approval on a separate device.
 *
 * When a bank uses decoupled TAN (tanProcess="2" per FinTS 3.0 PINTAN), the server sends
 * a push notification to the user's device. The client must poll the server until the user
 * approves the request. Once approved, the original operation is retried using the existing
 * authenticated dialog.
 *
 * @param operation - The FinTS operation to execute (e.g. `() => client.accounts()`)
 * @param retryWithDialog - Callback that retries the operation with the confirmed dialog
 * @param client - The FinTS client instance used to handle the TAN challenge
 * @param logCallback - Optional callback to emit log messages during polling
 * @returns Promise resolving to the operation result
 * @throws {DecoupledTanError} if the polling times out or is rejected
 * @throws {TanRequiredError} for non-decoupled TAN challenges (manual TAN entry required)
 */
async function executeWithDecoupledTan<T>(
	operation: () => Promise<T>,
	retryWithDialog: (dialog: import('fints-lib/').Dialog) => Promise<T>,
	client: PinTanClient,
	logCallback?: (message: string) => void,
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof TanRequiredError && error.isDecoupledTan()) {
			const dialog = error.dialog;
			logCallback?.(
				`Decoupled TAN challenge received: "${error.challengeText}". Polling for user approval...`,
			);
			try {
				await client.handleDecoupledTanChallenge(error, (status) => {
					logCallback?.(
						`Decoupled TAN status: ${status.state} (attempt ${status.statusRequestCount})`,
					);
				});
				logCallback?.('Decoupled TAN confirmed. Retrying original request...');
				return await retryWithDialog(dialog);
			} finally {
				if (dialog) {
					try {
						await dialog.end();
					} catch (endError) {
						logCallback?.(
							`Failed to end FinTS dialog after decoupled TAN flow: ${String(endError)}`,
						);
					}
				}
			}
		}
		throw error;
	}
}

/**
 * Collects account summaries for all provided accounts by fetching their statements.
 * Errors for individual accounts are logged but don't stop processing of other accounts.
 * @param context - The execution context
 * @param itemIndex - Index of the input item being processed, used to attribute errors
 * @param client - The FinTS client instance
 * @param accounts - Array of SEPA accounts to process
 * @param metadata - FinTS request metadata including date range
 * @param includeFireflyFields - Whether to include Firefly III compatible fields
 * @param debugLogs - Optional array to collect debug messages
 * @returns Promise resolving to array of account summaries
 */
async function collectAccountSummaries(
	context: IExecuteFunctions,
	itemIndex: number,
	client: PinTanClient | FinTS4Client,
	accounts: SEPAAccount[],
	metadata: ResolvedFintsRequestMetadata,
	includeFireflyFields: boolean,
	debugLogs?: string[],
	existingDialog?: Dialog,
): Promise<AccountSummary[]> {
	if (metadata.protocol === '4.1' && client instanceof PinTanClient) {
		throw new NodeOperationError(
			context.getNode(),
			'Unexpected internal state: FinTS 4.1 mode was selected but a FinTS 3.0 client was created. Please report this as a bug.',
			{ itemIndex },
		);
	}
	if (metadata.protocol === '3.0' && client instanceof FinTS4Client) {
		throw new NodeOperationError(
			context.getNode(),
			'Unexpected internal state: FinTS 3.0 mode was selected but a FinTS 4.1 client was created. Please report this as a bug.',
			{ itemIndex },
		);
	}

	const { dateRange } = metadata;
	if (!dateRange) {
		throw new NodeOperationError(
			context.getNode(),
			'Unexpected internal state: The date range is missing. Please report this as a bug.',
			{ itemIndex },
		);
	}
	const { startDate, endDate } = dateRange;

	// Helper function to add debug logs only when debugLogs array is provided
	const addDebugLog = (message: string): void => {
		if (debugLogs) {
			debugLogs.push(message);
		}
	};

	return await collectForAccounts(
		context,
		itemIndex,
		accounts,
		'statements',
		addDebugLog,
		async (account) => {
			const accountId = account.iban || account.accountNumber || 'unknown';
			let statements: Statement[];
			if (metadata.protocol === '4.1') {
				statements = await client.statements(account, startDate, endDate);
			} else {
				const pinTanClient = client as PinTanClient;
				const log = (message: string) => {
					addDebugLog(message);
					context.logger.info(message);
				};
				if (existingDialog) {
					// Reuse the authenticated session dialog — avoids a new sync+init per account
					// which would trigger a new push notification on banks like Sparda.
					statements = await pinTanClient.statements(
						account,
						startDate,
						endDate,
						withDecoupledTan(existingDialog, log),
					);
				} else {
					statements = await executeWithDecoupledTan(
						() => pinTanClient.statements(account, startDate, endDate),
						(dialog) => pinTanClient.statements(account, startDate, endDate, dialog),
						pinTanClient,
						log,
					);
				}
			}
			const summary = toAccountSummary(
				account,
				statements,
				metadata.bankCode,
				includeFireflyFields,
			);

			const transactionCount = summary.transactions.length;
			addDebugLog(`Found ${transactionCount} transaction(s) for account ${accountId}`);
			context.logger.info(`Found ${transactionCount} transaction(s) for account ${accountId}`);
			return [summary];
		},
	);
}

/**
 * Fetches data for each account. The failure of an account is logged and does not stop the
 * others, but the operation fails if no account could be read at all.
 * @param context - The execution context
 * @param itemIndex - Index of the input item being processed, used to attribute errors
 * @param accounts - Array of SEPA accounts to process
 * @param subject - What is fetched, used in messages
 * @param addDebugLog - Adds a message to the debug logs
 * @param fetch - Fetches the data of a single account
 * @returns Promise resolving to the data of all accounts
 */
async function collectForAccounts<T>(
	context: IExecuteFunctions,
	itemIndex: number,
	accounts: SEPAAccount[],
	subject: string,
	addDebugLog: (message: string) => void,
	fetch: (account: SEPAAccount) => Promise<T[]>,
): Promise<T[]> {
	const results: T[] = [];
	const failures: string[] = [];

	for (const account of accounts) {
		const accountId = account.iban || account.accountNumber || 'unknown';
		try {
			addDebugLog(`Fetching ${subject} for account ${accountId}...`);
			context.logger.info(`Fetching ${subject} for account ${accountId}`);
			results.push(...(await fetch(account)));
		} catch (error) {
			const errorMsg = `Failed to fetch ${subject} for account ${accountId}: ${formatFinTSError(error)}`;
			failures.push(errorMsg);
			context.logger.warn(errorMsg);
			addDebugLog(`⚠️ ${errorMsg}`);
		}
	}

	if (failures.length > 0 && failures.length === accounts.length) {
		throw new NodeOperationError(
			context.getNode(),
			`No account data could be retrieved. All accounts may have failed.\n\n${failures.join('\n')}`,
			{ itemIndex },
		);
	}

	return results;
}

/**
 * Fetches the data of all operations except for the statements, using the session dialog.
 */
async function collectAccountData(
	context: IExecuteFunctions,
	itemIndex: number,
	operation: Exclude<Operation, 'getStatements'>,
	client: PinTanClient,
	accounts: SEPAAccount[],
	bankCode: string,
	dialog: Dialog,
	addDebugLog: (message: string) => void,
): Promise<IDataObject[]> {
	if (operation === 'getAll') {
		return accounts.map((account) => toAccountDetails(account, bankCode));
	}

	const session = withDecoupledTan(dialog, (message) => {
		addDebugLog(message);
		context.logger.info(message);
	});

	if (operation === 'getBalance') {
		return await collectForAccounts(
			context,
			itemIndex,
			accounts,
			'balance',
			addDebugLog,
			async (account) => [toBalanceDetails(await client.balance(account, session), bankCode)],
		);
	}

	if (operation === 'getHoldings') {
		return await collectForAccounts(
			context,
			itemIndex,
			accounts,
			'holdings',
			addDebugLog,
			async (account) =>
				(await client.holdings(account, session)).map((holding) =>
					toHoldingDetails(account, holding, bankCode),
				),
		);
	}

	if (!dialog.supportsStandingOrders) {
		throw new NodeOperationError(
			context.getNode(),
			'Standing orders are not supported by this bank.',
			{ itemIndex },
		);
	}
	return await collectForAccounts(
		context,
		itemIndex,
		accounts,
		'standing orders',
		addDebugLog,
		async (account) =>
			(await client.standingOrders(account, session)).map((standingOrder) =>
				toStandingOrderDetails(account, standingOrder, bankCode),
			),
	);
}

/**
 * Turns account summaries into one entry per transaction.
 */
function toTransactionItems(summaries: AccountSummary[]): IDataObject[] {
	return summaries.flatMap(({ account, bank, transactions }) =>
		transactions.map(({ id, ...transaction }) => ({ id, account, bank, ...transaction })),
	);
}

/**
 * Creates a client for the lists in the editor, which only support FinTS 3.0.
 */
async function createEditorClient(
	context: ILoadOptionsFunctions,
	ignoredParameters: string[],
): Promise<PinTanClient> {
	const credentials = await context.getCredentials<FintsCredentialData>('fintsApi');
	return new PinTanClient(
		buildClientConfig(context, credentials, (name) =>
			ignoredParameters.includes(name)
				? ''
				: context.getCurrentNodeParameter(name, { extractValue: true }),
		),
	);
}

/**
 * Filters the entries of a list in the editor by the search term.
 */
function toSearchResult(
	results: INodeListSearchResult['results'],
	filter?: string,
): INodeListSearchResult {
	const term = (filter ?? '').trim().toLowerCase();
	return {
		results: results.filter(
			({ name, value }) =>
				name.toLowerCase().includes(term) || String(value).toLowerCase().includes(term),
		),
	};
}

/**
 * Finds the closing balance with the latest date. Banks do not agree on the order of the
 * statements. For several statements of the same day the last one is used.
 */
function findLatestClosingBalance(
	statements: Statement[],
): Statement['closingBalance'] | undefined {
	return statements
		.map((statement) => statement.closingBalance)
		.filter((balance) => balance !== undefined && balance !== null)
		.reduce<Statement['closingBalance'] | undefined>(
			(latest, balance) =>
				!latest || (balance.date ?? '') >= (latest.date ?? '') ? balance : latest,
			undefined,
		);
}

/**
 * Converts a SEPA account and its statements into a standardized account summary.
 * @param account - The SEPA account information
 * @param statements - Array of account statements
 * @param bankCode - The bank code (BLZ)
 * @param includeFireflyFields - Whether to include Firefly III compatible fields
 * @returns Standardized account summary with balance and transactions
 */
function toAccountSummary(
	account: SEPAAccount,
	statements: Statement[],
	bankCode: string,
	includeFireflyFields: boolean,
): AccountSummary {
	const closingBalance = findLatestClosingBalance(statements);
	// The value itself is unsigned, only the debit/credit mark indicates an overdrawn account.
	const balance = closingBalance
		? closingBalance.isCredit || closingBalance.value === 0
			? closingBalance.value
			: -closingBalance.value
		: null;
	const currency = closingBalance?.currency ?? null;
	const accountIdentifier = account.iban || account.accountNumber || null;
	// Many banks send one statement per booking day, so the transactions of all of them are needed.
	const transactions = mapTransactions(
		statements.flatMap((statement) => statement.transactions),
		accountIdentifier,
		includeFireflyFields,
	);

	return {
		account: accountIdentifier,
		bank: bankCode,
		balance,
		currency,
		transactions,
	};
}

/**
 * Maps FinTS transaction objects to standardized transaction summaries with optional Firefly III compatible fields.
 * Credits are positive, debits are negative in the amount field.
 * @param transactions - Array of FinTS transactions
 * @param accountIdentifier - The IBAN or account number of the current account
 * @param includeFireflyFields - Whether to include Firefly III compatible fields in a nested object
 * @returns Array of standardized transaction summaries
 */
function mapTransactions(
	transactions: Transaction[],
	accountIdentifier: string | null,
	includeFireflyFields: boolean,
): TransactionSummary[] {
	const ids = createTransactionIds(accountIdentifier, transactions);

	return transactions.map((transaction, index) => {
		const text = resolveTransactionText(transaction.descriptionStructured);
		const structured = transaction.descriptionStructured;

		const result: TransactionSummary = {
			id: ids[index],
			currency: transaction.currency ?? null,
			amount: transaction.isCredit ? transaction.amount : -transaction.amount,
			valueDate: transaction.valueDate,
			text,
			reference: transaction.bankReference,
			isCredit: transaction.isCredit,
			// The value of fints-lib depends on the booking code and is also true for incoming payments.
			isExpense: !transaction.isCredit,
		};

		// Only include Firefly III fields if requested
		if (includeFireflyFields) {
			const isWithdrawal = !transaction.isCredit;

			// Determine transaction type for Firefly III
			const transactionType = transaction.isCredit ? 'deposit' : 'withdrawal';

			// Extract sender and target accounts based on transaction direction
			const counterpartyIban = structured?.iban;
			const sendingAccount = isWithdrawal ? accountIdentifier : counterpartyIban;
			const targetAccount = isWithdrawal ? counterpartyIban : accountIdentifier;

			// Extract end-to-end reference (SEPA CT ID)
			const endToEndRef = structured?.reference?.endToEndRef;

			// Build notes from available reference information
			const noteParts: string[] = [];
			if (structured?.reference?.customerRef) {
				noteParts.push(`Customer Ref: ${structured.reference.customerRef}`);
			}
			if (structured?.reference?.mandateRef) {
				noteParts.push(`Mandate Ref: ${structured.reference.mandateRef}`);
			}
			if (structured?.reference?.creditorId) {
				noteParts.push(`Creditor ID: ${structured.reference.creditorId}`);
			}
			if (structured?.primaNota) {
				noteParts.push(`Prima Nota: ${structured.primaNota}`);
			}
			const notes = noteParts.length > 0 ? noteParts.join(', ') : undefined;

			result.firefly = {
				transactionId: transaction.id,
				transactionType,
				description: text,
				date: transaction.valueDate,
				sendingAccount: sendingAccount || undefined,
				targetAccount: targetAccount || undefined,
				notes,
				endToEndRef,
			};
		}

		return result;
	});
}

/**
 * Extracts readable text from a structured transaction description.
 * Prefers the name field if available, otherwise falls back to text field.
 * @param description - Structured description from FinTS transaction
 * @returns Descriptive text or undefined if no description available
 */
function resolveTransactionText(description?: StructuredDescription): string | undefined {
	if (!description) {
		return undefined;
	}

	const name = description.name?.trim();

	if (name && name !== '') {
		return name;
	}

	return description.text;
}

export class FintsNode implements INodeType {
	description: INodeTypeDescription = {
		credentials: [
			{
				name: 'fintsApi',
				required: true,
			},
		],
		defaults: {
			name: 'FinTS Account Balance',
		},
		description:
			'Reads balances, transactions, holdings and standing orders of German bank accounts via FinTS/HBCI',
		displayName: 'FinTS Account Balance',
		icon: 'file:fintsNodeLogo.svg',
		group: ['transform'],
		inputs: [NodeConnectionTypes.Main],
		name: 'fintsNode',
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				default: 'account',
				noDataExpression: true,
				options: [
					{
						name: 'Account',
						value: 'account',
					},
				],
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				default: 'getStatements',
				noDataExpression: true,
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
				options: [
					{
						name: 'Get Balance',
						value: 'getBalance',
						action: 'Get the balance of bank accounts',
						description:
							'Retrieve the booked, pending and available balance of the accounts without transactions',
					},
					{
						name: 'Get Holdings',
						value: 'getHoldings',
						action: 'Get the holdings of custody accounts',
						description: 'Retrieve the securities of the custody accounts',
					},
					{
						name: 'Get Many',
						value: 'getAll',
						action: 'Get many bank accounts',
						description: 'Retrieve the list of accounts without balances and transactions',
					},
					{
						name: 'Get Standing Orders',
						value: 'getStandingOrders',
						action: 'Get the standing orders of bank accounts',
						description: 'Retrieve the standing orders of the accounts',
					},
					{
						name: 'Get Statements',
						value: 'getStatements',
						action: 'Get the balance and transactions of bank accounts',
						description:
							'Retrieve balances and recent transactions for the connected FinTS accounts',
					},
				],
			},
			{
				displayName: 'FinTS Protocol',
				name: 'fintsProtocol',
				type: 'options',
				default: '3.0',
				description:
					'Select the FinTS protocol. "Auto-Detect" probes for FinTS 4.1 first and falls back to 3.0. FinTS 3.0 is stable and compatible with virtually all German banks. FinTS 4.1 is experimental and only supported by a small number of banks.',
				options: [
					{
						name: 'FinTS 3.0 (Stable)',
						value: '3.0',
					},
					{
						name: 'FinTS 4.1 (Experimental)',
						value: '4.1',
					},
					{
						name: 'Auto-Detect (Prefers 4.1, Falls Back to 3.0)',
						value: 'auto',
					},
				],
				displayOptions: {
					show: {
						resource: ['account'],
						operation: ['getStatements'],
					},
				},
			},
			{
				displayName: 'Select Bank',
				name: 'bank',
				type: 'options',
				default: 'ING',
				description: 'Select your bank. BLZ and FinTS URL will be set automatically.',
				options: bankOptions,
				displayOptions: {
					show: {
						resource: ['account'],
						expertMode: [false],
					},
				},
			},
			{
				displayName: 'Expert Mode: Enter BLZ and FinTS URL Manually',
				name: 'expertMode',
				type: 'boolean',
				default: false,
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
			{
				displayName: 'Bank Code (BLZ)',
				name: 'blz',
				type: 'string',
				default: '',
				displayOptions: {
					show: {
						resource: ['account'],
						expertMode: [true],
					},
				},
			},
			{
				displayName: 'FinTS Server URL',
				name: 'fintsUrl',
				type: 'string',
				default: '',
				displayOptions: {
					show: {
						resource: ['account'],
						expertMode: [true],
					},
				},
			},
			{
				displayName: 'FinTS Registration Number',
				name: 'fintsProductId',
				type: 'string',
				default: '',
				description:
					'Some banks require an official FinTS Product Registration ID to access their FinTS interface. This node does not provide one by default, so leave the field empty first and only set your own registered ID if your bank requires it, for example after error 9050. You can request a Product ID at https://www.fints.org/de/hersteller/produktregistrierung.',
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
			{
				displayName: 'Start Date',
				name: 'startDate',
				type: 'dateTime',
				default: '',
				description: 'Fetch statements starting from this date. Defaults to 14 days ago.',
				displayOptions: {
					show: {
						resource: ['account'],
						operation: ['getStatements'],
					},
				},
			},
			{
				displayName: 'End Date',
				name: 'endDate',
				type: 'dateTime',
				default: '',
				description: 'Fetch statements up to this date. Defaults to today.',
				displayOptions: {
					show: {
						resource: ['account'],
						operation: ['getStatements'],
					},
				},
			},
			{
				displayName: 'Output',
				name: 'outputMode',
				type: 'options',
				default: 'account',
				description: 'Whether to return the transactions grouped by account or individually',
				options: [
					{
						name: 'One Item per Account',
						value: 'account',
						description: 'Balance of the account with a list of its transactions',
					},
					{
						name: 'One Item per Transaction',
						value: 'transaction',
						description:
							'Each transaction individually, with an ID to recognize it in later executions. The balance is not included.',
					},
				],
				displayOptions: {
					show: {
						resource: ['account'],
						operation: ['getStatements'],
					},
				},
			},
			{
				displayName: 'Include Firefly III Fields',
				name: 'includeFireflyFields',
				type: 'boolean',
				default: false,
				description:
					'Whether to include additional fields in a nested "firefly" object for direct integration with Firefly III personal finance software',
				displayOptions: {
					show: {
						resource: ['account'],
						operation: ['getStatements'],
					},
				},
			},
			{
				displayName: 'Debug Mode',
				name: 'debugMode',
				type: 'boolean',
				default: false,
				description:
					'Whether to include detailed debug logs in the output. When enabled, adds a _debug property to each output item with step-by-step execution information.',
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
			{
				displayName: 'Exclude IBANs/Account Numbers',
				name: 'excludeAccounts',
				type: 'string',
				default: '',
				description: 'Comma-separated list of IBANs or account numbers to exclude from the results',
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
			{
				displayName: 'TAN Method',
				name: 'tanMethod',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				description:
					'The TAN method to use with FinTS 3.0. Leave empty to use the first one allowed by the bank. Opening the list logs in to the bank with your credentials.',
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						typeOptions: {
							searchListMethod: 'searchTanMethods',
							searchable: true,
						},
					},
					{
						displayName: 'By ID',
						name: 'id',
						type: 'string',
						placeholder: 'e.g. 946',
					},
				],
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
			{
				displayName: 'TAN Medium',
				name: 'tanMedium',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				description:
					'The device to use with FinTS 3.0, if the bank requires its name. Select the TAN method first. Opening the list logs in to the bank with your credentials.',
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						typeOptions: {
							searchListMethod: 'searchTanMedia',
							searchable: true,
						},
					},
					{
						displayName: 'By Name',
						name: 'id',
						type: 'string',
						placeholder: 'e.g. My Phone',
					},
				],
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
			{
				displayName: 'App TAN Wait Timeout (Seconds)',
				name: 'tanWaitTimeout',
				type: 'number',
				default: 300,
				typeOptions: {
					minValue: 1,
					maxValue: 3600,
				},
				description:
					'Maximum time in seconds to wait for the user to confirm a push notification ' +
					'in their banking app (decoupled TAN / AppTAN). Must be between 1 and 3600 seconds. ' +
					'Relevant for banks like Sparda Bank.',
				displayOptions: {
					show: {
						resource: ['account'],
					},
				},
			},
		],
		version: 1,
	};

	methods = {
		listSearch: {
			async searchTanMethods(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				try {
					// The current selection must not matter, as it may not be available any more.
					const client = await createEditorClient(this, ['tanMethod', 'tanMedium']);
					const tanMethods = await client.tanMethods();
					return toSearchResult(
						tanMethods.map(({ name, securityFunction }) => ({
							name: `${name || 'Unnamed'} (${securityFunction})`,
							value: securityFunction ?? '',
						})),
						filter,
					);
				} catch (error) {
					if (error instanceof NodeOperationError) throw error;
					throw new NodeOperationError(
						this.getNode(),
						`The TAN methods could not be loaded: ${formatFinTSError(error)}`,
					);
				}
			},

			async searchTanMedia(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				try {
					const client = await createEditorClient(this, ['tanMedium']);
					const tanMedia = await client.tanMedia();
					return toSearchResult(
						tanMedia.flatMap(({ name, phoneNumber }) =>
							name ? [{ name: phoneNumber ? `${name} (${phoneNumber})` : name, value: name }] : [],
						),
						filter,
					);
				} catch (error) {
					if (error instanceof NodeOperationError) throw error;
					throw new NodeOperationError(
						this.getNode(),
						`The TAN media could not be loaded: ${formatFinTSError(error)}`,
						{ description: 'You can enter the name of the device manually instead.' },
					);
				}
			},
		},
	};

	async execute(this: IExecuteFunctions) {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			const debugMode = this.getNodeParameter('debugMode', itemIndex, false) as boolean;
			const debugLogs: string[] = [];

			// For FinTS 3.0, one dialog is shared across accounts + all statement fetches to avoid
			// triggering a new push notification per request (e.g. Sparda Bank). Declared outside
			// the try block so it can be ended in the finally clause even when an error occurs.
			let sessionDialog: Dialog | undefined;
			let login: string | undefined;

			// Helper function to add debug logs only when debug mode is enabled
			const addDebugLog = (message: string): void => {
				if (debugMode) {
					debugLogs.push(message);
				}
			};

			try {
				addDebugLog('Starting FinTS execution...');
				this.logger.info(`Starting FinTS execution for item ${itemIndex}`);

				// Build request metadata
				addDebugLog('Building request metadata...');
				const operation = (this.getNodeParameter('operation', itemIndex, 'getStatements') ||
					'getStatements') as Operation;
				const metadata = await buildFintsRequestMetadata(this, itemIndex, operation);
				const executionId = this.getExecutionId();
				if (executionId) {
					login = [executionId, metadata.bankCode, metadata.config.name].join('|');
					if (rejectedLogins.has(login)) {
						throw new NodeOperationError(
							this.getNode(),
							'The bank already rejected the login in this execution. It was not repeated, because the bank may lock your access after several attempts. Do not try again, but check the FinTS credentials.',
							{ itemIndex },
						);
					}
				}
				const includeFireflyFields =
					(this.getNodeParameter('includeFireflyFields', itemIndex, false) as boolean) || false;
				const outputMode = (this.getNodeParameter('outputMode', itemIndex, 'account') ||
					'account') as OutputMode;
				const tanWaitTimeoutRaw =
					(this.getNodeParameter('tanWaitTimeout', itemIndex, 300) as number) ?? 300;
				if (!Number.isFinite(tanWaitTimeoutRaw) || tanWaitTimeoutRaw <= 0) {
					throw new NodeOperationError(
						this.getNode(),
						`"tanWaitTimeout" must be a positive number of seconds, got: ${tanWaitTimeoutRaw}`,
						{ itemIndex },
					);
				}

				// Configure decoupled TAN timeout so the polling manager respects the user-specified limit.
				// This is set unconditionally because fints-lib only uses it if a decoupled TAN is triggered.
				metadata.config.decoupledTanConfig = {
					totalTimeout: tanWaitTimeoutRaw * 1_000,
				};

				addDebugLog(
					`Configuration: Protocol ${metadata.protocol}, Bank code ${metadata.bankCode}, ${describeDateRange(metadata.dateRange)}`,
				);
				this.logger.info(
					`FinTS request metadata: Protocol ${metadata.protocol} (${metadata.protocol === 'auto' ? 'will probe 4.1 then fall back to 3.0' : 'fixed'}), Bank code ${metadata.bankCode}, ${describeDateRange(metadata.dateRange)}`,
				);

				// Resolve the protocol: 'auto' probes for FinTS 4.1 first and falls back to 3.0.
				// PIN errors during the probe are NOT swallowed - they propagate immediately.
				addDebugLog('Authenticating with FinTS server...');
				this.logger.info('Authenticating with FinTS server');

				// Helper that encapsulates protocol negotiation so it can be unit-tested separately.
				// Auto mode probes FinTS 4.1 via capabilities() and falls back to 3.0 on non-auth errors.
				// PIN/auth errors during the probe are re-thrown immediately (no silent 3.0 fallback).
				const resolveFinTSClient = async (
					protocol: FintsProtocol,
					config: PinTanClientConfig,
				): Promise<{
					client: PinTanClient | FinTS4Client;
					resolvedProtocol: ResolvedFintsProtocol;
				}> => {
					if (protocol === 'auto') {
						addDebugLog('Protocol set to Auto: probing for FinTS 4.1 support...');
						this.logger.info('Protocol set to Auto: probing for FinTS 4.1 support');

						const v4ProbeClient = new FinTS4Client(createFinTS4ClientConfig(config));
						try {
							await v4ProbeClient.capabilities();
							// v4.1 probe succeeded → bank supports FinTS 4.1
							addDebugLog('Auto-detect: FinTS 4.1 is supported, using 4.1');
							this.logger.info('Auto-detect: FinTS 4.1 is supported by this bank');
							return { client: v4ProbeClient, resolvedProtocol: '4.1' };
						} catch (probeError) {
							// Re-throw authentication errors immediately so the user gets a clear PIN error.
							// Do NOT fall back to 3.0 when the credentials are wrong.
							if (probeError instanceof PinError || probeError instanceof AuthenticationError) {
								throw probeError;
							}
							// Any other error means the bank does not support FinTS 4.1 → fall back to 3.0
							const probeReason =
								probeError instanceof Error ? probeError.message : String(probeError);
							addDebugLog(
								`Auto-detect: FinTS 4.1 probe failed (${probeReason}), falling back to FinTS 3.0`,
							);
							this.logger.info(
								`Auto-detect: FinTS 4.1 not supported, falling back to FinTS 3.0. Reason: ${probeReason}`,
							);
							return { client: new PinTanClient(config), resolvedProtocol: '3.0' };
						}
					}

					return {
						resolvedProtocol: protocol,
						client:
							protocol === '4.1'
								? new FinTS4Client(createFinTS4ClientConfig(config))
								: new PinTanClient(config),
					};
				};

				const { client, resolvedProtocol } = await resolveFinTSClient(
					metadata.protocol,
					metadata.config,
				);

				const resolvedMetadata: ResolvedFintsRequestMetadata = {
					...metadata,
					protocol: resolvedProtocol,
				};

				addDebugLog('Fetching accounts...');
				this.logger.info('Fetching accounts from FinTS server');

				let accounts: SEPAAccount[];
				if (resolvedProtocol === '4.1') {
					accounts = await client.accounts();
				} else {
					const pinTanClient = client as PinTanClient;
					const sessionLogCallback = (msg: string) => {
						addDebugLog(msg);
						this.logger.info(msg);
					};
					// One dialog for the entire session: handles 3955+HITAN (Sparda) and
					// standard 0030 at init time. Reusing the dialog for all subsequent
					// accounts/statements requests avoids triggering multiple push notifications.
					sessionDialog = await initFinTs3Dialog(pinTanClient, sessionLogCallback);
					accounts = await pinTanClient.accounts(
						withDecoupledTan(sessionDialog, sessionLogCallback),
					);
				}

				if (!accounts.length) {
					const errorMsg =
						'No accounts found for the provided credentials. Please verify your User ID, PIN, and bank configuration.';
					addDebugLog(`❌ ${errorMsg}`);
					this.logger.error(errorMsg);
					throw new NodeOperationError(this.getNode(), errorMsg, { itemIndex });
				}

				addDebugLog(
					`Found ${accounts.length} account(s) via FinTS ${resolvedProtocol}${
						metadata.protocol === 'auto' ? ' (auto-detected)' : ''
					}`,
				);
				this.logger.info(`Found ${accounts.length} account(s) via FinTS ${resolvedProtocol}`);

				// Filter accounts based on excludeAccounts parameter
				const excludeAccountsRaw =
					(this.getNodeParameter('excludeAccounts', itemIndex) as string) || '';
				const excludeList = excludeAccountsRaw
					.split(',')
					.map((s) => s.trim().toUpperCase())
					.filter((s) => s !== '');

				let filteredAccounts = accounts;
				if (excludeList.length > 0) {
					filteredAccounts = accounts.filter((account) => {
						const iban = (account.iban || '').toUpperCase();
						const accNo = (account.accountNumber || '').toUpperCase();
						return !excludeList.includes(iban) && !excludeList.includes(accNo);
					});
					addDebugLog(`Filtered to ${filteredAccounts.length} account(s) after exclusions`);
					this.logger.info(`Filtered to ${filteredAccounts.length} account(s) after exclusions`);
				}

				// If all accounts were filtered out by the exclusion list, provide a clear error
				if (excludeList.length > 0 && accounts.length > 0 && filteredAccounts.length === 0) {
					const msg =
						'All available accounts were excluded by the "Exclude Accounts" filter. ' +
						'Please adjust the "Exclude Accounts" parameter so that at least one account remains.';
					addDebugLog(`⚠️ ${msg}`);
					this.logger.warn(msg);
					throw new NodeOperationError(this.getNode(), msg, { itemIndex });
				}
				let results: IDataObject[];
				if (operation === 'getStatements') {
					// Collect account summaries, passing the session dialog for FinTS 3.0 so that
					// statement fetches reuse the same authenticated session (no re-init per account).
					const summaries = await collectAccountSummaries(
						this,
						itemIndex,
						client,
						filteredAccounts,
						resolvedMetadata,
						includeFireflyFields,
						debugMode ? debugLogs : undefined,
						sessionDialog,
					);
					addDebugLog(`Successfully retrieved data for ${summaries.length} account(s)`);
					this.logger.info(`Successfully retrieved data for ${summaries.length} account(s)`);
					results = outputMode === 'transaction' ? toTransactionItems(summaries) : summaries;
				} else {
					results = await collectAccountData(
						this,
						itemIndex,
						operation,
						client as PinTanClient,
						filteredAccounts,
						metadata.bankCode,
						sessionDialog as Dialog,
						addDebugLog,
					);
					addDebugLog(`Successfully retrieved ${results.length} result(s)`);
					this.logger.info(`Successfully retrieved ${results.length} result(s)`);
				}

				// Prepare output items
				const outputItems = this.helpers
					.returnJsonArray(results)
					.map((item) => ({ ...item, pairedItem: { item: itemIndex } }));

				// Attach debug logs if debug mode is enabled
				if (debugMode) {
					addDebugLog('Execution completed successfully');
					outputItems.forEach((item: INodeExecutionData) => {
						// Create a copy of debug logs for each item to avoid shared references
						(item.json as IDataObject & { _debug?: string[] })._debug = [...debugLogs];
					});
				}

				returnData.push(...outputItems);
			} catch (error) {
				if (login && isLoginRejected(error)) {
					rememberRejectedLogin(login);
				}

				if (error instanceof NodeOperationError) {
					// Already a well-formatted error, just add debug logs if available
					if (debugMode && debugLogs.length > 0) {
						const existingMessage = error.message;
						addDebugLog(`❌ Error: ${existingMessage}`);
						throw new NodeOperationError(
							this.getNode(),
							`${existingMessage}\n\nDebug logs: ${JSON.stringify(debugLogs, null, 2)}`,
							{ itemIndex },
						);
					}
					throw error;
				}

				// Specific authentication error: wrong PIN
				if (error instanceof PinError) {
					const codeSuffix = error.code ? ` (Code: ${error.code})` : '';
					const pinMsg = `Authentication failed: Incorrect PIN. Please check your PIN in the FinTS credentials configuration.${codeSuffix}`;
					addDebugLog(`❌ PIN error: ${error.message}`);
					this.logger.error(`FinTS PIN error for item ${itemIndex}: ${error.message}`);
					const fullPinMsg =
						debugMode && debugLogs.length > 0
							? `${pinMsg}\n\nDebug logs: ${JSON.stringify(debugLogs, null, 2)}`
							: pinMsg;
					throw new NodeOperationError(this.getNode(), fullPinMsg, { itemIndex });
				}

				// Specific authentication error: other auth failure (e.g. locked account, SCA required)
				if (error instanceof AuthenticationError) {
					const codeSuffix = error.code ? ` (Code: ${error.code})` : '';
					const authMsg = `Authentication failed: ${error.message}${codeSuffix}`;
					addDebugLog(`❌ Authentication error: ${error.message}`);
					this.logger.error(`FinTS authentication error for item ${itemIndex}: ${error.message}`);
					const fullAuthMsg =
						debugMode && debugLogs.length > 0
							? `${authMsg}\n\nDebug logs: ${JSON.stringify(debugLogs, null, 2)}`
							: authMsg;
					throw new NodeOperationError(this.getNode(), fullAuthMsg, { itemIndex });
				}

				// Generic error - provide more context
				const errorMessage = formatFinTSError(error);
				addDebugLog(`❌ Unexpected error: ${errorMessage}`);
				this.logger.error(`Error fetching FinTS data for item ${itemIndex}: ${errorMessage}`);

				const fullErrorMsg = debugMode
					? `Error fetching FinTS data: ${errorMessage}\n\nDebug logs: ${JSON.stringify(debugLogs, null, 2)}`
					: `Error fetching FinTS data: ${errorMessage}`;

				throw new NodeOperationError(this.getNode(), fullErrorMsg, { itemIndex });
			} finally {
				if (sessionDialog) {
					await sessionDialog.end().catch((endErr: unknown) => {
						this.logger.warn(`Failed to end FinTS session dialog: ${String(endErr)}`);
					});
				}
			}
		}

		// An AI agent would otherwise receive an empty text and could mistake it for a failure.
		if (returnData.length === 0 && this.getNode().type?.endsWith('Tool')) {
			return [[{ json: { message: 'No entries found' }, pairedItem: { item: 0 } }]];
		}

		return [returnData];
	}
}
