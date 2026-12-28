---
name: deepseek-usage
description: Show DeepSeek platform balance and spend from bb — the Provider usage card, the provider-usage.v1 RPC source, or the bb deepseek-usage CLI command.
---

# DeepSeek Usage

This plugin reports the DeepSeek platform (api.deepseek.com) prepaid balance
into bb's Provider usage card, next to the signed-in providers. It publishes
the `provider-usage.v1` source contract (`listResources` / `getResource`).

## Use it

- Card: sidebar footer → Provider usage (chart icon). DeepSeek appears inside
  each machine group, next to the native providers, with the plan chip showing
  the balance.
- CLI: `bb deepseek-usage balance [--json] [--refresh]` — `--refresh` forces a
  fresh API call, the default reuses a result younger than 60 s.
- RPC:
  `bb plugin rpc call deepseek-usage provider-usage.v1.getResource --input-file <json>`
  with `{"resourceId": "platform", "refresh": false}`.

## Credentials

The key is resolved in this order:

1. the secret `apiKey` setting (`bb plugin config deepseek-usage set apiKey <key>`),
2. the `DEEPSEEK_API_KEY` environment variable of the bb server process.

A missing key shows `unauthenticated` in the card, never 0%.

## Constraints

- The official API exposes prepaid balances only (`GET /user/balance`): no
  per-request, per-model or per-day usage. Real usage history would need the
  platform web session token that dsh stores on the ThinkPad.
- Spend is derived from balance drops between observations and persisted in
  the plugin's kv ledger. A top-up (balance rise) resets only the baseline;
  spend between observations is still counted exactly once. Spend while the
  bb server is unable to observe (offline, key rotated) is invisible.
- Spend windows are built only for USD balances; the card renders window
  costs as USD. Other currencies show in the plan chip only.
- Resources are host-scoped, so the row shows under every non-ephemeral
  machine, but the balance is fetched once per bb server and the spend ledger
  is shared. Logs: `bb plugin logs deepseek-usage`.
