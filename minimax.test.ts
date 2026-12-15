import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CHECK_TIMEOUT_MS } from "./src/config.ts";
import {
	checkMinimaxUsage,
	getMinimaxAuth,
	getMinimaxProviderConfig,
	MINIMAX_ACCOUNT_BALANCE_PATH,
	MINIMAX_PROVIDERS,
	MINIMAX_TOKEN_PLAN_PATH,
	minimaxKeyKind,
	parseMinimaxBalance,
	parseMinimaxTokenPlan,
	parseMinimaxTokenPlanWindows,
} from "./src/minimax.ts";
import {
	buildStartupUsageMessage,
	minimaxFooter,
	renderMinimax,
	updateFooterStatus,
} from "./src/render.ts";
import type { MinimaxAccountUsage, MinimaxTokenPlanUsage, UsageContext } from "./src/types.ts";

const plain = (_color: string, text: string): string => text;
const globalConfig = MINIMAX_PROVIDERS.find((config) => config.provider === "minimax")!;
const cnConfig = MINIMAX_PROVIDERS.find((config) => config.provider === "minimax-cn")!;

const quotaFixture = {
	base_resp: { status_code: 0, status_msg: "success" },
	model_remains: [
		{
			model_name: "video",
			current_interval_total_count: 5,
			current_interval_usage_count: 5,
			current_weekly_total_count: 35,
			current_weekly_usage_count: 35,
		},
		{
			model_name: "general",
			start_time: 1_800_000_000_000,
			end_time: 1_800_018_000_000,
			remains_time: 7_151_954,
			current_interval_total_count: 1_500,
			current_interval_usage_count: 228,
			current_interval_remaining_percent: 15,
			current_interval_status: 1,
			current_weekly_total_count: 1_000,
			current_weekly_usage_count: 200,
			current_weekly_remaining_percent: 80,
			current_weekly_status: 1,
			weekly_start_time: 1_799_712_000_000,
			weekly_end_time: 1_800_576_000_000,
			weekly_remains_time: 248_351_954,
		},
	],
};

const percentFixture = {
	base_resp: { status_code: 0, status_msg: "success" },
	model_remains: [{
		model_name: "general",
		current_interval_used_percent: "8%",
		current_interval_total_percent: "100%",
		current_interval_status: 1,
		end_time: 1_796_731_215_319,
		remains_time: 1_553_506,
		current_weekly_used_percent: "19%",
		current_weekly_total_percent: "100%",
		current_weekly_status: 1,
		weekly_end_time: 1_797_274_352_477,
		weekly_remains_time: 544_690_664,
	}],
};

const balanceFixture = {
	available_amount: "98.00001",
	cash_balance: "-2.50",
	voucher_balance: "100.50001",
	credit_balance: "0",
	owed_amount: "2.50",
	balance_alert_switch: true,
	balance_alert_threshold: "10",
	base_resp: { status_code: 0, status_msg: "success" },
};

test("MiniMax API key prefix deterministically selects token plan or account balance", () => {
	assert.equal(minimaxKeyKind("sk-api-secret"), "account-balance");
	assert.equal(minimaxKeyKind("sk-token-plan"), "token-plan");
	assert.equal(minimaxKeyKind("regular-api-key"), "token-plan");
	assert.equal(minimaxKeyKind(undefined), "token-plan");
});

test("MiniMax token plan parser maps general 5-hour and weekly windows", () => {
	const parsed = parseMinimaxTokenPlan(quotaFixture);
	assert.equal(parsed.error, undefined);
	assert.equal(parsed.windows?.rolling?.usedPercent, 85);
	assert.equal(parsed.windows?.rolling?.remainingPercent, 15);
	assert.equal(parsed.windows?.rolling?.resetAt, 1_800_018_000);
	assert.equal(parsed.windows?.weekly?.usedPercent, 20);
	assert.equal(parsed.windows?.weekly?.remainingPercent, 80);
	assert.equal(parsed.windows?.weekly?.resetAt, 1_800_576_000);
	assert.deepEqual(parseMinimaxTokenPlanWindows(quotaFixture), parsed.windows);
});

