import { spawn } from "child_process";

export type MoonPayCliTool =
  | "check_wallet"
  | "discover_tokens"
  | "swap_tokens"
  | "bridge_tokens"
  | "check_token_safety"
  | "wallet_pnl"
  | "wallet_activity"
  | "discover_smart_wallets"
  | "search_prediction_markets"
  | "buy_prediction_position"
  | "list_prediction_positions"
  | "prediction_market_pnl"
  | "buy_crypto"
  | "export_data";

export interface MoonPayCliOptions {
  command?: string;
  cliBin?: string;
  timeoutMs?: number;
  walletRef?: string;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function normalizeOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return trimmed;
  }
}

function asArg(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.join(",");
  return String(value);
}

function requireNonEmpty(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${name} is required.`);
  }
  return trimmed;
}

export class MoonPayCliClient {
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly walletRef?: string;

  constructor(options: MoonPayCliOptions = {}) {
    this.command = options.cliBin ?? options.command ?? "mp";
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.walletRef = options.walletRef;
  }

  private run(args: string[], input?: string): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.command, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, this.timeoutMs);

      proc.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      proc.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      proc.on("error", (error) => {
        clearTimeout(timer);
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(
            new Error(
              `MoonPay CLI binary not found: ${this.command}. Install @moonpay/cli or set MOONPAY_CLI_BIN.`
            )
          );
          return;
        }
        reject(error);
      });
      proc.on("close", (exitCode) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`MoonPay CLI command timed out: ${this.command} ${args.join(" ")}`));
          return;
        }
        resolve({ stdout, stderr, exitCode: exitCode ?? 0 });
      });

      if (input) {
        proc.stdin.write(input);
      }
      proc.stdin.end();
    });
  }

  private async runVariants(label: string, variants: string[][]): Promise<string> {
    let lastError = "";

    for (const variant of variants) {
      try {
        const result = await this.run(variant);
        if (result.exitCode === 0) {
          return normalizeOutput(result.stdout);
        }
        const raw = result.stderr || result.stdout || `exit ${result.exitCode}`;
        lastError = (typeof raw === "string" ? raw : JSON.stringify(raw)).trim();
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    throw new Error(`MoonPay CLI command failed for ${label}. Last error: ${lastError}`);
  }

  private buildChainFlags(chains?: string[]): string[] {
    if (!chains || chains.length === 0) return [];
    return ["--chain", chains[0]];
  }

  async checkWallet(args: { address?: string; chains?: string[] }): Promise<string> {
    const address = args.address ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!address) {
      throw new Error("check_wallet requires a wallet address via args.address or WALLET_ADDRESS.");
    }
    const chains = args.chains && args.chains.length > 0 ? args.chains : ["ethereum", "base", "polygon"];

    // --wallet and --chain are both required per the CLI
    const results: Record<string, string> = {};
    for (const chain of chains) {
      try {
        results[chain] = await this.runVariants(`token balance list (${chain})`, [
          ["token", "balance", "list", "--wallet", address, "--chain", chain],
        ]);
      } catch {
        results[chain] = "(no data)";
      }
    }
    return JSON.stringify(results, null, 2);
  }

  async discoverTokens(args: {
    signals: string[];
    limit?: number;
    minLiquidityUsd?: number;
    chains?: string[];
  }): Promise<string> {
    if (args.signals.length === 0) {
      throw new Error("discover_tokens requires at least one search signal.");
    }
    const limit = args.limit ?? 5;
    const minLiquidityUsd = args.minLiquidityUsd;
    const chainFlags = this.buildChainFlags(args.chains);
    const chains = args.chains && args.chains.length > 0 ? args.chains : ["base"];

    // token search: search each signal individually so --query gets a single term
    const searchResults: Record<string, string> = {};
    for (const signal of args.signals) {
      try {
        searchResults[signal] = await this.runVariants(`token search (${signal})`, [
          ["token", "search", "--query", signal, "--limit", String(limit), ...chainFlags],
          ["token", "search", "--query", signal, "--limit", String(limit)],
          ["token", "search", "--query", signal],
        ]);
      } catch {
        searchResults[signal] = "(no results)";
      }
    }

    // token trending list: --chain is REQUIRED, so iterate per chain
    const trendingResults: string[] = [];
    for (const chain of chains) {
      try {
        const result = await this.runVariants(`token trending list (${chain})`, [
          ["token", "trending", "list", "--chain", chain, "--limit", String(limit)],
          ["token", "trending", "list", "--chain", chain],
        ]);
        trendingResults.push(result);
      } catch {
        // skip chains that fail
      }
    }
    const trending = trendingResults.length > 0 ? trendingResults.join("\n") : "(no trending data)";

    const output = {
      signals: args.signals,
      limit,
      minLiquidityUsd,
      search: searchResults,
      trending,
    };
    return JSON.stringify(output, null, 2);
  }

  async swapTokens(args: {
    fromToken: string;
    toToken: string;
    amount: string;
    chain?: string;
    slippageBps?: number;
  }): Promise<string> {
    const walletRef = this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!walletRef) {
      throw new Error("swap_tokens requires a wallet reference via WALLET_ADDRESS or MOONPAY_WALLET.");
    }
    const fromToken = requireNonEmpty("fromToken", args.fromToken);
    const toToken = requireNonEmpty("toToken", args.toToken);
    const amount = requireNonEmpty("amount", args.amount);
    const chain = args.chain ?? "base";

    return this.runVariants("token swap", [
      [
        "token",
        "swap",
        "--wallet",
        walletRef,
        "--chain",
        chain,
        "--from-token",
        fromToken,
        "--to-token",
        toToken,
        "--from-amount",
        amount,
      ],
    ]);
  }

  async exportData(args: { address?: string; period?: string; format?: string }): Promise<string> {
    const address = args.address ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!address) {
      throw new Error("export_data requires a wallet address via args.address or WALLET_ADDRESS.");
    }
    const chains = ["ethereum", "base", "polygon"];

    // No export-data command exists; use transaction list per chain instead
    const results: Record<string, string> = {};
    for (const chain of chains) {
      try {
        results[chain] = await this.runVariants(`transaction list (${chain})`, [
          ["transaction", "list", "--wallet", address, "--chain", chain],
        ]);
      } catch {
        results[chain] = "(no transactions)";
      }
    }
    return JSON.stringify(results, null, 2);
  }

  // ─── Bridge ───────────────────────────────────────────────────────────────
  async bridgeTokens(args: {
    fromToken: string;
    toToken: string;
    amount: string;
    fromChain: string;
    toChain: string;
  }): Promise<string> {
    const walletRef = this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!walletRef) {
      throw new Error("bridge_tokens requires a wallet reference via WALLET_ADDRESS or MOONPAY_WALLET.");
    }
    return this.runVariants("token bridge", [
      [
        "token", "bridge",
        "--from-wallet", walletRef,
        "--from-chain", args.fromChain,
        "--from-token", requireNonEmpty("fromToken", args.fromToken),
        "--from-amount", requireNonEmpty("amount", args.amount),
        "--to-chain", args.toChain,
        "--to-token", requireNonEmpty("toToken", args.toToken),
      ],
    ]);
  }

  // ─── Token Safety Check ──────────────────────────────────────────────────
  async checkTokenSafety(args: { token: string; chain: string }): Promise<string> {
    return this.runVariants("token check", [
      ["token", "check", "--token", requireNonEmpty("token", args.token), "--chain", args.chain],
    ]);
  }

  // ─── Wallet PnL ──────────────────────────────────────────────────────────
  async walletPnl(args: { address?: string; chain: string }): Promise<string> {
    const address = args.address ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!address) throw new Error("walletPnl requires a wallet address.");
    return this.runVariants("wallet pnl retrieve", [
      ["wallet", "pnl", "retrieve", "--wallet", address, "--chain", args.chain],
    ]);
  }

  // ─── Wallet Activity ─────────────────────────────────────────────────────
  async walletActivity(args: { address?: string; chain: string; limit?: number }): Promise<string> {
    const address = args.address ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!address) throw new Error("walletActivity requires a wallet address.");
    const limit = args.limit ?? 10;
    return this.runVariants("wallet activity list", [
      ["wallet", "activity", "list", "--wallet", address, "--chain", args.chain, "--limit", String(limit)],
    ]);
  }

  // ─── Discover Smart Wallets ──────────────────────────────────────────────
  async discoverSmartWallets(args: { chain: string; ranking?: string; limit?: number }): Promise<string> {
    const ranking = args.ranking ?? "pnl";
    const limit = args.limit ?? 10;
    return this.runVariants("wallet discover", [
      ["wallet", "discover", "--chain", args.chain, "--ranking", ranking, "--limit", String(limit)],
    ]);
  }

  // ─── Prediction Market Search ────────────────────────────────────────────
  async searchPredictionMarkets(args: { query: string; limit?: number }): Promise<string> {
    const limit = args.limit ?? 10;
    return this.runVariants("prediction-market market search", [
      ["prediction-market", "market", "search", "--provider", "polymarket", "--query", args.query, "--limit", String(limit)],
    ]);
  }

  // ─── Prediction Market Buy ───────────────────────────────────────────────
  async buyPredictionPosition(args: {
    tokenId: string;
    price: string;
    size: string;
  }): Promise<string> {
    const walletRef = this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!walletRef) throw new Error("buyPredictionPosition requires a wallet reference.");
    return this.runVariants("prediction-market position buy", [
      [
        "prediction-market", "position", "buy",
        "--wallet", walletRef,
        "--provider", "polymarket",
        "--tokenId", requireNonEmpty("tokenId", args.tokenId),
        "--price", requireNonEmpty("price", args.price),
        "--size", requireNonEmpty("size", args.size),
      ],
    ]);
  }

  // ─── Prediction Market Positions ─────────────────────────────────────────
  async listPredictionPositions(args: { address?: string }): Promise<string> {
    const address = args.address ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!address) throw new Error("listPredictionPositions requires a wallet address.");
    return this.runVariants("prediction-market position list", [
      ["prediction-market", "position", "list", "--wallet", address, "--provider", "polymarket"],
    ]);
  }

  // ─── Prediction Market PnL ───────────────────────────────────────────────
  async predictionMarketPnl(args: { address?: string }): Promise<string> {
    const address = args.address ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!address) throw new Error("predictionMarketPnl requires a wallet address.");
    return this.runVariants("prediction-market pnl retrieve", [
      ["prediction-market", "pnl", "retrieve", "--wallet", address, "--provider", "polymarket"],
    ]);
  }

  // ─── Buy Crypto (fiat on-ramp) ───────────────────────────────────────────
  async buyCrypto(args: { token: string; amount: string; wallet?: string }): Promise<string> {
    const wallet = args.wallet ?? this.walletRef ?? process.env.WALLET_ADDRESS;
    if (!wallet) throw new Error("buyCrypto requires a wallet address.");
    return this.runVariants("buy", [
      [
        "buy",
        "--token", requireNonEmpty("token", args.token),
        "--amount", requireNonEmpty("amount", args.amount),
        "--wallet", wallet,
      ],
    ]);
  }

  async invoke(tool: MoonPayCliTool, args: Record<string, unknown>): Promise<string> {
    switch (tool) {
      case "check_wallet":
        return this.checkWallet({
          address: typeof args.address === "string" ? args.address : undefined,
          chains: Array.isArray(args.chains) ? args.chains.filter((v): v is string => typeof v === "string") : undefined,
        });
      case "discover_tokens":
        return this.discoverTokens({
          signals: Array.isArray(args.signals)
            ? args.signals.filter((v): v is string => typeof v === "string")
            : [],
          limit: typeof args.limit === "number" ? args.limit : undefined,
          minLiquidityUsd: typeof args.minLiquidityUsd === "number" ? args.minLiquidityUsd : undefined,
          chains: Array.isArray(args.chains) ? args.chains.filter((v): v is string => typeof v === "string") : undefined,
        });
      case "swap_tokens":
        return this.swapTokens({
          fromToken: requireNonEmpty("fromToken", asArg(args.fromToken || args.from)),
          toToken: requireNonEmpty("toToken", asArg(args.toToken || args.to)),
          amount: requireNonEmpty("amount", asArg(args.amount)),
          chain: typeof args.chain === "string" ? args.chain : undefined,
          slippageBps: typeof args.slippageBps === "number" ? args.slippageBps : undefined,
        });
      case "bridge_tokens":
        return this.bridgeTokens({
          fromToken: requireNonEmpty("fromToken", asArg(args.fromToken)),
          toToken: requireNonEmpty("toToken", asArg(args.toToken)),
          amount: requireNonEmpty("amount", asArg(args.amount)),
          fromChain: requireNonEmpty("fromChain", asArg(args.fromChain)),
          toChain: requireNonEmpty("toChain", asArg(args.toChain)),
        });
      case "check_token_safety":
        return this.checkTokenSafety({
          token: requireNonEmpty("token", asArg(args.token)),
          chain: requireNonEmpty("chain", asArg(args.chain)),
        });
      case "wallet_pnl":
        return this.walletPnl({
          address: typeof args.address === "string" ? args.address : undefined,
          chain: requireNonEmpty("chain", asArg(args.chain)),
        });
      case "wallet_activity":
        return this.walletActivity({
          address: typeof args.address === "string" ? args.address : undefined,
          chain: requireNonEmpty("chain", asArg(args.chain)),
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
      case "discover_smart_wallets":
        return this.discoverSmartWallets({
          chain: requireNonEmpty("chain", asArg(args.chain)),
          ranking: typeof args.ranking === "string" ? args.ranking : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
      case "search_prediction_markets":
        return this.searchPredictionMarkets({
          query: requireNonEmpty("query", asArg(args.query)),
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
      case "buy_prediction_position":
        return this.buyPredictionPosition({
          tokenId: requireNonEmpty("tokenId", asArg(args.tokenId)),
          price: requireNonEmpty("price", asArg(args.price)),
          size: requireNonEmpty("size", asArg(args.size)),
        });
      case "list_prediction_positions":
        return this.listPredictionPositions({
          address: typeof args.address === "string" ? args.address : undefined,
        });
      case "prediction_market_pnl":
        return this.predictionMarketPnl({
          address: typeof args.address === "string" ? args.address : undefined,
        });
      case "buy_crypto":
        return this.buyCrypto({
          token: requireNonEmpty("token", asArg(args.token)),
          amount: requireNonEmpty("amount", asArg(args.amount)),
          wallet: typeof args.wallet === "string" ? args.wallet : undefined,
        });
      case "export_data":
        return this.exportData({
          address: typeof args.address === "string" ? args.address : undefined,
          period: typeof args.period === "string" ? args.period : undefined,
          format: typeof args.format === "string" ? args.format : undefined,
        });
      default:
        throw new Error(`Unsupported MoonPay CLI tool: ${tool}`);
    }
  }
}
