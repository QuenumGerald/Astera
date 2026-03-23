/**
 * Astera — Entry Point
 *
 * Setup:
 *   npm i -g @moonpay/cli && npx skills add moonpay/skills
 *   export OPENROUTER_API_KEY=sk-or-...
 *   export WALLET_ADDRESS=0x...
 *   npm run dev
 */

import "dotenv/config";
import { MoonPayDeFiAgent, type AgentConfig } from "./agent.js";

async function main() {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error("❌ OPENROUTER_API_KEY not set");
    process.exit(1);
  }

  const mode = (process.env.AGENT_MODE ?? "mainnet") as AgentConfig["mode"];
  if (mode !== "mainnet") {
    console.error("❌ Astera no longer supports simulated modes. Set AGENT_MODE=mainnet.");
    process.exit(1);
  }
  if (!process.env.WALLET_ADDRESS && !process.env.MOONPAY_WALLET) {
    console.error("❌ Astera live mode requires WALLET_ADDRESS or MOONPAY_WALLET.");
    process.exit(1);
  }

  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║               Astera — Fintech MVP                   ║");
  console.log("║   OpenRouter + MoonPay infra for real financial ops  ║");
  console.log("╚══════════════════════════════════════════════════════╝");

  const agent = new MoonPayDeFiAgent({
    openaiApiKey: apiKey,
    model: process.env.OPENROUTER_MODEL,
    walletAddress: process.env.WALLET_ADDRESS,
    maxRiskUsd: parseFloat(process.env.MAX_RISK_USD ?? "10"),
    mode,
    logPath: process.env.LOG_PATH,
  });

  const log = await agent.runSession();

  // Count unique tool categories used
  const toolNames = new Set(log.decisions.filter(d => d.action !== "AGENT_REASONING" && d.action !== "SESSION_CAPPED").map(d => d.action));
  const categories = {
    portfolio: ["check_wallet", "wallet_pnl", "wallet_activity"].filter(t => toolNames.has(t)),
    research: ["discover_tokens", "check_token_safety", "discover_smart_wallets"].filter(t => toolNames.has(t)),
    trading: ["swap_tokens", "bridge_tokens", "buy_crypto"].filter(t => toolNames.has(t)),
    prediction: ["search_prediction_markets", "buy_prediction_position", "list_prediction_positions", "prediction_market_pnl"].filter(t => toolNames.has(t)),
    export: ["export_data"].filter(t => toolNames.has(t)),
  };
  const activeCategories = Object.entries(categories).filter(([, tools]) => tools.length > 0);

  console.log("\n📊 Session Summary:");
  console.log(`   Tools used:           ${toolNames.size} / 14`);
  console.log(`   Skill categories:     ${activeCategories.length} / 5`);
  console.log(`   Total decisions:      ${log.decisions.length}`);
  for (const [cat, tools] of activeCategories) {
    console.log(`   ✅ ${cat}: ${tools.join(", ")}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