test("MiniMax token plan parser supports percentage strings and legacy counts", () => {
	const percent = parseMinimaxTokenPlan(percentFixture);
	assert.equal(percent.windows?.rolling?.usedPercent, 8);
	assert.equal(percent.windows?.rolling?.remainingPercent, 92);
	assert.equal(percent.windows?.rolling?.resetAt, 1_796_731_215);
	assert.equal(percent.windows?.weekly?.usedPercent, 19);
	assert.equal(percent.windows?.weekly?.remainingPercent, 81);
	assert.equal(percent.windows?.weekly?.resetAt, 1_797_274_352);

	const legacy = parseMinimaxTokenPlan({
		base_resp: { status_code: 0 },
		model_remains: [{
			model_name: "MiniMax-M*",
			start_time: 1_800_000_000_000,
			end_time: 1_800_018_000_000,
			current_interval_total_count: 1_500,
			current_interval_usage_count: 228,
			current_weekly_total_count: 1_000,
			current_weekly_usage_count: 200,
			weekly_end_time: 1_800_576_000_000,
		}],
	});
	assert.equal(Math.round(legacy.windows?.rolling?.usedPercent ?? 0), 85);
	assert.equal(Math.round(legacy.windows?.weekly?.usedPercent ?? 0), 80);
});

test("MiniMax token plan handles status, unlimited windows, model selection, and malformed payloads", () => {
	const exhausted = parseMinimaxTokenPlan({
		base_resp: { status_code: 0 },
		model_remains: [{
			model_name: "general",
			current_interval_total_count: 0,
			current_interval_usage_count: 0,
			current_interval_status: 2,
			end_time: 1_800_018_000_000,
			current_weekly_status: 3,
		}],
	});
	assert.equal(exhausted.windows?.rolling?.usedPercent, 100);
	assert.equal(exhausted.windows?.rolling?.remainingPercent, 0);
	assert.equal(exhausted.windows?.weekly, undefined);

	const unlimited = parseMinimaxTokenPlan({
		base_resp: { status_code: 0 },
		model_remains: [{ model_name: "general", current_interval_status: 3, current_weekly_status: 3 }],
	});
	assert.equal(unlimited.error, undefined);
	assert.equal(unlimited.unlimited, true);
	assert.deepEqual(unlimited.windows, {});

	const selected = parseMinimaxTokenPlan({
		base_resp: { status_code: 0 },
		model_remains: [
			{ model_name: "general", current_interval_remaining_percent: 90 },
			{ model_name: "MiniMax-M3", current_interval_remaining_percent: 40 },
		],
	}, "MiniMax-M3");
	assert.equal(selected.windows?.rolling?.usedPercent, 60);

	for (const bad of [undefined, null, [], {}, { base_resp: { status_code: 1004, status_msg: "login fail" } }, { base_resp: { status_code: 0 }, model_remains: [] }]) {
		assert.ok(parseMinimaxTokenPlan(bad).error, `expected error for ${JSON.stringify(bad)}`);
		assert.equal(parseMinimaxTokenPlanWindows(bad), undefined);
	}
});

test("MiniMax pay-as-you-go balance parses string amounts and rejects malformed payloads", () => {
	const balance = parseMinimaxBalance(balanceFixture);
	assert.deepEqual(balance, {
		availableBalance: 98.00001,
		cashBalance: -2.5,
		voucherBalance: 100.50001,
		creditBalance: 0,
		owedAmount: 2.5,
		available: true,
	});
	assert.equal(parseMinimaxBalance({ ...balanceFixture, available_amount: "0" })?.available, false);
	assert.equal(parseMinimaxBalance({ ...balanceFixture, available_amount: "-7.30" })?.available, false);
	for (const bad of [
		undefined, null, [], {},
		{ base_resp: { status_code: 1004, status_msg: "cookie is missing" }, available_amount: "1.00" },
		{ base_resp: { status_code: 0 }, available_amount: "1e3" },
		{ base_resp: { status_code: 0 }, available_amount: "bad" },
		{ base_resp: { status_code: 0 }, available_amount: true },
	]) {
		assert.equal(parseMinimaxBalance(bad), undefined);
	}
});

test("MiniMax regional providers register roots, env keys, and currencies", () => {
	assert.equal(getMinimaxProviderConfig("minimax")?.currency, "USD");
	assert.equal(getMinimaxProviderConfig("minimax")?.usageRoots[0], "https://api.minimax.io");
	assert.equal(getMinimaxProviderConfig("minimax-cn")?.currency, "CNY");
	assert.deepEqual(getMinimaxProviderConfig("minimax-cn")?.usageRoots, ["https://api.minimaxi.com", "https://api.minimax.cn"]);
	assert.equal(getMinimaxProviderConfig("minimax")?.envKeys[0], "MINIMAX_API_KEY");
	assert.equal(getMinimaxProviderConfig("minimax-cn")?.envKeys[0], "MINIMAX_CN_API_KEY");
	assert.equal(getMinimaxProviderConfig(undefined), undefined);
});

