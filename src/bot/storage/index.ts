import { parallel } from "async";
import {
  AccountScrapeResult,
  TransactionRow,
  TransactionStorage,
  SaveContext,
  RunTiming,
} from "../../types.js";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../utils/logger.js";
import { loggerContextStore } from "../../utils/asyncContext.js";
import { sendError } from "../notifier.js";
import type { RunReport, Step } from "../runReport.js";
import { ActualBudgetStorage } from "./actual.js";
import { AzureDataExplorerStorage } from "./azure-data-explorer.js";
import { BuxferStorage } from "./buxfer.js";
import { InvoiceCreator } from "./InvoiceCreator.js";
import { filterInsuranceVendorTransactions } from "./insurance-vendors.js";
import { LocalJsonStorage } from "./json.js";
import { GoogleSheetsStorage } from "./sheets.js";
import {
  nonPendingTransactions,
  transactionHash,
  transactionUniqueId,
} from "./utils.js";
import { WebPostStorage } from "./web-post.js";
import { TelegramStorage } from "./telegram.js";
import { YNABStorage } from "./ynab.js";
import { SqlStorage } from "./sql.js";
import { MoneymanDashStorage } from "./moneyman.js";
import { MondayStorage } from "./monday.js";
import { formatUnknownError } from "../../utils/utils.js";
import type { MoneymanConfig } from "../../config.js";

const baseLogger = createLogger("storage");

export function createStorages(config: MoneymanConfig): TransactionStorage[] {
  return [
    new LocalJsonStorage(config),
    new GoogleSheetsStorage(config),
    new AzureDataExplorerStorage(config),
    new YNABStorage(config),
    new BuxferStorage(config),
    new WebPostStorage(config),
    new TelegramStorage(config),
    new ActualBudgetStorage(config),
    new MondayStorage(config),
    new SqlStorage(config),
    new MoneymanDashStorage(config),
  ].filter((s) => s.canSave());
}

export async function saveResults(
  results: Array<AccountScrapeResult>,
  report: RunReport,
  storages: readonly TransactionStorage[],
  config?: MoneymanConfig,
) {
  if (storages.length === 0) {
    baseLogger("No storages found, skipping save");
    report.notices.push("No storages found, skipping save");
    return;
  }

  const txns = resultsToTransactions(results);
  if (txns.length === 0) {
    baseLogger("No transactions found, skipping save");
    report.notices.push("No transactions found, skipping save");
    return;
  }
  const nonPendingTxns = nonPendingTransactions(txns);

  if (config?.storage.invoice) {
    const invoiceTxns = filterInsuranceVendorTransactions(nonPendingTxns);
    if (invoiceTxns.length) {
      try {
        const existingInvoiceTransactionIds = new Set<string>();
        for (const storage of storages) {
          if (storage.getInvoiceTransactionIds) {
            for (const id of await storage.getInvoiceTransactionIds()) {
              existingInvoiceTransactionIds.add(id);
            }
          }
        }
        await new InvoiceCreator(config).createInvoicesForTransactions(
          invoiceTxns,
          existingInvoiceTransactionIds,
        );
        baseLogger(
          "Invoice creation completed for",
          invoiceTxns.length,
          "transactions",
        );
      } catch (error) {
        baseLogger("Error creating invoices:", error);
        await sendError(error, "InvoiceCreator");
        report.errors.push({
          caller: "InvoiceCreator",
          message: formatUnknownError(error),
        });
        report.failed = true;
      }
    }
  }

  // Build context with per-account scraping results
  const context: SaveContext = {
    accountResults: results.map((r) => ({
      companyId: r.companyId,
      success: r.result.success,
      errorType: r.result.errorType,
      errorMessage: r.result.errorMessage,
      accountCount: r.result.accounts?.length ?? 0,
      txnCount:
        r.result.accounts?.reduce((sum, a) => sum + a.txns.length, 0) ?? 0,
    })),
  };

  await parallel(
    storages.map((storage: TransactionStorage) => async () => {
      const storageTxns =
        storage.supportsPendingTransactions === true ? txns : nonPendingTxns;
      const skippedPending = txns.length - storageTxns.length;
      const { name } = storage.constructor;
      const logger = baseLogger.extend(name);
      const steps: Array<Step> = [];
      report.timings ??= [];
      const timings = report.timings;
      timings.push({
        id: `storage-${randomUUID()}`,
        kind: "storage",
        name,
        startedAt: Date.now(),
      });
      const timing = timings[timings.length - 1];
      let activeStep: RunTiming | undefined;
      let stepStart = performance.now();
      const endStep = () => {
        const now = performance.now();
        if (steps.length) steps[steps.length - 1].durationMs = now - stepStart;
        if (activeStep) {
          activeStep.endedAt = Date.now();
          if (timing.failed) activeStep.failed = true;
          activeStep = undefined;
        }
        stepStart = now;
      };

      return loggerContextStore.run({ prefix: `[${name}]` }, async () => {
        try {
          logger(`saving ${storageTxns.length} transactions`);
          report.storages[name] = { state: "saving", steps: [] };
          const start = performance.now();
          const stats = await storage.saveTransactions(
            storageTxns,
            async (step) => {
              endStep();
              steps.push({ name: step });
              timings.push({
                id: `step-${randomUUID()}`,
                parentId: timing.id,
                kind: "step",
                name: step,
                startedAt: Date.now(),
              });
              activeStep = timings[timings.length - 1];
              logger(`step "${step}"`);
              report.storages[name] = { state: "saving", steps: [...steps] };
            },
            context,
          );
          stats.total += skippedPending;
          stats.pending += skippedPending;
          const durationMs = performance.now() - start;
          endStep();
          logger(
            `done ${(durationMs / 1000).toFixed(1)}s, ${stats.added} added`,
          );
          report.storages[name] = { state: "done", stats, durationMs, steps };
        } catch (e) {
          timing.failed = true;
          logger(`error saving transactions`, e);
          const message = formatUnknownError(e);
          report.storages[name] = { state: "error", message };
        } finally {
          if (activeStep) endStep();
          timing.endedAt = Date.now();
        }
      });
    }),
  );
}

function resultsToTransactions(
  results: Array<AccountScrapeResult>,
): Array<TransactionRow> {
  const txns: Array<TransactionRow> = [];

  for (let { result, companyId, scrapedAt } of results) {
    if (result.success) {
      for (let account of result.accounts ?? []) {
        for (let tx of account.txns) {
          try {
            txns.push({
              ...tx,
              scrapedAt,
              account: account.accountNumber,
              companyId,
              hash: transactionHash(tx, companyId, account.accountNumber),
              uniqueId: transactionUniqueId(
                tx,
                companyId,
                account.accountNumber,
              ),
            });
          } catch (error) {
            // Do not include account numbers or transaction details in notifications.
            baseLogger("Transaction conversion failed", {
              companyId,
              errorType: error instanceof Error ? error.name : "unknown",
            });
            sendError("Transaction conversion failed", companyId);
          }
        }
      }
    }
  }

  return txns;
}
