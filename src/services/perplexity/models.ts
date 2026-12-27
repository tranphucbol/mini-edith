import { asRecord } from "@/services/assistant/frames.ts";
import { defaultModelName } from "./protocol.ts";
import { unreadable } from "./thread.ts";

/** Readers over Perplexity's model list, its remaining allowance, and the account's plan; as strict as `thread.ts`. */

export interface PerplexityModel {
  /** The name `--model` takes. */
  model: string;
  /** The model button's label, such as `Claude Sonnet 5.5`. */
  label: string;
  /** The lowest plan that may choose it: `free`, `pro`, or `max`. */
  plan: string;
  available: boolean;
}

/** What a turn's recorded model id stands for, choosable or not. */
export interface ModelIds {
  labels: ReadonlyMap<string, string>;
  /** `search`, or what else the model is for, such as `research` or `asi`. */
  modes: ReadonlyMap<string, string>;
}

export interface PerplexityUsage {
  kind: string;
  available: boolean;
  /** How many are left, or absent when Perplexity gives no number. */
  remaining?: number;
}

const planRank: Readonly<Record<string, number>> = { free: 0, pro: 1, max: 2 };
const paidStatuses = new Set(["active", "trialing", "white_glove_past_due"]);
const usageKinds = [
  ["pro_search", "pro search"],
  ["research", "deep research"],
] as const;

/** `Claude Sonnet 5.5` as `claude-sonnet-5.5`. */
export function modelNameFromLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}.-]/gu, "");
}

/**
 * The account's plan from Perplexity's session read, `enterprise_pro` counting as `pro`. The settings have a
 * field of the same name, which holds the billing period instead.
 */
export function readPlan(account: unknown): string {
  const user = asRecord(asRecord(account)?.user);
  const status = user?.subscription_status;
  if (typeof status !== "string") throw unreadable("the account's plan is missing");
  // As the web app counts it: any other status, such as a lapsed one, is the free plan.
  if (!paidStatuses.has(status)) return "free";
  const tier = user?.subscription_tier;
  if (typeof tier !== "string") throw unreadable("the account's plan is missing");
  const words = tier.toLowerCase().split(/[^a-z]+/);
  if (words.includes("max")) return "max";
  if (words.includes("pro")) return "pro";
  throw unreadable("the account's plan has an unknown name");
}

interface SearchModel {
  label: string;
  tier: string;
  ids: string[];
}

function readConfig(config: unknown): { known: Record<string, unknown>; best: string; search: SearchModel[] } {
  const record = asRecord(config);
  const known = asRecord(record?.models);
  const best = asRecord(record?.default_models)?.search;
  if (!known || typeof best !== "string" || !Array.isArray(record?.search_config)) {
    throw unreadable("the model list has another shape");
  }
  const search = (record.search_config as unknown[]).flatMap((item) => {
    const entry = asRecord(item);
    const ids = [entry?.non_reasoning_model, entry?.reasoning_model].filter((id) => typeof id === "string");
    if (typeof entry?.label !== "string" || typeof entry.subscription_tier !== "string" || ids.length === 0) {
      throw unreadable("the model list has an entry without a name, a plan, or an id");
    }
    // The list also names models of Perplexity's own browser, which a prompt cannot choose.
    if (ids.some((id) => asRecord(known[id])?.mode === "browser_agent")) return [];
    return [{ label: entry.label, tier: entry.subscription_tier.toLowerCase(), ids }];
  });
  return { known, best, search };
}

export function readModelIds(config: unknown): ModelIds {
  const { known, best, search } = readConfig(config);
  const labels = new Map<string, string>();
  const modes = new Map<string, string>();
  for (const [id, entry] of Object.entries(known)) {
    const { label, mode } = asRecord(entry) ?? {};
    if (typeof label === "string" && label !== "") labels.set(id, label);
    if (typeof mode === "string" && mode !== "") modes.set(id, mode.toLowerCase());
  }
  labels.set(best, "Best");
  for (const { label, ids } of search) for (const id of ids) labels.set(id, label);
  return { labels, modes };
}

export function readModels(config: unknown, plan: string): PerplexityModel[] {
  const choosable = readConfig(config).search.map(({ label, tier }) => {
    const needed = planRank[tier];
    if (needed === undefined) throw unreadable("the model list names an unknown plan");
    return { model: modelNameFromLabel(label), label, plan: tier, available: (planRank[plan] ?? 0) >= needed };
  });
  return [{ model: defaultModelName, label: "Best", plan: "free", available: true }, ...choosable];
}

export function readUsage(status: unknown): PerplexityUsage[] {
  const modes = asRecord(asRecord(status)?.modes);
  return usageKinds.map(([key, kind]) => {
    const mode = asRecord(modes?.[key]);
    const detail = asRecord(mode?.remaining_detail);
    if (typeof mode?.available !== "boolean" || typeof detail?.kind !== "string") {
      throw unreadable(`the ${kind} allowance is missing`);
    }
    if (detail.kind !== "exact") return { kind, available: mode.available };
    if (typeof detail.remaining !== "number") throw unreadable(`the ${kind} allowance is not a number`);
    return { kind, available: mode.available, remaining: detail.remaining };
  });
}
