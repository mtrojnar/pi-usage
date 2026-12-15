import { resolveBoundProviderAuth } from "./auth.ts";
import { runIsolatedTask } from "./concurrent.ts";
import { CHECK_TIMEOUT_MS } from "./config.ts";
import { fetchSameOriginWithTimeout, cancelResponseBody, piUsageUserAgent, readResponseJson } from "./http.ts";
import { mergeRequestHeaders } from "./headers.ts";
import { errorText } from "./format.ts";
import { jsonNumber, jsonObject } from "./json.ts";
import type { BoundProviderAuth, MoonshotBalance, MoonshotUsage, UsageContext } from "./types.ts";

export interface MoonshotProviderConfig {
	provider: string;
	label: string;
	shortLabel: string;
	balanceUrl: string;
	currency: string;
}

export const MOONSHOT_PROVIDERS: MoonshotProviderConfig[] = [
	{
		provider: "moonshotai",
		label: "Moonshot AI",
		shortLabel: "Moonshot",
		balanceUrl: "https://api.moonshot.ai/v1/users/me/balance",
		currency: "USD",
	},
	{
		provider: "moonshotai-cn",
		label: "Moonshot AI CN",
		shortLabel: "Moonshot CN",
		balanceUrl: "https://api.moonshot.cn/v1/users/me/balance",
		currency: "CNY",
	},
];

const MOONSHOT_PROVIDER_MAP = new Map(MOONSHOT_PROVIDERS.map((config) => [config.provider, config]));

export function getMoonshotProviderConfig(provider: string | undefined): MoonshotProviderConfig | undefined {
	return provider ? MOONSHOT_PROVIDER_MAP.get(provider) : undefined;
}

export function getMoonshotAuth(
	ctx: UsageContext,
	providerOrConfig: string | MoonshotProviderConfig = "moonshotai",
): Promise<BoundProviderAuth | undefined> {
	const provider = typeof providerOrConfig === "string" ? providerOrConfig : providerOrConfig.provider;
	return resolveBoundProviderAuth(ctx, provider);
}

/**
 * Parse Moonshot/Kimi Open Platform `GET /v1/users/me/balance`.
 * Amounts are decimal numbers in the platform's currency (USD intl, CNY CN).
 * Available balance <= 0 means inference API calls will be rejected.
 */
export function parseMoonshotBalance(payload: unknown): MoonshotBalance | undefined {
	const root = jsonObject(payload);
	if (!root || root.status === false) return undefined;
	const code = jsonNumber(root.code);
	if (code !== undefined && code !== 0) return undefined;
	const data = jsonObject(root.data);
	if (!data) return undefined;
	const availableBalance = jsonNumber(data.available_balance);
	if (availableBalance === undefined) return undefined;
	return {
		availableBalance,
		voucherBalance: jsonNumber(data.voucher_balance),
		cashBalance: jsonNumber(data.cash_balance),
		available: availableBalance > 0,
	};
}

/** Read a Moonshot account balance without making a paid model request. */
export async function checkMoonshotUsage(
	config: MoonshotProviderConfig,
	auth: BoundProviderAuth,
	signal?: AbortSignal,
): Promise<MoonshotUsage> {
	const identity = {
		provider: config.provider,
		label: config.label,
		shortLabel: config.shortLabel,
		currency: config.currency,
	};
	try {
		const result = await runIsolatedTask(async (requestSignal) => {
			const response = await fetchSameOriginWithTimeout(config.balanceUrl, auth.baseUrl, {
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
		const balance = parseMoonshotBalance(result.value);
		if (!balance) throw new Error("Invalid balance response");
		return { ...identity, ...balance };
	} catch (e: unknown) {
		return { ...identity, error: `Balance unavailable: ${errorText(e)}` };
	}
}
