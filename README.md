# n8n-nodes-fints

This is an n8n community node that integrates with the Financial Transaction Services (FinTS) interface used by German banks, allowing you to retrieve real-time account balances within your n8n workflows.

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/reference/license/) workflow automation platform.

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation, or install directly via npm:

```bash
npm install n8n-nodes-fints
```

## Operations

All operations read the accounts of your login. Nothing is changed at the bank.

- **Get Statements**: Balance and transactions of the accounts, optionally as one item per transaction.
- **Get Balance**: Booked, pending and available balance without transactions.
- **Get Many**: List of the accounts.
- **Get Holdings**: Securities of the custody accounts.
- **Get Standing Orders**: Standing orders of the accounts.

Get Statements supports FinTS 3.0 and 4.1, the other operations use FinTS 3.0. Not every bank offers all of them. Values which the bank does not report are `null`.

## Credentials

To authenticate with your bank's FinTS server, you need:

- **User ID / Login**: Your customer identification number.
- **PIN**: Your Personal Identification Number.

The Bank Code (BLZ) and FinTS server URL are set via the node parameters or by choosing your bank during credential setup.
The available banks are defined in `nodes/FintsNode/banks.json`. To support additional institutions, add an entry with `value`, `displayName`, `blz`, and `fintsUrl` to this file and rebuild the project.

Once you have these details, create new credentials in n8n under **Settings → API Credentials**, select **FinTS**, and enter the above information.

### Volksbanken and other banks which are not listed

Enable **Expert Mode** and enter the bank code and the FinTS URL of your bank. Volksbanken and Raiffeisenbanken use one of these two addresses, your bank can tell you which one:

- `https://fints1.atruvia.de/cgi-bin/hbciservlet`
- `https://fints2.atruvia.de/cgi-bin/hbciservlet`

