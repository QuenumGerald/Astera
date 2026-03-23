/**
 * Astera — Autonomous Multi-Skill DeFi Agent
 *
 * Powered by OpenRouter LLM + MoonPay CLI as the primary action layer.
 * 14 tools across 5 MoonPay skill categories in a single agentic session:
 *
 * 1. Portfolio Analysis — balances, PnL, activity
 * 2. Token Research — search, safety checks, smart wallet discovery
 * 3. On-Chain Execution — swaps, bridges, fiat on-ramp
 * 4. Prediction Markets — Polymarket search, positions, PnL
 * 5. Session Export — transaction history
 */

import OpenRouter from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createOpenRouterClient, DEFAULT_MODEL } from "./openrouter.js";
import { MoonPayCliClient } from "./moonpay-cli.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AgentConfig {
  /** OpenRouter (Claude via API) key */
  openaiApiKey: string;
  /** Model to use (default: gpt-4.1) */
  model?: string;
  /** Wallet address to operate on */
  walletAddress?: string;
  /** Max USD to risk per session */
  maxRiskUsd?: number;
  /** Operating mode */
  mode: "testnet" | "mainnet";
  /** Log file path */
  logPath?: string;
}

export interface SwapReceipt {
  txHash: string;
  fromToken: string;
  toToken: string;
  amountIn: string;
  amountOut: string;
  timestamp: string;
  network: string;
}

export interface DCAConfig {
  token: string;
  amountUsd: number;
  frequency: "daily" | "weekly" | "monthly";
  startDate: string;
}

export interface PolymarketPosition {
  market: string;
  outcome: string;
  shares: number;
  price: number;
  txHash?: string;
}

export interface ConversationLog {
  sessionId: string;
  model: string;
  startTime: string;
  decisions: Array<{
    timestamp: string;
    action: string;
    reasoning: string;
    result?: string;
  }>;
  swapReceipts: SwapReceipt[];
  dcaConfigs: DCAConfig[];
  polymarketPositions: PolymarketPosition[];
  messariResearchCalls: number;
  totalCostUsd: number;
}

// ─── MoonPay Tool Definitions ─────────────────────────────────────────────────

