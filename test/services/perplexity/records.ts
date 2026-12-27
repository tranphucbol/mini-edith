/**
 * Perplexity records in the shape its web app answered on December 27, 2026, with made-up content. Fields mini-edith
 * does not read are kept only where reading them by mistake would show.
 */

export const conversationId = "0f1e2d3c-4b5a-4968-8776-655443322110";

const flags = { is_attachment: false, is_memory: false, is_conversation_history: false, is_widget: false };

export const webResults = [
  { name: "Paris", snippet: "A city.", timestamp: "", url: "https://example.org/paris", ...flags },
  { name: "France", snippet: "A country.", timestamp: "", url: "https://example.com/france", ...flags },
];

/** A turn's blocks in the order Perplexity records them. An answer that searched nothing has only the first three. */
export const blocks = (answer: string, results: unknown[] = webResults): Record<string, unknown>[] => [
  { intended_usage: "plan", plan_block: { progress: "DONE", goals: [], final: true } },
  {
    intended_usage: "ask_text",
    markdown_block: { progress: "DONE", chunks: [answer], chunk_starting_offset: 0, answer },
  },
  { intended_usage: "pro_search_steps", plan_block: { progress: "DONE", goals: [], steps: [], final: true } },
  ...(results.length > 0
    ? [
        { intended_usage: "web_results", web_result_block: { progress: "DONE", web_results: results } },
        {
          intended_usage: "sources_answer_mode",
          sources_mode_block: {
            answer_mode_type: "SOURCES",
            progress: "DONE",
            web_results: results,
            result_count: results.length,
            rows: results.map((result) => ({ web_result: result })),
          },
        },
      ]
    : []),
];

export function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    backend_uuid: "turn-1",
    thread_title: "Capital of France",
    query_str: "What is the capital of France?",
    status: "COMPLETED",
    display_model: "turbo",
    mode: "COPILOT",
    search_mode: "SEARCH",
    search_focus: "internet",
    entry_created_datetime: "2026-12-26T01:02:03.456789",
    read_write_token: "write-token-not-to-be-shown",
    author_username: "account-name-not-to-be-shown",
    blocks: blocks("Paris [1][2]."),
    ...overrides,
  };
}

/** One page of a saved conversation, as Perplexity answers it. */
export const saved = (entries: unknown, next?: string): Record<string, unknown> => ({
  status: "success",
  entries,
  has_next_page: next !== undefined,
  next_cursor: next ?? null,
  thread_metadata: { author_username: "account-name-not-to-be-shown", mode: "COPILOT" },
  background_entries: [],
});

/** One page of the conversation list; its first item says whether another page follows. */
export const listed = (items: Record<string, unknown>[], more = false): unknown[] =>
  items.map((item, index) => (index === 0 ? { ...item, has_next_page: more } : item));

export const account = {
  user: { subscription_status: "active", subscription_tier: "pro", email: "account-name-not-to-be-shown" },
};

export const modelConfig = {
  models: {
    turbo: { label: "Turbo", mode: "search" },
    claude55sonnet: { label: "Claude Sonnet 5.5", mode: "search" },
    claude55sonnetthinking: { label: "Claude Sonnet 5.5 Thinking", mode: "search" },
    claude55opus: { label: "Claude Opus 5.5", mode: "search" },
    pplx_asi: { label: "Computer", mode: "asi" },
    browser_model: { label: "Browser", mode: "browser_agent" },
  },
  search_config: [
    {
      label: "Claude Sonnet 5.5",
      subscription_tier: "pro",
      non_reasoning_model: "claude55sonnet",
      reasoning_model: "claude55sonnetthinking",
    },
    { label: "Claude Opus 5.5", subscription_tier: "max", non_reasoning_model: "claude55opus", reasoning_model: null },
    { label: "Browser", subscription_tier: "pro", non_reasoning_model: "browser_model", reasoning_model: null },
  ],
  default_models: { search: "turbo", research: "pplx_alpha" },
};

export const rateLimit = {
  free_queries: { available: true, remaining_detail: { kind: "not_provided" } },
  modes: {
    pro_search: { available: true, remaining_detail: { kind: "exact", remaining: 42 } },
    research: { available: false, remaining_detail: { kind: "not_provided" } },
  },
};
