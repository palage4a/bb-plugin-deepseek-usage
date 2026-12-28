# bb-plugin-deepseek-usage

Shows the DeepSeek platform prepaid balance in bb's Provider usage card, next
to the signed-in providers.

- `server.ts` — the backend: publishes the discoverable `provider-usage.v1`
  source contract (`listResources` / `getResource`), fetches balances from
  `api.deepseek.com`, and derives spend from balance drops in a kv ledger. A
  `bb deepseek-usage balance` CLI command prints the same data in a terminal.
- `skills/deepseek-usage/SKILL.md` — settings, CLI and constraints for agents.

## Setup

```
bb plugin install .                     # from this directory
bb plugin config deepseek-usage set apiKey <platform key>
```

Without a key the plugin falls back to the `DEEPSEEK_API_KEY` environment
variable of the bb server process, and reports `unauthenticated` when neither
is set — the card never shows 0%.

## How spend is derived

The official DeepSeek API reports remaining balances only. The plugin records
each observation; a later drop in a currency's balance counts as spend, a rise
as a top-up. Currencies with USD spend recorded since local midnight get a
"Spent today" window in the card (`$spent / $seen`); lifetime spend is kept in
the ledger but not displayed. Day-by-day or per-model usage is not available
from the public API.

## Verification

```
bb plugin rpc call deepseek-usage provider-usage.v1.listResources --input-file <(echo '{}')
bb deepseek-usage balance --refresh
```

## Configure

```
bb plugin config deepseek-usage
bb plugin reload deepseek-usage
```

## Types & API reference

The plugin API ships as the npm package `@get-bb/plugin-sdk`, pinned to an
exact version in `devDependencies`. After `npm install`, the full surface is
on disk at
`node_modules/@get-bb/plugin-sdk/bundled-types/bb-plugin-sdk.d.ts`; `bb plugin
types` syncs the pin to the running BB.
