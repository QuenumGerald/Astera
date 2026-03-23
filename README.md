# Astera

> Autonomous multi-skill DeFi agent powered by MoonPay CLI

Astera is an autonomous DeFi agent that uses the **MoonPay CLI as its primary action layer**. It connects an LLM (via OpenRouter) to 14 live MoonPay CLI tools spanning 5 skill categories — portfolio management, token research, on-chain trading, prediction markets, and data export — all orchestrated in a single agentic session.

## What It Does

```
Portfolio Analysis → Token Research → On-Chain Execution → Prediction Markets → Session Export
```

A single `npm run dev` runs the full multi-phase workflow:

| Phase | Tools Used | MoonPay CLI Commands |
|-------|-----------|---------------------|
| **1. Portfolio Analysis** | `check_wallet`, `wallet_pnl`, `wallet_activity` | `mp token balance list`, `mp wallet pnl retrieve`, `mp wallet activity list` |
| **2. Token Research** | `discover_tokens`, `check_token_safety`, `discover_smart_wallets` | `mp token search`, `mp token trending list`, `mp token check`, `mp wallet discover` |
| **3. Execution** | `swap_tokens`, `bridge_tokens`, `buy_crypto` | `mp token swap`, `mp token bridge`, `mp buy` |
| **4. Prediction Markets** | `search_prediction_markets`, `buy_prediction_position`, `list_prediction_positions`, `prediction_market_pnl` | `mp prediction-market market search`, `mp prediction-market position buy/list`, `mp prediction-market pnl retrieve` |
| **5. Export** | `export_data` | `mp transaction list` |

## Quick Start

### Prerequisites

```bash
npm i -g @moonpay/cli    # Install MoonPay CLI
mp login                 # Authenticate
mp wallet create         # Create a wallet (if you don't have one)
```

### Install & Run

```bash
cd astera
npm install

# Configure
cp .env.example .env
# Edit .env locally — set OPENROUTER_API_KEY and WALLET_ADDRESS
# Do not commit this file

# Run the agent
npm run dev
```

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `OPENROUTER_API_KEY` | Yes | OpenRouter API key ([openrouter.ai](https://openrouter.ai)) |
| `WALLET_ADDRESS` | Yes | Your EVM wallet address (from `mp wallet list`) |
| `OPENROUTER_MODEL` | No | LLM model override (default: `arcee-ai/trinity-large-preview:free`) |
| `MOONPAY_CLI_BIN` | No | Path to MoonPay CLI binary (default: `mp`) |
| `AGENT_MODE` | No | Must be `mainnet` (default) |
| `MAX_RISK_USD` | No | Safety cap per session in USD (default: `10`) |

All keys stay local in your environment or `.env` file. Nothing secret should be committed to the repository.

## Architecture

```
┌───────────────────────────────────────────────┐
│          OpenRouter LLM API                   │
│   (arcee-ai/trinity-large-preview:free)       │
└──────────────────┬────────────────────────────┘
                   │ tool calls
┌──────────────────▼────────────────────────────┐
│          Agentic Tool Loop (agent.ts)         │
│   system prompt → LLM → tool calls → results │
│   retry on 429 · max 20 iterations · error    │
│   recovery via tool result feedback           │
└──────────────────┬────────────────────────────┘
                   │ invoke()
┌──────────────────▼────────────────────────────┐
│       MoonPay CLI Client (moonpay-cli.ts)     │
│   14 methods · spawns `mp` subprocesses       │
│   per-chain iteration · error normalization   │
└──────────────────┬────────────────────────────┘
                   │
    ┌──────────────┼──────────────┐
    ▼              ▼              ▼
 Portfolio      Trading      Prediction
 & Wallet       & Bridge      Markets
    │              │              │
    ▼              ▼              ▼
  mp token      mp token      mp prediction-
  balance       swap/bridge   market search/
  list          mp buy        position/pnl
  mp wallet
  pnl/activity
  /discover
```

## MoonPay CLI Skills Used — 14 Tools, 5 Categories

| Category | Tool | CLI Command | Description |
|----------|------|-------------|-------------|
| **Portfolio** | `check_wallet` | `mp token balance list` | Token balances per chain |
| | `wallet_pnl` | `mp wallet pnl retrieve` | Trading PnL, win rate, volume |
| | `wallet_activity` | `mp wallet activity list` | Recent swaps, transfers, mints |
| **Research** | `discover_tokens` | `mp token search` + `mp token trending list` | Search & trending tokens |
| | `check_token_safety` | `mp token check` | Risk analysis (holder concentration, liquidity) |
| | `discover_smart_wallets` | `mp wallet discover` | Top wallets by PnL / win rate |
| **Trading** | `swap_tokens` | `mp token swap` | Same-chain token swap |
| | `bridge_tokens` | `mp token bridge` | Cross-chain token bridge |
| | `buy_crypto` | `mp buy` | Fiat on-ramp (checkout URL) |
| **Prediction** | `search_prediction_markets` | `mp prediction-market market search` | Search Polymarket events |
| | `buy_prediction_position` | `mp prediction-market position buy` | Buy outcome shares |
| | `list_prediction_positions` | `mp prediction-market position list` | View open positions |
| | `prediction_market_pnl` | `mp prediction-market pnl retrieve` | Prediction market P&L |
| **Export** | `export_data` | `mp transaction list` | Transaction history per chain |

## Sample Session Output

Run a live session locally and capture the resulting CLI output, transaction hashes, and export artifacts for submission evidence.

## Conversation Log

Every session produces `conversation-log.json` with full decision audit trail:

```json
{
  "sessionId": "moonpay-1774226096220",
  "model": "arcee-ai/trinity-large-preview:free",
  "startTime": "2026-03-23T00:34:56.220Z",
  "decisions": [
    {
      "timestamp": "2026-03-23T00:35:07.714Z",
      "action": "check_wallet",
      "reasoning": "{\"chains\":[\"ethereum\",\"base\",\"polygon\"]}",
      "result": "{\"ethereum\": \"(empty)\", \"base\": \"USR: 0.000004...\"}"
    },
    {
      "timestamp": "2026-03-23T00:35:57.464Z",
      "action": "buy_crypto",
      "reasoning": "{\"token\":\"usdc\",\"amount\":\"10\"}",
      "result": "url: https://buy.moonpay.com/..."
    }
  ],
  "endTime": "2026-03-23T00:36:28.768Z"
}
```

## Key Design Decisions

- **CLI-first**: All on-chain actions go through the MoonPay CLI (`mp`), not custom RPC calls. The agent spawns `mp` subprocesses for every tool invocation.
- **Per-chain iteration**: CLI commands that require `--chain` are called once per chain and results are aggregated. This handles the CLI's strict requirement for a single `--chain` flag.
- **Error recovery**: Tool errors are caught and fed back to the LLM as tool results, allowing the agent to adapt (e.g., try `buy_crypto` when `swap_tokens` fails due to empty balance).
- **Rate-limit resilience**: 429 errors from OpenRouter trigger exponential backoff retries (10s → 20s → 40s).
- **Loop guard**: The agentic loop is capped at 20 iterations with per-tool call limits in the system prompt to prevent runaway behavior.

## Project Structure

```
astera/
├── src/
│   ├── index.ts          # Entry point, session summary
│   ├── agent.ts          # Agentic loop, 14 tool definitions, system prompt
│   ├── moonpay-cli.ts    # CLI wrapper — 14 methods mapping to mp subcommands
│   └── openrouter.ts     # OpenRouter client setup
├── conversation-log.json # Session audit trail (generated)
├── .env                  # Configuration
├── package.json
└── tsconfig.json
```

## License

MIT
