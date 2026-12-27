import { chatgptTool } from "./commands/chatgpt.ts";
import { geminiTool } from "./commands/gemini.ts";
import { perplexityTool } from "./commands/perplexity.ts";
import type { ToolDefinition } from "./types.ts";

export const toolRegistry: readonly ToolDefinition[] = [chatgptTool, geminiTool, perplexityTool];

export function findTool(registry: readonly ToolDefinition[], area: string): ToolDefinition | undefined {
  return registry.find((tool) => tool.area === area || tool.aliases?.includes(area));
}