test("MiniMax token plan uses the read-only quota endpoint before any probe", async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push(url);
		assert.equal(init.method, undefined);
		assert.equal(init.body, undefined);
		assert.equal(init.redirect, "error");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer regular-api-key");
		assert.equal(headers.get("accept"), "application/json");
		return Response.json(quotaFixture);
	});
	const usage = await checkMinimaxUsage(globalConfig, {
		apiKey: "regular-api-key",
		baseUrl: "https://api.minimax.io/anthropic",
	});
	assert.equal(usage.kind, "token-plan");
	if (usage.kind !== "token-plan") return;
	assert.equal(usage.status, "available");
	assert.equal(usage.source, "usage_api");
	assert.equal(usage.rolling?.usedPercent, 85);
	assert.equal(usage.weekly?.usedPercent, 20);
	assert.deepEqual(calls, [`https://api.minimax.io${MINIMAX_TOKEN_PLAN_PATH}`]);

	calls.length = 0;
	const cnUsage = await checkMinimaxUsage(cnConfig, {
		apiKey: "cn-key",
		baseUrl: "https://api.minimaxi.com/anthropic",
	});
	assert.equal(cnUsage.kind, "token-plan");
	assert.deepEqual(calls, [`https://api.minimaxi.com${MINIMAX_TOKEN_PLAN_PATH}`]);

	calls.length = 0;
	const cnAlias = await checkMinimaxUsage(cnConfig, {
		apiKey: "cn-key",
		baseUrl: "https://api.minimax.cn/anthropic",
	});
	assert.equal(cnAlias.kind, "token-plan");
	assert.deepEqual(calls, [`https://api.minimax.cn${MINIMAX_TOKEN_PLAN_PATH}`]);
});

test("MiniMax pay-as-you-go sk-api keys use account balance without a model probe", async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push(url);
		assert.equal(init.method, undefined);
		assert.equal(init.body, undefined);
		assert.equal(init.redirect, "error");
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer sk-api-secret");
		return Response.json(balanceFixture);
	});
	const usage = await checkMinimaxUsage(globalConfig, {
		apiKey: "sk-api-secret",
		baseUrl: "https://api.minimax.io/anthropic",
	});
	assert.equal(usage.kind, "account-balance");
	if (usage.kind !== "account-balance") return;
	assert.equal(usage.availableBalance, 98.00001);
	assert.equal(usage.cashBalance, -2.5);
	assert.equal(usage.voucherBalance, 100.50001);
	assert.equal(usage.owedAmount, 2.5);
	assert.equal(usage.currency, "USD");
	assert.equal(usage.available, true);
	assert.deepEqual(calls, [`https://api.minimax.io${MINIMAX_ACCOUNT_BALANCE_PATH}`]);
});

test("MiniMax pay-as-you-go surfaces business, origin, abort, and timeout failures", async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string) => {
		calls.push(url);
		return Response.json({ base_resp: { status_code: 1004, status_msg: "cookie is missing, log in again" } });
	});
	const auth = { apiKey: "sk-api-secret", baseUrl: "https://api.minimax.io/anthropic" };
	const business = await checkMinimaxUsage(globalConfig, auth);
	assert.match(business.kind === "account-balance" ? business.error ?? "" : "", /cookie is missing/);
	assert.equal(calls.length, 1);

	const foreign = await checkMinimaxUsage(globalConfig, { ...auth, baseUrl: "https://custom.example/v1" });
	assert.match(foreign.kind === "account-balance" ? foreign.error ?? "" : "", /Refusing credentialed request/);
	assert.equal(calls.length, 1, "foreign request must not fetch");

	const controller = new AbortController();
	controller.abort();
	const aborted = await checkMinimaxUsage(globalConfig, auth, controller.signal);
	assert.match(aborted.kind === "account-balance" ? aborted.error ?? "" : "", /abort/i);
	assert.equal(calls.length, 1);

	t.mock.timers.enable({ apis: ["setTimeout"] });
	let requestSignal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		requestSignal = init.signal ?? undefined;
		return new Promise<Response>(() => {});
	});
	const pending = checkMinimaxUsage(globalConfig, auth);
	await setImmediate();
	t.mock.timers.tick(CHECK_TIMEOUT_MS);
	const timedOut = await pending;
	assert.equal(requestSignal?.aborted, true);
	assert.match(timedOut.kind === "account-balance" ? timedOut.error ?? "" : "", /timed out/);
});

