# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.20.0] - 2026-12-28

Contains the changes prepared as 0.19.0, which was not published.

### Added

- **New operations:** Get Many (accounts), Get Balance, Get Holdings and Get Standing Orders. They use FinTS 3.0.
- **One item per transaction:** the new option "Output" of Get Statements returns each transaction as an item of its own.
- **ID for transactions:** each transaction has an `id`, which stays the same in later executions and can be used to detect duplicates.
- **TAN method and TAN medium** can be selected. The available ones are loaded from the bank when the list is opened.
- **AI agents:** the node can be connected to an AI Agent as a tool. It only offers operations that read. The model cannot choose the bank or the server address, as the PIN is sent there.
- All branches of the Sparda and PSD banks can be selected.

### Changed

- Items are now linked to the input item they belong to.
- After the bank rejected a login, e.g. because of a wrong PIN, it is not repeated in the same execution, as the bank may lock the access after several attempts.
- A transaction that cannot be read causes an error for its account. Previously it was returned with an amount of zero.
- FinTS 4.1 (experimental) was rebuilt according to the specification, but has not been tested with a real bank. "Auto-Detect" may therefore now use 4.1 where it used 3.0 before. If this causes problems, select FinTS 3.0.

### Fixed

- **Transactions of all statements are returned.** Many banks, e.g. Volksbanken, send one statement per booking day. Previously only the transactions of the first one were returned, so workflows may now receive more transactions than before.
- The balance is taken from the statement with the latest date instead of the first one.
- **Reversals have the correct sign.** A reversed credit is now negative and a reversed debit positive. Previously it was the other way round.
- `isExpense` is the opposite of `isCredit` with FinTS 3.0 as well. Previously it was also `true` for most incoming payments.
- `reference` contains the bank reference in more cases. Previously it was empty unless the reference had 16 characters.
- CAMT statements contain all booking days, and a broken document causes an error instead of looking like an empty account.
- The name of the TAN method is no longer sent as the name of the TAN medium, which some banks rejected.
- The addresses of DKB, Postbank, Consorsbank, HypoVereinsbank, apoBank, Targobank, LBBW, Landesbank Berlin (Berliner Sparkasse), Nord/LB, Deutsche Bank and Sparda-Bank West. Most of them did not exist.

### Removed

- BayernLB, DZ Bank, Helaba, KfW, NRW Bank, Santander, "PSD Bank" and "Volksbanken" can no longer be selected. Their addresses did not work. The PSD banks are listed individually, for Volksbanken see the README.

### Security

- Redirects of the bank server are no longer followed, as the PIN could be sent to a different address. If a redirect occurs, the error names the new address. Check it and update the FinTS server URL.

### Dependencies