The addresses in the list were compared with the [bank list of hbci4java](https://github.com/hbci4j/hbci4java/blob/master/src/main/resources/blz.properties) in December 2026.

## TAN Method and TAN Medium

By default the node uses the first TAN method your bank allows. If the approval does not reach you, select another one with **TAN Method**. Some banks also need the name of your device, which you can select with **TAN Medium**.

Opening one of the lists logs in to your bank with your credentials. You can also enter the number of the TAN method (e.g. `946`) and the name of the device manually.

## FinTS Product Registration ID

Some banks require an official FinTS Product Registration ID, also called `productId`, to access their FinTS interface.
This project does not provide a shared Product ID by default.

If your bank requires one, you are responsible for obtaining and using your own valid ID.
Using a shared or public ID may fail depending on the bank and can lead to rate limiting or blocking.

You can request an official Product ID via the FinTS registration form:

<https://www.fints.org/de/hersteller/produktregistrierung>

In this node, the Product ID can be provided through the **FinTS Registration Number** parameter, which maps to the `fintsProductId` field.
If you are unsure whether your bank requires it, try the node with an empty value first.
If the request fails with an error such as `9050`, configure your registered Product ID and try again.

## Compatibility

- Requires **Node.js 22** or later.
- Tested with n8n versions **>= 0.150.0**.
- Compatible with FinTS versions **1.1**, **2.2**, and **3.0**.
- Supports optional FinTS **4.1** mode (experimental) and automatic protocol **Auto-Detect** via `fints-lib`.

## Usage

1. **Add** the **FinTS** node to your workflow.
2. **Select** the FinTS credentials you created.
3. **Choose** the operation, e.g. **Get Statements**.
4. **Select** the **FinTS Protocol**:
   - **FinTS 3.0 (Stable)** for the established MT940-based flow (default, recommended).
   - **FinTS 4.1 (Experimental)** to use the newer XML-based flow.
   - **Auto-Detect (Prefers 4.1, Falls Back to 3.0)** — the node probes whether your bank supports FinTS 4.1 and automatically uses it if available, otherwise falls back to FinTS 3.0. If your PIN is incorrect the node reports it immediately without attempting the 3.0 fallback. FinTS 4.1 has not been tested with a real bank and does not support logins that need a TAN or an approval in the app. Select FinTS 3.0 if problems occur.
5. **Configure** the remaining parameters. The node automatically retrieves all accounts linked to your login.
6. **Optionally**, set **Start Date** and **End Date** to limit the booking range. If left empty, the node fetches statements from the last 14 days up to today.
7. **Optionally**, enable **Include Firefly III Fields** to add a nested `firefly` object with fields compatible with Firefly III personal finance software.
8. **Optionally**, use **Exclude IBANs/Account Numbers** to filter out specific accounts from the results by providing a comma-separated list of IBANs or account numbers to exclude.
9. **Execute** the workflow to receive a response object containing `balance`,`currency`, `bank`, `account`, and an array of `transactions`.

```json
[
	{
		"account": "DEXXXXXXXXXX",
		"bank": "23445561",
		"balance": 10001,
		"currency": "EUR",
		"transactions": [
			{
				"id": "07810cc708e7c40bc36a540ee2f0b8ce",
				"amount": 20,
				"text": "Some payment",
				"valueDate": "2025-06-03",
				"currency": "EUR",
				"reference": "XYZ",
				"isCredit": true,
				"isExpense": false
			}
		]
	}
]
```

### One Item per Transaction

Set **Output** to **One Item per Transaction** to process transactions individually:

```json
[
	{
		"id": "07810cc708e7c40bc36a540ee2f0b8ce",
		"account": "DEXXXXXXXXXX",
		"bank": "23445561",
		"amount": 20,
		"text": "Some payment",
		"valueDate": "2025-06-03",
		"currency": "EUR",
		"reference": "XYZ",
		"isCredit": true,
		"isExpense": false
	}
]
```

The `id` is calculated from the content of the transaction and stays the same in later executions. Use it with the **Remove Duplicates** node to process only new transactions. It changes if the bank changes the details of a transaction afterwards, or if you switch between FinTS 3.0 and 4.1.

### Use with AI Agents

Connect the node to the **Tool** input of an **AI Agent** to answer questions like "What is my balance?" or "How much did I spend on groceries last week?". All operations only read, the agent cannot transfer money.

1. Add one **FinTS Account Balance Tool** for each operation the agent may use, e.g. one for **Get Balance** and one for **Get Statements**.
2. Select the credentials and the bank as usual. The model must not set **Select Bank** and **FinTS Server URL**, because your PIN is sent to this address. It never receives the PIN itself.
3. For **Get Statements**, let the model set **Start Date** and **End Date**, using the button next to the field or an expression:

   ```
   {{ $fromAI('startDate', 'First booking day, format YYYY-MM-DD', 'string') }}
   ```

Please note:

- The account data is sent to the provider of the language model. Use a local model if you do not want that, and **Exclude IBANs/Account Numbers** for accounts the agent must not see.
- Texts of transactions are written by other people and could contain instructions for the agent. Be careful when you combine this node with tools which send messages or change data.
- Each call logs in to your bank. If your bank requires an approval in the app, the agent waits for it.
- A login rejected by the bank is not repeated in the same execution, so that the agent does not lock your access.

### Firefly III Integration

When you enable the **Include Firefly III Fields** option, each transaction will include an additional nested `firefly` object with fields specifically mapped for [Firefly III](https://www.firefly-iii.org/) compatibility:

```json
{
	"amount": 20,
	"text": "Some payment",
	"valueDate": "2025-06-03",
	"currency": "EUR",
	"reference": "XYZ",
	"isCredit": true,
	"isExpense": false,
	"firefly": {
		"transactionId": "20250603-001",
		"transactionType": "deposit",
		"description": "Some payment",
		"date": "2025-06-03",
		"sendingAccount": "DE98370400440532013000",
		"targetAccount": "DEXXXXXXXXXX",
		"notes": "Customer Ref: ABC123",
		"endToEndRef": "NOTPROVIDED"
	}
}
```

**Firefly III Field Descriptions:**

- **transactionId**: Unique transaction identifier from FinTS
- **transactionType**: `deposit` for incoming payments, `withdrawal` for outgoing payments
- **description**: Payment description text
- **date**: Transaction value date
- **sendingAccount**: IBAN of the sending account
- **targetAccount**: IBAN of the receiving account
- **notes**: Additional reference information (customer reference, mandate reference, creditor ID, prima nota)
- **endToEndRef**: SEPA end-to-end reference (EREF+ tag), equivalent to `sepa_ct_id` in Firefly III

### Filtering Accounts

The **Exclude IBANs/Account Numbers** parameter allows you to filter out specific accounts from the results. This is useful when you have multiple accounts linked to your FinTS login but only want to process a subset of them.

**How to use:**

- Enter a comma-separated list of IBANs or account numbers you want to exclude
- Matching is case-insensitive
- Whitespace around entries is automatically trimmed
- Both full IBANs (e.g., `DE89370400440532013000`) and account numbers (e.g., `12345678`) are supported

**Example:**

```
DE89370400440532013000, 87654321
```

This will exclude the account with IBAN `DE89370400440532013000` and the account with account number `87654321` from the results.

## Resources

- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- [German Article - About how to monitor the Bank Account with n8n](https://lars-decker.eu/blog/konto-monitoring)
- [FinTS specification overview](https://www.fints.org/)

## Automated releases

Publishing from CI requires an npm automation token stored as the `NPM_TOKEN` repository secret. Generate the token in the npm account settings, ensure it has automation scope, and add it under **Settings → Secrets and variables → Actions** before pushing release commits or tags. The GitHub Actions workflow validates that the secret is present and aborts with a descriptive error if it is missing.

## Version history

- **0.20.0** (2026-12-28): Add operations for accounts, balances, holdings and standing orders; allow AI agents to use the node as a tool; select the TAN method and medium; return one item per transaction if selected, each with a stable `id`; return the transactions of all statements instead of only the first one; correct the sign of reversals and `isExpense`; correct the addresses of several banks and remove those that did not work; do not repeat a rejected login; do not follow redirects of the bank server; bump `fints-lib` to `0.18.0`.
- **0.18.0** (2026-12-27): **Breaking:** return a negative balance for overdrawn accounts; let the bank ask for a TAN when statements are fetched and use its answer directly after the approval in the app instead of sending the request again; bump `fints-lib` to `0.15.0`.
- **0.17.0** (2026-12-27): Bump `fints-lib` to `0.13.0`: read CAMT.052 statements when a bank does not offer MT940; fix status polling for app approval, message numbering after TAN challenges, an endless loop with paged statements, and umlauts in CAMT statements.
- **0.16.0** (2026-12-27): **Breaking:** require Node.js 22 or later; **Breaking:** fail with a detailed error when no account can be read, instead of returning an empty result; support Sparda Bank app approval at connection start; use one FinTS 3.0 session for all accounts to avoid repeated push notifications; include all FinTS return codes in error messages; bump `fints-lib` to `0.12.0`.
- **0.15.0** (2026-04-17): Add optional FinTS 4.1 protocol mode and `Auto-Detect` option via a single `fintsProtocol` parameter (`3.0` / `4.1` / `auto`); auto-detect probes 4.1 first and falls back to 3.0, with immediate PIN error propagation (no silent fallback on wrong PIN); add distinct `PinError`/`AuthenticationError` handling in the catch block for clearer user-facing error messages; bump `fints-lib` to `0.11.0`; add tests for protocol options and auth error types.
- **0.14.0** (2026-04-15): Bump fints-lib dependency to 0.10.0;
- **0.13.0** (2026-01-17): Add `Exclude IBANs/Account Numbers` filter to exclude specific accounts from results; add optional Firefly III field mapping nested under a `firefly` object; introduce debug mode with server-side logging and improved error handling; update tests and documentation; bump dependencies and fix CI/build issues.
- **0.12.0** (2025-12-27): Update of Dependencies and Security Patches
- **0.11.0** (2025-12-23): Change the fints dependency to fints-lib, which is a fork and more maintained
- **0.10.0** (2025-12-18): Upgrade the n8n-workflow Package to the version 2.x and address breaking changes
- **0.9.1** (2025-12-17): Fixes for a bug with invalid url in some cases.
- **0.8.0** (2025-07-25): Externalize the bank configuration to a separate file and add more banks to it.
- **0.7.0** (2025-07-19): Optional FinTS registration number can now be configured.
- **0.6.0** (2025-07-05): Added Sparda and PSD Bank
- **0.5.4** (2025-07-05): Dependency Update
- **0.5.3** (2025-06-05): Modernize eslint
- **0.5.2** (2025-06-05): Improved Error Handling.
- **0.5.1** (2025-06-05): Bugfix for wrong transactions amount.
- **0.5.0** (2025-06-05): Enhance the transactions response.
- **0.4.0** (2025-06-04): Include the Transactions into the response.
- **0.3.0** (2025-06-02): Include the 20 biggest German banks.
- **0.2.0** (2025-05-29): Add a few more banks.
- **0.1.4** (2025-05-29): Initial release with Get Account Balance operation.