test("MiniMax token plan falls back to a bounded probe when quota endpoint fails", async (t) => {
	const requests: Array<{ url: string; body?: string }> = [];
	const ctx = {
		modelRegistry: {
			find: () => undefined,
			getProvider: (provider: string) => provider === "minimax"
				? {
					baseUrl: "https://api.minimax.io/anthropic",
					getModels: () => [{
						id: "MiniMax-M3",
						api: "anthropic-messages",
						baseUrl: "https://api.minimax.io/anthropic",
						cost: { input: 1, output: 1 },
					}],
				}
				: undefined,
		},
	} as unknown as Pick<UsageContext, "modelRegistry">;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		requests.push({ url, body: typeof init.body === "string" ? init.body : undefined });
		if (url.endsWith("/v1/token_plan/remains")) {
			return Response.json({ base_resp: { status_code: 999, status_msg: "temporary failure" } });
		}
		assert.equal(url, "https://api.minimax.io/anthropic/v1/messages");
		assert.equal(init.method, "POST");
		assert.equal(init.redirect, "error");
		assert.equal(new Headers(init.headers).get("x-api-key"), "regular-api-key");
		assert.equal(JSON.parse(String(init.body)).model, "MiniMax-M3");
		return new Response(null, { status: 200 });
	});
	const usage = await checkMinimaxUsage(globalConfig, {
		apiKey: "regular-api-key",
		baseUrl: "https://api.minimax.io/anthropic",
	}, undefined, { ctx });
	assert.equal(usage.kind, "token-plan");
	if (usage.kind !== "token-plan") return;
	assert.equal(usage.status, "available");
	assert.equal(usage.source, "probe");
	assert.equal(usage.workingModel, "MiniMax-M3");
	assert.equal(requests.length, 2);
});

test("MiniMax token plan reports merged quota and probe errors", async (t) => {
	t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/v1/token_plan/remains")
		? Response.json({ base_resp: { status_code: 999, status_msg: "temporary failure" } })
		: new Response("probe failed", { status: 500 }));
	const usage = await checkMinimaxUsage(globalConfig, {
		apiKey: "regular-api-key",
		baseUrl: "https://api.minimax.io/anthropic",
	}, undefined, {
		ctx: {
			modelRegistry: {
				find: () => undefined,
				getProvider: () => ({
					baseUrl: "https://api.minimax.io/anthropic",
					getModels: () => [{
						id: "MiniMax-M3",
						api: "anthropic-messages",
						baseUrl: "https://api.minimax.io/anthropic",
					}],
				}),
			},
		} as unknown as Pick<UsageContext, "modelRegistry">,
	});
	assert.equal(usage.kind, "token-plan");
	if (usage.kind !== "token-plan") return;
	assert.equal(usage.status, "error");
	assert.match(usage.error ?? "", /temporary failure/);
	assert.match(usage.error ?? "", /fallback probe/);
});

test("MiniMax token plan auth failures skip the paid probe fallback", async (t) => {
	const urls: string[] = [];
	const ctx = {
		modelRegistry: {
			find: () => undefined,
			getProvider: () => ({
				baseUrl: "https://api.minimax.io/anthropic",
				getModels: () => [{
					id: "MiniMax-M3",
					api: "anthropic-messages",
					baseUrl: "https://api.minimax.io/anthropic",
				}],
			}),
		},
	} as unknown as Pick<UsageContext, "modelRegistry">;
	t.mock.method(globalThis, "fetch", async (url: string) => {
		urls.push(url);
		return Response.json({ base_resp: { status_code: 1003, status_msg: "key not allowed" } });
	});
	const usage = await checkMinimaxUsage(globalConfig, {
		apiKey: "regular-api-key",
		baseUrl: "https://api.minimax.io/anthropic",
	}, undefined, { ctx });
	assert.equal(usage.kind, "token-plan");
	if (usage.kind !== "token-plan") return;
	assert.equal(usage.status, "error");
	assert.match(usage.error ?? "", /key not allowed/);
	assert.doesNotMatch(usage.error ?? "", /fallback probe/);
	assert.deepEqual(urls, [`https://api.minimax.io${MINIMAX_TOKEN_PLAN_PATH}`]);
});

test("MiniMax header-only credentials do not trigger a paid fallback probe", async (t) => {
	const urls: string[] = [];
	const ctx = {
		modelRegistry: {
			find: () => undefined,
			getProvider: () => ({
				baseUrl: "https://api.minimax.io/anthropic",
				getModels: () => [{
					id: "MiniMax-M3",
					api: "anthropic-messages",
					baseUrl: "https://api.minimax.io/anthropic",
				}],
			}),
		},
	} as unknown as Pick<UsageContext, "modelRegistry">;
	t.mock.method(globalThis, "fetch", async (url: string) => {
		urls.push(url);
		return Response.json({ base_resp: { status_code: 999, status_msg: "temporary failure" } });
	});
	const usage = await checkMinimaxUsage(globalConfig, {
		headers: { Authorization: "Bearer header-key" },
		baseUrl: "https://api.minimax.io/anthropic",
	}, undefined, { ctx });
	assert.equal(usage.kind, "token-plan");
	if (usage.kind !== "token-plan") return;
	assert.equal(usage.status, "error");
	assert.match(usage.error ?? "", /temporary failure/);
	assert.deepEqual(urls, [`https://api.minimax.io${MINIMAX_TOKEN_PLAN_PATH}`]);
});

