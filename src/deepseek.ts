import { resolveBoundProviderAuth } from "./auth.ts";
import { runIsolatedTask } from "./concurrent.ts";
import { CHECK_TIMEOUT_MS } from "./config.ts";
import { fetchSameOriginWithTimeout, cancelResponseBody, piUsageUserAgent, readResponseJson } from "./http.ts";
import { mergeRequestHeaders } from "./headers.ts";
import { errorText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import type { BoundProviderAuth, DeepSeekBalance, DeepSeekUsage, UsageContext } from "./types.ts";

export const DEEPSEEK_PROVIDER = "deepseek";
export const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";

export function getDeepSeekAuth(ctx: UsageContext): Promise<BoundProviderAuth | undefined> {
	return resolveBoundProviderAuth(ctx, DEEPSEEK_PROVIDER);
}

function currencyCode(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toUpperCase();
	return /^[A-Z]{3}$/.test(normalized) ? normalized : undefined;
}

/**
 * Parse DeepSeek's `GET /user/balance` payload.
 *
 * Entry order is unstable (CNY/USD can swap positions between calls), so pick
 * CNY first, then the largest valid balance. Amounts may be numeric strings.
 */
export function parseDeepSeekBalance(payload: unknown): DeepSeekBalance | undefined {
	const root = jsonObject(payload);
	if (!root) return undefined;
	const infos = (Array.isArray(root.balance_infos) ? root.balance_infos : [])
		.map((value) => jsonObject(value))
		.filter((info): info is Record<string, unknown> => info !== undefined)
		.map((info) => ({ info, amount: jsonNumber(info.total_balance) }))
		.filter((entry): entry is { info: Record<string, unknown>; amount: number } => entry.amount !== undefined);
	const chosen = infos.find(({ info }) => currencyCode(info.currency) === "CNY")
		?? infos.reduce<(typeof infos)[number] | undefined>(
			(best, entry) => (!best || entry.amount > best.amount ? entry : best),
			undefined,
		);
	if (!chosen) return undefined;
	const { info } = chosen;
	return {
		amount: chosen.amount,
		currency: currencyCode(info.currency) ?? "CNY",
		granted: jsonNumber(info.granted_balance),
		toppedUp: jsonNumber(info.topped_up_balance),
		available: root.is_available === true,
	};
}

/** Read DeepSeek account balance without making a paid model request. */
export async function checkDeepSeekUsage(auth: BoundProviderAuth, signal?: AbortSignal): Promise<DeepSeekUsage> {
	try {
		// Detach request/body cleanup even if a fetch implementation ignores its abort signal.
		const result = await runIsolatedTask(async (requestSignal) => {
			const response = await fetchSameOriginWithTimeout(DEEPSEEK_BALANCE_URL, auth.baseUrl, {
				headers: mergeRequestHeaders({
					...(auth.apiKey && { Authorization: `Bearer ${auth.apiKey}` }),
					"Accept": "application/json",
					"User-Agent": piUsageUserAgent(),
				}, auth.headers),
			}, requestSignal);
			if (!response.ok) {
				await cancelResponseBody(response);
				throw new Error(`HTTP ${response.status}`);
			}
			return readResponseJson(response, requestSignal);
		}, CHECK_TIMEOUT_MS, signal);
		if (result.status === "rejected") throw result.reason;
		if (result.status !== "fulfilled") {
			throw new Error(result.status === "timed_out" ? "Request timed out" : "Request aborted");
		}
		const balance = parseDeepSeekBalance(result.value);
		if (!balance) throw new Error("Invalid balance response");
		return balance;
	} catch (e: unknown) {
		return { error: `Balance unavailable: ${errorText(e)}` };
	}
}
