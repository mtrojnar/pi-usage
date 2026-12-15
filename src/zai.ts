import type { SubscriptionQuotaWindow, UsageApiWindows } from "./types.ts";
import { clampPercent, sanitizeDisplayText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";

export const ZAI_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
export const BIGMODEL_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";

export interface BigModelQuota {
	windows?: UsageApiWindows;
	tier?: string;
}

function bigModelWindow(entry: Record<string, unknown>): { usedPercent: number; resetAt?: number } | undefined {
	const percentage = jsonNumber(entry.percentage);
	if (percentage === undefined) return undefined;
	const resetMs = jsonNumber(entry.nextResetTime);
	return {
		usedPercent: clampPercent(percentage),
		resetAt: resetMs !== undefined && resetMs > 0 ? Math.round(resetMs / 1000) : undefined,
	};
}

/**
 * Parse Z.AI/BigModel's quota monitor payload.
 *
 * `data.level` is the plan tier. `data.limits[]` TOKENS_LIMIT entries carry a
 * percentage and optional nextResetTime (epoch ms). Live responses order those
 * entries arbitrarily, so sort by reset time: earlier is the 5-hour rolling
 * window, later is the weekly window.
 */
export function parseBigModelQuota(payload: unknown): BigModelQuota {
	const data = jsonObject(jsonObject(payload)?.data);
	if (!data) return {};
	const entries = (Array.isArray(data.limits) ? data.limits : [])
		.map((value) => jsonObject(value))
		.filter((entry): entry is Record<string, unknown> => entry?.type === "TOKENS_LIMIT")
		.map((entry) => bigModelWindow(entry))
		.filter((entry): entry is { usedPercent: number; resetAt?: number } => entry !== undefined)
		.sort((a, b) => (a.resetAt ?? 0) - (b.resetAt ?? 0));
	const tier = typeof data.level === "string" ? sanitizeDisplayText(data.level, 32) || undefined : undefined;
	if (entries.length === 0) return { tier };
	const windows: UsageApiWindows = { rolling: entries[0] };
	if (entries[1]) windows.weekly = entries[1];
	return { windows, tier };
}

/** Parser for the generic subscription usage endpoint. */
export function parseZaiUsagePayload(payload: unknown): UsageApiWindows | undefined {
	return parseBigModelQuota(payload).windows;
}

/** Extract the plan tier from a Z.AI/BigModel quota payload. */
export function parseZaiPlan(payload: unknown): string | undefined {
	return parseBigModelQuota(payload).tier;
}

/** Convert BigModel TOKENS_LIMIT windows into the common window type. */
export type ZaiQuotaWindow = SubscriptionQuotaWindow;
