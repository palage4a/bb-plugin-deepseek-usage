// bb-plugin-deepseek-usage — DeepSeek platform balance in the Provider usage card.
//
// Publishes the provider-usage.v1 usage-source contract (listResources /
// getResource, discoverable) so the Provider usage card lists DeepSeek inside
// each machine group. The official DeepSeek API exposes prepaid balances only
// (GET /user/balance), so the plugin also keeps a small ledger: drops in the
// observed balance between refreshes count as spend, and a currency with
// spend recorded since local midnight gets a "Spent today" window.
//
// The API key comes from the plugin's secret `apiKey` setting, falling back to
// the DEEPSEEK_API_KEY environment variable of the bb server process.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

// --- provider-usage.v1 source contract (mirrors bb's usage-source-contract) ---

const usageListMethod = "provider-usage.v1.listResources";
const usageFetchMethod = "provider-usage.v1.getResource";

const usageListInputSchema = z.object({});
const usageFetchInputSchema = z.object({
  resourceId: z.string().min(1),
  refresh: z.boolean(),
});

const usageResourceSchema = z.object({
  accountKey: z.string().min(1).nullable().default(null),
  id: z.string().min(1),
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({
      kind: z.literal("host"),
      hostId: z.string().min(1),
      hostName: z.string().min(1),
    }),
  ]),
});
const usageResourceListSchema = z.object({
  label: z.string().min(1).optional(),
  resources: z.array(usageResourceSchema),
});

const usageWindowSchema = z.object({
  kind: z.enum(["five-hour", "daily", "weekly", "custom"]).default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});
const usageMeasurementSchema = z.object({
  accountKey: z.string().min(1).nullable().default(null),
  observedAt: z.number().int().nonnegative().nullable(),
  usage: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ok"),
      plan: z
        .object({
          id: z.string().min(1),
          multiplier: z.number().int().positive().nullable(),
        })
        .nullable()
        .default(null),
      accountEmail: z.string().nullable(),
      planLabel: z.string().nullable(),
      windows: z.array(usageWindowSchema),
    }),
    z.object({
      status: z.literal("not_installed"),
      accountEmail: z.string().nullable(),
      planLabel: z.string().nullable(),
    }),
    z.object({
      status: z.literal("unauthenticated"),
      accountEmail: z.string().nullable(),
      planLabel: z.string().nullable(),
    }),
    z.object({
      status: z.literal("expired"),
      accountEmail: z.string().nullable(),
      planLabel: z.string().nullable(),
    }),
    z.object({
      status: z.literal("error"),
      accountEmail: z.string().nullable(),
      planLabel: z.string().nullable(),
      message: z.string(),
    }),
  ]),
});

export const rpcContract = defineRpcContract({
  [usageListMethod]: {
    input: usageListInputSchema,
    output: usageResourceListSchema,
  },
  [usageFetchMethod]: {
    input: usageFetchInputSchema,
    output: usageMeasurementSchema,
  },
});

type UsageMeasurement = z.infer<typeof usageMeasurementSchema>;

// --- DeepSeek balance client ---

const BALANCE_URL = "https://api.deepseek.com/user/balance";

interface BalanceInfo {
  currency: string;
  total_balance: string;
  granted_balance: string;
  topped_up_balance: string;
}

interface BalanceResponse {
  is_available: boolean;
  balance_infos: BalanceInfo[];
}

const balanceResponseSchema: z.ZodType<BalanceResponse> = z.object({
  is_available: z.boolean(),
  balance_infos: z.array(
    z.object({
      currency: z.string().min(1),
      total_balance: z.string(),
      granted_balance: z.string(),
      topped_up_balance: z.string(),
    }),
  ),
});

export class AuthenticationError extends Error {}