test("MiniMax report and footer render token plan windows and useful balance detail", () => {
	const now = Math.floor(Date.now() / 1000);
	const tokenPlan: MinimaxTokenPlanUsage = {
		kind: "token-plan",
		provider: "minimax",
		label: "MiniMax",
		shortLabel: "MiniMax",
		available: true,
		status: "available",
		source: "usage_api",
		quotaSource: "usage api",
		rolling: { usedPercent: 43, remainingPercent: 57, resetAt: now + 3600 },
		weekly: { usedPercent: 12, remainingPercent: 88, resetAt: now + 86400 },
	};
	const tokenReport = renderMinimax(tokenPlan, plain, false).join("\n");
	assert.match(tokenReport, /MiniMax/);
	assert.match(tokenReport, /rolling/);
	assert.match(tokenReport, /43%/);
	assert.match(tokenReport, /week/);
	assert.match(tokenReport, /12%/);

	const account: MinimaxAccountUsage = {
		kind: "account-balance",
		provider: "minimax-cn",
		label: "MiniMax CN",
		shortLabel: "MiniMax CN",
		currency: "CNY",
		availableBalance: 49.59,
		cashBalance: 3,
		voucherBalance: 46.59,
		creditBalance: 0,
		owedAmount: 0,
		available: true,
	};
	const accountReport = renderMinimax(account, plain, false).join("\n");
	assert.match(accountReport, /MiniMax CN/);
	assert.match(accountReport, /balance: ¥49\.59/);
	assert.match(accountReport, /voucher ¥46\.59/);
	assert.match(accountReport, /cash ¥3\.00/);
	assert.doesNotMatch(accountReport, /credit|owed/);
	assert.equal(minimaxFooter(account, plain), "¥49.59");

	const simple = renderMinimax({ ...account, availableBalance: 9.53, cashBalance: 9.53, voucherBalance: 0 }, plain, false).join("\n");
	assert.match(simple, /balance: ¥9\.53/);
	assert.doesNotMatch(simple, /cash|voucher/);

	const low = renderMinimax({ ...account, availableBalance: 0, cashBalance: 0, voucherBalance: 0, available: false }, plain, false).join("\n");
	assert.match(low, /balance too low/);
	assert.equal(minimaxFooter({
		kind: "account-balance",
		provider: "minimax-cn",
		label: "MiniMax CN",
		shortLabel: "MiniMax CN",
		currency: "CNY",
		error: "HTTP 500",
	}, plain), "error");
	assert.match(buildStartupUsageMessage({ minimax: [tokenPlan, account], subscriptions: [] }, false), /MiniMax CN/);

	let status: string | undefined;
	updateFooterStatus({
		hasUI: true,
		ui: {
			theme: { fg: plain } as never,
			setStatus: (_id: string, value?: string) => { status = value; },
		},
	} as unknown as UsageContext, { minimax: [tokenPlan, account], subscriptions: [] });
	assert.match(status ?? "", /MiniMax:43%r\/\d+[hm],12%w\/\d+[hd]/);
	assert.match(status ?? "", /MiniMax CN:¥49\.59/);
});

test("MiniMax reuses resolved auth for each regional provider", async () => {
	const seen: string[] = [];
	const ctx = { modelRegistry: {
		find: () => undefined,
		getProviderAuth: async (provider: string) => {
			seen.push(provider);
			return {
				auth: {
					apiKey: ` ${provider}-key `,
					baseUrl: `https://api.${provider === "minimax" ? "minimax.io" : "minimaxi.com"}/anthropic`,
				},
				source: "test",
			};
		},
	} } as unknown as UsageContext;
	const globalAuth = await getMinimaxAuth(ctx, globalConfig);
	const cnAuth = await getMinimaxAuth(ctx, "minimax-cn");
	assert.equal(globalAuth?.apiKey, "minimax-key");
	assert.equal(cnAuth?.apiKey, "minimax-cn-key");
	assert.deepEqual(seen, ["minimax", "minimax-cn"]);
});