- Bumped `fints-lib` from 0.15.0 → 0.18.0, which needs fewer packages. See the fints-lib release notes for [0.16.0](https://github.com/larsdecker/fints/releases/tag/v.0.16.0), [0.17.0](https://github.com/larsdecker/fints/releases/tag/v.0.17.0) and [0.18.0](https://github.com/larsdecker/fints/releases/tag/v.0.18.0).

---

## [0.18.0] - 2026-12-27

### Breaking changes

- **The balance of an overdrawn account is now negative.** Previously it was returned without its sign, so 150 EUR overdrawn looked like a credit of 150 EUR. Workflows that worked around this need to be adjusted.

### Fixed

- Statements that need their own approval, e.g. those older than 90 days: the bank can ask for a TAN again, and after the approval in the app its answer is used directly. Previously the request was sent a second time, for which the bank could ask for yet another approval.

### Dependencies

- Bumped `fints-lib` from 0.13.0 → 0.15.0. See the fints-lib release notes for [0.14.0](https://github.com/larsdecker/fints/releases/tag/v.0.14.0) and [0.15.0](https://github.com/larsdecker/fints/releases/tag/v.0.15.0).

---

## [0.17.0] - 2026-12-27

### Added

- Account statements in CAMT.052 format over FinTS 3.0, used automatically when a bank does not offer MT940.

### Fixed

- App approval (decoupled TAN): the status is now requested in the way the FinTS specification defines, and the waiting times set by the bank are read as seconds instead of milliseconds.
- Message numbers now continue correctly after a TAN challenge or an error.
- Statements that span several pages no longer cause an endless loop.
- Umlauts in CAMT statements are now read correctly.
- `BIC+`, `ABWE+` and `BREF+` fields in transaction descriptions are now parsed correctly.

### Dependencies

- Bumped `fints-lib` from 0.12.0 → 0.13.0. See the [fints-lib release notes](https://github.com/larsdecker/fints/releases/tag/v.0.13.0).

---

## [0.16.0] - 2026-12-27

### Breaking changes

- **Node.js 22 or later is now required.** Node.js 20 is no longer supported, because `n8n-workflow` now depends on a native module that needs Node.js 22.
- **The node now fails when no account can be read.** If fetching statements fails for every account, the node stops with an error that lists the reason for each account. Previously it only logged a warning and returned an empty result, so workflows that continued with that empty result will now stop here.

### Added

- Sparda Bank support for banks that ask for app approval when the connection is opened (return code `3955`). The node waits for the approval before it sends further requests.

### Changed

- FinTS 3.0 now uses one session for all accounts and statements, so banks no longer send a separate push notification for each account.

### Fixed

- Error messages for failed statement requests now include all FinTS return codes sent by the bank, not only the first message.
- When all accounts fail, the error now names the input item it belongs to, so n8n can attribute it correctly in workflows with several items.

### Dependencies

- Bumped `fints-lib` from 0.11.0 → 0.12.0.
- Bumped `n8n-workflow` from 2.2.1 → 2.16.0 and `form-data` from 4.0.0 → 4.0.4 in the lockfile.
- Bumped `typescript` from 5.9.3 → 6.0.3.
- Bumped `@typescript-eslint/parser` from 8.58.2 → 8.72.0.
- Bumped `prettier` from 3.8.2 → 3.9.10.

---

## [0.15.0] - 2026-04-17

### Added

- **Decoupled TAN support (AppTAN / PushTAN)**: The node can now handle 2FA flows that require a push notification or app approval instead of a classic chip-TAN. This enables compatibility with banks like Sparda Bank.
  - New optional parameter **TAN Wait Timeout** (seconds) to control how long the node waits for the user to confirm the TAN in their banking app.
- **FinTS 4.1 (experimental) protocol support**: A new `fintsProtocol` parameter lets you choose between three modes:
  - **FinTS 3.0 (Stable)** – the established MT940-based flow (default, recommended).
  - **FinTS 4.1 (Experimental)** – the newer XML-based protocol.
  - **Auto-Detect (Prefers 4.1, Falls Back to 3.0)** – the node probes whether your bank supports FinTS 4.1 and automatically falls back to FinTS 3.0 if not. An incorrect PIN is reported immediately without attempting the fallback.
- Distinct PIN error handling in the auto-detect flow so authentication failures are surfaced as clear `NodeOperationError` messages.
- Debug log output for authentication error branches to simplify troubleshooting.

### Changed

- The internal FinTS client creation is now handled by a dedicated `resolveFinTSClient` helper, improving code organisation and testability.
- Protocol selection was consolidated from two separate parameters into a single `fintsProtocol` dropdown parameter.
- FinTS protocol types and config mapping are now strictly typed.

### Fixed

- `tanWaitTimeout` is now validated with a null-coalescing guard and raises a `NodeOperationError` for invalid values instead of passing `undefined` to the FinTS library.
- Minor wording improvements in parameter descriptions and guards after code review.

### Dependencies

- Bumped `@typescript-eslint/parser` from 8.57.1 → 8.58.2.
- Bumped `prettier` from 3.8.1 → 3.8.2.

---

## [0.14.0] - 2025-10-01

### Added

- Exclude IBANs / Account Numbers parameter to filter out specific accounts from results.
- Firefly III field mapping (`firefly` nested object) with SEPA end-to-end reference support.
- Initial FinTS product registration ID (`fintsProductId`) parameter.

### Changed

- README clarified regarding FinTS credentials and product ID requirements.

---

## [0.13.0] and earlier

See the [GitHub release history](https://github.com/larsdecker/n8n-nodes-fints/releases) for earlier versions.