async function fetchBalances(
  apiKey: string,
  signal: AbortSignal | undefined,
): Promise<BalanceResponse> {
  let response: Response;
  try {
    response = await fetch(BALANCE_URL, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(
      "DeepSeek balance request failed: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new AuthenticationError("DeepSeek rejected the API key.");
  }
  if (!response.ok) {
    throw new Error(
      `DeepSeek balance request failed with HTTP ${response.status}.`,
    );
  }
  const parsed = balanceResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("DeepSeek returned an unexpected balance response.");
  }
  return parsed.data;
}

// --- spend ledger ---
//
// The balance endpoint reports remaining amounts only, so spend is derived:
// between two observations, a balance drop counts as spend and a rise as a
// top-up. Spending between observations is still counted exactly once, no
// matter when it happened.

interface LedgerEntry {
  lastTotal: number;
  since: number;
  lifetimeSpent: number;
  day: string | null;
  daySpent: number;
}

interface Ledger {
  currencies: Record<string, LedgerEntry>;
}

const LEDGER_KEY = "ledger";

/** Local calendar day (YYYY-MM-DD) the observation falls on. */
function localDay(now: number): string {
  return new Date(now).toLocaleDateString("en-CA");
}

function readLedger(raw: unknown): Ledger {
  const ledger: Ledger = { currencies: {} };
  if (raw === null || typeof raw !== "object") return ledger;
  const currencies = (raw as Ledger).currencies;
  if (typeof currencies !== "object" || currencies === null) return ledger;
  for (const [currency, entry] of Object.entries(
    currencies as Record<string, Partial<LedgerEntry>>,
  )) {
    // Tolerates the v1 shape {lastTotal, spent, since}: spent folds into
    // lifetimeSpent and the daily counters start empty on the next day.
    ledger.currencies[currency] = {
      lastTotal: entry.lastTotal ?? 0,
      since: entry.since ?? Date.now(),
      lifetimeSpent: entry.lifetimeSpent ?? (entry as { spent?: number }).spent ?? 0,
      day: entry.day ?? null,
      daySpent: entry.daySpent ?? 0,
    };
  }
  return ledger;
}

function applyObservation(
  ledger: Ledger,
  currency: string,
  total: number,
  now: number,
): LedgerEntry {
  const entry = ledger.currencies[currency] ?? {
    lastTotal: total,
    since: now,
    lifetimeSpent: 0,
    day: null,
    daySpent: 0,
  };
  const today = localDay(now);
  if (entry.day !== today) {
    entry.day = today;
    entry.daySpent = 0;
  }
  if (total < entry.lastTotal) {
    const delta = entry.lastTotal - total;
    entry.lifetimeSpent += delta;
    entry.daySpent += delta;
    entry.lastTotal = total;
  } else if (total > entry.lastTotal) {
    entry.lastTotal = total;
  }
  ledger.currencies[currency] = entry;
  return entry;
}

const CURRENCY_SYMBOLS: Record<string, string> = { USD: "$", CNY: "¥" };

function formatMoney(currency: string, amount: number): string {
  const symbol = CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  return `${symbol}${amount.toFixed(2)}`;
}

// --- plugin ---

const PROVIDER_ID = "DeepSeek";
const CACHE_TTL_MS = 60_000;

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    apiKey: {
      type: "string",
      label: "DeepSeek API key",
      description:
        "Platform API key from platform.deepseek.com. Falls back to the DEEPSEEK_API_KEY environment variable of the bb server process.",
      secret: true,
    },
  });

  let cached: { value: UsageMeasurement; loadedAt: number } | null = null;
  let pending: Promise<UsageMeasurement> | null = null;

  async function resolveApiKey(): Promise<string | null> {
    const { apiKey } = await settings.get();
    return apiKey || process.env.DEEPSEEK_API_KEY || null;
  }

  function measurement(
    usage: UsageMeasurement["usage"],
    previous: { accountKey: string | null; observedAt: number | null },
  ): UsageMeasurement {
    return usageMeasurementSchema.parse({
      accountKey: previous.accountKey,
      observedAt: usage.status === "ok" ? Date.now() : previous.observedAt,
      usage,
    });
  }

  async function measure(
    refresh: boolean,
    signal: AbortSignal | undefined,
  ): Promise<UsageMeasurement> {
    if (
      !refresh &&
      cached &&
      Date.now() - cached.loadedAt < CACHE_TTL_MS
    ) {
      return cached.value;
    }
    if (pending) return pending;
    pending = (async () => {
      const previous = cached
        ? { accountKey: cached.value.accountKey, observedAt: cached.value.observedAt }
        : { accountKey: null, observedAt: null };
      try {
        const apiKey = await resolveApiKey();
        if (apiKey === null) {
          return measurement(
            { status: "unauthenticated", accountEmail: null, planLabel: null },
            previous,
          );
        }
        const balance = await fetchBalances(apiKey, signal);
        const now = Date.now();
        const ledger = readLedger(await bb.storage.kv.get(LEDGER_KEY));
        const totals = new Map<string, number>();
        for (const info of balance.balance_infos) {
          const total = Number(info.total_balance);
          if (Number.isFinite(total) && (total > 0 || ledger.currencies[info.currency])) {
            totals.set(info.currency, total);
          }
        }
        const windows: z.infer<typeof usageWindowSchema>[] = [];
        for (const [currency, total] of totals) {
          const entry = applyObservation(ledger, currency, total, now);
          // The card renders window costs as USD, so spend windows are only
          // built for USD; other currencies show in the plan label. The
          // window is always emitted so the card never shows its generic
          // "no usage limits" message for this account.
          if (currency !== "USD") continue;
          const seen = entry.daySpent + Math.max(total, 0);
          windows.push({
            kind: "custom",
            id: "spent-today",
            label: "Spent today",
            usedPercent: seen > 0 ? (entry.daySpent / seen) * 100 : 0,
            resetsAt: null,
            model: null,
            cost: {
              usedUsdCents: Math.round(entry.daySpent * 100),
              limitUsdCents: Math.max(1, Math.round(seen * 100)),
            },
          });
        }
        const nonzero = [...totals.entries()].filter(([, total]) => total > 0);
        const primary = nonzero.find(([currency]) => currency === "USD") ?? nonzero[0];
        const label = primary
          ? "Balance " +
            formatMoney(primary[0], primary[1]) +
            (balance.is_available ? "" : " (paused)")
          : "No balance reported";
        const extra = nonzero
          .filter(([currency]) => currency !== (primary?.[0] ?? ""))
          .slice(0, 2)
          .map(([currency, total]) => formatMoney(currency, total));
        const planLabel = [label, ...extra].join(" · ");
        await bb.storage.kv.set(LEDGER_KEY, ledger);
        return measurement(
          {
            status: "ok",
            accountEmail: null,
            planLabel,
            plan: null,
            windows,
          },
          previous,
        );
      } catch (error) {
        if (error instanceof AuthenticationError) {
          return measurement(
            { status: "unauthenticated", accountEmail: null, planLabel: null },
            previous,
          );
        }
        return measurement(
          {
            status: "error",
            accountEmail: null,
            planLabel: null,
            message:
              error instanceof Error ? error.message : "Usage could not be collected.",
          },
          previous,
        );
      } finally {
        pending = null;
      }
    })();
    const value = await pending;
    if (value.usage.status === "ok") {
      cached = { value, loadedAt: value.observedAt ?? Date.now() };
    }
    return value;
  }

  bb.rpc.register(
    rpcContract,
    {
      // Host-scoped resources put DeepSeek inside each machine group of the
      // usage card, next to the native providers. The balance is account
      // level and fetched once per bb server; the spend ledger is shared.
      [usageListMethod]: async (_input, context) => {
        const hosts = await bb.sdk.hosts.list({ signal: context.experimental_signal });
        return {
          resources: hosts
            .filter((host) => host.type !== "ephemeral")
            .map((host) => ({
              accountKey: cached?.value.accountKey ?? null,
              id: host.id,
              providerId: PROVIDER_ID,
              label: host.name,
              scope: {
                kind: "host" as const,
                hostId: host.id,
                hostName: host.name,
              },
            })),
        };
      },
      [usageFetchMethod]: async (input, context) => {
        const hosts = await bb.sdk.hosts.list({ signal: context.experimental_signal });
        if (!hosts.some((host) => host.id === input.resourceId)) {
          throw new Error("Usage resource no longer exists.");
        }
        return measure(input.refresh, context.experimental_signal);
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "DeepSeek platform usage owned by the deepseek-usage plugin. Inventory reads local metadata only; balance collection contacts api.deepseek.com.",
    },
  );

  bb.cli.register({
    name: "deepseek-usage",
    summary: "Show the DeepSeek platform balance and recorded spend",
    commands: [
      {
        name: "balance",
        summary: "Show the DeepSeek platform balance",
        usage: "bb deepseek-usage balance [--json] [--refresh]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const refresh = argv.includes("--refresh");
      const value = await measure(refresh, undefined);
      if (!json) {
        if (value.usage.status !== "ok") {
          return {
            exitCode: 1,
            stderr: `DeepSeek usage: ${value.usage.status}${"message" in value.usage ? ` — ${value.usage.message}` : ""}`,
          };
        }
        const spent = value.usage.windows
          .filter((window) => window.cost !== null)
          .map(
            (window) =>
              `${window.label}: $${(window.cost!.usedUsdCents / 100).toFixed(2)}`,
          );
        return {
          exitCode: 0,
          stdout: [value.usage.planLabel ?? "unknown", ...spent].join("\n"),
        };
      }
      return { exitCode: 0, stdout: JSON.stringify(value) };
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
