import OpenRouter from "openai";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_MODEL =
  process.env.OPENROUTER_MODEL ?? "arcee-ai/trinity-large-preview:free";

export function createOpenRouterClient(apiKey?: string): OpenRouter {
  const key = apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!key) {
    throw new Error("OPENROUTER_API_KEY environment variable is not set");
  }
  return new OpenRouter({
    baseURL: OPENROUTER_BASE_URL,
    apiKey: key,
    defaultHeaders: {
      "HTTP-Referer": "https://github.com/QuenumGerald/synth",
      "X-Title": "Astera",
    },
  });
}