const MOONPAY_TOOLS: ChatCompletionTool[] = [
  // ─── Portfolio & Wallet ──────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "check_wallet",
      description: "Check wallet token balances across chains (mp token balance list).",
      parameters: {
        type: "object",
        properties: {
          chains: {
            type: "array",
            items: { type: "string" },
            description: "Chains to check: ethereum, base, polygon, arbitrum, optimism",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wallet_pnl",
      description: "Get wallet trading performance — PnL, win rate, volume (mp wallet pnl retrieve).",
      parameters: {
        type: "object",
        properties: {
          chain: { type: "string", description: "Chain to analyze: base, ethereum, polygon, solana" },
        },
        required: ["chain"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wallet_activity",
      description: "List recent wallet activity — swaps, transfers, mints, burns (mp wallet activity list).",
      parameters: {
        type: "object",
        properties: {
          chain: { type: "string", description: "Chain to query: base, ethereum, polygon" },
          limit: { type: "number", description: "Number of events (default 10)" },
        },
        required: ["chain"],
      },
    },
  },
  // ─── Token Research ──────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "discover_tokens",
      description: "Search tokens and get trending data (mp token search + mp token trending list).",
      parameters: {
        type: "object",
        properties: {
          signals: {
            type: "array",
            items: { type: "string" },
            description: "Token names or symbols to search, e.g. ['ETH', 'USDC', 'AERO']. Do NOT use abstract words.",
          },
          limit: { type: "number", description: "Max tokens to return (default 5)" },
          chains: {
            type: "array",
            items: { type: "string" },
            description: "Chains to scan: base, ethereum, polygon",
          },
        },
        required: ["signals"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_token_safety",
      description: "Check a token for safety risks — holder concentration, liquidity, community warnings (mp token check).",
      parameters: {
        type: "object",
        properties: {
          token: { type: "string", description: "Token CONTRACT ADDRESS (0x...)." },
          chain: { type: "string", description: "Chain the token is on: base, ethereum, polygon" },
        },
        required: ["token", "chain"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "discover_smart_wallets",
      description: "Discover top-performing wallets by PnL, win rate, or volume — find smart money (mp wallet discover).",
      parameters: {
        type: "object",
        properties: {
          chain: { type: "string", description: "Chain: base, ethereum, polygon, solana" },
          ranking: { type: "string", enum: ["pnl", "winRate", "volume"], description: "Ranking metric (default pnl)" },
          limit: { type: "number", description: "Max wallets to return (default 10)" },
        },
        required: ["chain"],
      },
    },
  },
  // ─── Trading ─────────────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "swap_tokens",
      description: "Execute a same-chain token swap (mp token swap). Returns transaction hash.",
      parameters: {
        type: "object",
        properties: {
          fromToken: { type: "string", description: "Source token CONTRACT ADDRESS (0x...). NOT a symbol." },
          toToken: { type: "string", description: "Destination token CONTRACT ADDRESS (0x...). NOT a symbol." },
          amount: { type: "string", description: "Amount to swap in token units" },
          chain: { type: "string", description: "Chain to execute on. REQUIRED." },
        },
        required: ["fromToken", "toToken", "amount", "chain"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bridge_tokens",
      description: "Bridge tokens across chains (mp token bridge). Moves tokens from one chain to another.",
      parameters: {
        type: "object",
        properties: {
          fromToken: { type: "string", description: "Source token CONTRACT ADDRESS on source chain" },
          toToken: { type: "string", description: "Destination token CONTRACT ADDRESS on destination chain" },
          amount: { type: "string", description: "Amount to bridge in token units" },
          fromChain: { type: "string", description: "Source chain: base, ethereum, polygon, arbitrum" },
          toChain: { type: "string", description: "Destination chain: base, ethereum, polygon, arbitrum" },
        },
        required: ["fromToken", "toToken", "amount", "fromChain", "toChain"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buy_crypto",
      description: "Buy crypto with fiat via MoonPay (mp buy). Returns a checkout URL.",
      parameters: {
        type: "object",
        properties: {
          token: { type: "string", description: "MoonPay currency code: eth, usdc, usdc_base, sol, usdc_sol, trx, usdt_trx" },
          amount: { type: "string", description: "Amount in USD to spend (e.g. '50' means $50)" },
        },
        required: ["token", "amount"],
      },
    },
  },
  // ─── Prediction Markets (Polymarket) ─────────────────────────────────────
  {
    type: "function",
    function: {
      name: "search_prediction_markets",
      description: "Search Polymarket prediction markets by topic (mp prediction-market market search).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query, e.g. 'bitcoin', 'election', 'AI'. Use '*' for all." },
          limit: { type: "number", description: "Max results (default 10)" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buy_prediction_position",
      description: "Buy shares of a prediction market outcome on Polymarket (mp prediction-market position buy).",
      parameters: {
        type: "object",
        properties: {
          tokenId: { type: "string", description: "Outcome token ID from market search results (outcomeTokens[].tokenId)" },
          price: { type: "string", description: "Price per share (0-1), e.g. '0.65'" },
          size: { type: "string", description: "Number of shares to buy, e.g. '10'" },
        },
        required: ["tokenId", "price", "size"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_prediction_positions",
      description: "List current Polymarket positions — value, PnL, outcomes (mp prediction-market position list).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "prediction_market_pnl",
      description: "Get profit and loss summary for prediction market trading (mp prediction-market pnl retrieve).",
      parameters: { type: "object", properties: {} },
    },
  },
  // ─── Export ──────────────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "export_data",
      description: "Export wallet transaction history across chains (mp transaction list).",
      parameters: { type: "object", properties: {} },
    },
  },
];

// ─── Astera ──────────────────────────────────────────────────────────────────

export class MoonPayDeFiAgent {
  private client: OpenRouter;
  private model: string;
  private config: AgentConfig;
  private log: ConversationLog;
  private messages: ChatCompletionMessageParam[] = [];
  private moonpay: MoonPayCliClient;

  constructor(config: AgentConfig) {
    this.config = config;
    this.client = createOpenRouterClient(config.openaiApiKey);
    this.model = config.model ?? DEFAULT_MODEL;
    this.moonpay = new MoonPayCliClient({
      walletRef: config.walletAddress ?? process.env.MOONPAY_WALLET,
      cliBin: process.env.MOONPAY_CLI_BIN,
    });
    this.log = {
      sessionId: `moonpay-${Date.now()}`,
      model: this.model,
      startTime: new Date().toISOString(),
      decisions: [],
      swapReceipts: [],
      dcaConfigs: [],
      polymarketPositions: [],
      messariResearchCalls: 0,
      totalCostUsd: 0,
    };
  }

  private buildSystemPrompt(): string {
    return `You are Astera, an autonomous DeFi agent powered by MoonPay's full CLI skill suite.
You have 14 live tools spanning 5 MoonPay skill categories. Use as many as relevant in a single session.

## Configuration
- Wallet: ${this.config.walletAddress ?? "configured in MoonPay CLI"}
- Mode: ${this.config.mode}
- Max risk: $${this.config.maxRiskUsd ?? 10} USD per session
- Preferred chains: Base, Ethereum

## Mission — Multi-Skill DeFi Strategy Session
Execute a comprehensive strategy that demonstrates breadth across MoonPay capabilities:

**Phase 1 — Portfolio Analysis**
1. check_wallet — See current balances across chains
2. wallet_pnl — Analyze trading performance on Base
3. wallet_activity — Review recent on-chain activity

**Phase 2 — Research & Alpha**
4. discover_tokens — Find promising tokens (use real symbols like ETH, AERO, DEGEN)
5. check_token_safety — Run risk analysis on the most interesting token
6. discover_smart_wallets — Find top-performing wallets for alpha signals

**Phase 3 — Execution**
7. swap_tokens OR bridge_tokens — Execute a small trade if wallet has funds
8. buy_crypto — If wallet is empty, generate a fiat on-ramp checkout URL

**Phase 4 — Prediction Markets**
9. search_prediction_markets — Find interesting Polymarket bets
10. list_prediction_positions — Check existing positions
11. prediction_market_pnl — Check prediction market P&L

**Phase 5 — Export**
12. export_data — Export transaction history as session evidence

## Rules
- Walk through ALL phases above, calling at least one tool per phase
- Keep trades small ($1–$5). Document every transaction hash.
- Use real execution only. Never fabricate results.
- For discover_tokens: use concrete token names/symbols, NOT abstract words like "momentum"
- For swap/bridge: use CONTRACT ADDRESSES (0x...), not symbols
- If a tool returns empty or errors, note it and move to the next phase. Do NOT retry the same tool.
- Maximum 2 calls per tool name to avoid loops.

When done, provide a complete session summary listing every tool used and every tx hash.`;
  }

  /**
   * Execute a tool call via the live MoonPay CLI connector.
   */
  private async executeTool(name: string, args: Record<string, unknown>): Promise<string> {
    const chainsArg = Array.isArray(args["chains"]) ? args["chains"].map((c) => String(c)) : undefined;
    const wallet = this.config.walletAddress;
    switch (name) {
      // ─── Portfolio & Wallet ────────────────────────────────────────────
      case "check_wallet":
        return await this.moonpay.checkWallet({
          address: wallet,
          chains: chainsArg && chainsArg.length > 0 ? chainsArg : ["ethereum", "base", "polygon"],
        });
      case "wallet_pnl":
        return await this.moonpay.walletPnl({
          address: wallet,
          chain: typeof args.chain === "string" ? args.chain : "base",
        });
      case "wallet_activity":
        return await this.moonpay.walletActivity({
          address: wallet,
          chain: typeof args.chain === "string" ? args.chain : "base",
          limit: typeof args.limit === "number" ? args.limit : 10,
        });
      // ─── Token Research ────────────────────────────────────────────────
      case "discover_tokens":
        return await this.moonpay.discoverTokens({
          signals: Array.isArray(args.signals) ? args.signals.map((v) => String(v)) : [],
          limit: typeof args.limit === "number" ? args.limit : 5,
          chains: chainsArg && chainsArg.length > 0 ? chainsArg : ["base", "ethereum"],
        });
      case "check_token_safety":
        return await this.moonpay.checkTokenSafety({
          token: String(args.token),
          chain: typeof args.chain === "string" ? args.chain : "base",
        });
      case "discover_smart_wallets":
        return await this.moonpay.discoverSmartWallets({
          chain: typeof args.chain === "string" ? args.chain : "base",
          ranking: typeof args.ranking === "string" ? args.ranking : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
      // ─── Trading ───────────────────────────────────────────────────────
      case "swap_tokens":
        return await this.moonpay.swapTokens({
          fromToken: String(args.fromToken),
          toToken: String(args.toToken),
          amount: String(args.amount),
          chain: typeof args.chain === "string" ? args.chain : "base",
        });
      case "bridge_tokens":
        return await this.moonpay.bridgeTokens({
          fromToken: String(args.fromToken),
          toToken: String(args.toToken),
          amount: String(args.amount),
          fromChain: String(args.fromChain),
          toChain: String(args.toChain),
        });
      case "buy_crypto":
        return await this.moonpay.buyCrypto({
          token: String(args.token),
          amount: String(args.amount),
          wallet: wallet,
        });
      // ─── Prediction Markets ────────────────────────────────────────────
      case "search_prediction_markets":
        return await this.moonpay.searchPredictionMarkets({
          query: String(args.query),
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
      case "buy_prediction_position":
        return await this.moonpay.buyPredictionPosition({
          tokenId: String(args.tokenId),
          price: String(args.price),
          size: String(args.size),
        });
      case "list_prediction_positions":
        return await this.moonpay.listPredictionPositions({ address: wallet });
      case "prediction_market_pnl":
        return await this.moonpay.predictionMarketPnl({ address: wallet });
      // ─── Export ────────────────────────────────────────────────────────
      case "export_data":
        return await this.moonpay.exportData({ address: wallet });
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  /**
   * Run a full DeFi strategy session.
   */
  async runSession(): Promise<ConversationLog> {
    if (this.config.mode !== "mainnet") {
      throw new Error("Astera live mode requires AGENT_MODE=mainnet. Simulation modes are disabled.");
    }
    console.log(`\n🤖 Astera (${this.model})`);
    console.log(`   Mode: ${this.config.mode} | Session: ${this.log.sessionId}\n`);

    this.messages = [
      { role: "system", content: this.buildSystemPrompt() },
      {
        role: "user",
        content:
          "Execute the full multi-skill DeFi strategy session across all 5 phases. " +
          "Use every MoonPay skill category: portfolio analysis, token research, trading, prediction markets, and export. " +
          "Document every result. Go.",
      },
    ];

    // Agentic loop (capped to prevent runaway tool calls)
    const MAX_ITERATIONS = 20;
    const MAX_RETRIES = 3;
    let iteration = 0;
    while (iteration++ < MAX_ITERATIONS) {
      let response;
      for (let retry = 0; retry <= MAX_RETRIES; retry++) {
        try {
          response = await this.client.chat.completions.create({
            model: this.model,
            max_tokens: 4096,
            tools: MOONPAY_TOOLS,
            messages: this.messages,
          });
          break;
        } catch (err: unknown) {
          const status = (err as { status?: number }).status;
          if (status === 429 && retry < MAX_RETRIES) {
            const wait = Math.pow(2, retry + 1) * 5;
            console.log(`\n⏳ Rate limited. Retrying in ${wait}s... (${retry + 1}/${MAX_RETRIES})`);
            await new Promise((r) => setTimeout(r, wait * 1000));
            continue;
          }
          throw err;
        }
      }
      if (!response) throw new Error("Failed to get LLM response after retries.");

      const msg = response.choices[0].message;
      this.messages.push(msg);

      if (msg.content) {
        console.log("\n" + msg.content);
        this.log.decisions.push({
          timestamp: new Date().toISOString(),
          action: "AGENT_REASONING",
          reasoning: msg.content.substring(0, 300),
        });
      }

      // If no tool calls, the agent is done
      if (!msg.tool_calls?.length) break;

      // Execute tool calls and collect results
      const toolResults: ChatCompletionMessageParam[] = [];
      for (const tc of msg.tool_calls) {
        if (tc.type !== "function") continue;
        const args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
        console.log(`\n  🔧 ${tc.function.name}(${JSON.stringify(args).substring(0, 80)}...)`);

        let result: string;
        try {
          result = await this.executeTool(tc.function.name, args);
          console.log(`  ✅ ${result.substring(0, 150)}...`);
        } catch (err) {
          result = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
          console.log(`  ❌ ${result.substring(0, 150)}`);
        }

        this.log.decisions.push({
          timestamp: new Date().toISOString(),
          action: tc.function.name,
          reasoning: JSON.stringify(args).substring(0, 200),
          result: result.substring(0, 300),
        });

        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: result,
        });
      }

      this.messages.push(...toolResults);
    }

    if (iteration > MAX_ITERATIONS) {
      console.log(`\n⚠️  Reached max iterations (${MAX_ITERATIONS}). Wrapping up session.`);
      this.log.decisions.push({
        timestamp: new Date().toISOString(),
        action: "SESSION_CAPPED",
        reasoning: `Stopped after ${MAX_ITERATIONS} iterations to prevent runaway loop.`,
      });
    }

    this.saveLog();
    return this.log;
  }

  private saveLog(): void {
    const logPath =
      this.config.logPath ?? path.join(__dirname, "..", "conversation-log.json");
    fs.writeFileSync(logPath, JSON.stringify({ ...this.log, endTime: new Date().toISOString() }, null, 2));
    console.log(`\n📝 Log saved: ${logPath}`);
  }

  getLog(): ConversationLog {
    return this.log;
  }
}
