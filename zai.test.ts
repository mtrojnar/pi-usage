import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSubscriptionProviderUsage } from "./src/subscription-probe.ts";
import { getSubscriptionProviderConfig, SUBSCRIPTION_PROVIDERS } from "./src/subscriptions.ts";
import { BIGMODEL_QUOTA_URL, parseBigModelQuota, parseZaiPlan, parseZaiUsagePayload, ZAI_QUOTA_URL } from "./src/zai.ts";
import { renderSubscriptionWindows } from "./src/render.ts";
import type { UsageContext } from "./src/types.ts";

const fixture = {
	code: 200,
	success: true,
	data: {
		level: "max",
		limits: [
			{ type: "TIME_LIMIT", unit: 5, number: 1, usage: 4000, currentValue: 708, remaining: 3292, percentage: 17, nextResetTime: 1793091950998 },
			{ type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 1, nextResetTime: 1793437550983 },
			{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 9, nextResetTime: 1792853812849 },
		],
	},
};

const ctx = {
	modelRegistry: {
		find: () => undefined,
		getProvider: () => undefined,
	},
} as unknown as Pick<UsageContext, "modelRegistry">;

test("Z.AI/BigModel parser maps TOKENS_LIMIT entries to rolling then weekly windows", () => {
	const parsed = parseBigModelQuota(fixture);
	assert.equal(parsed.tier, "max");
	assert.equal(parsed.windows?.rolling?.usedPercent, 9);
	assert.equal(parsed.windows?.rolling?.resetAt, 1792853813);
	assert.equal(parsed.windows?.weekly?.usedPercent, 1);
	assert.equal(parsed.windows?.weekly?.resetAt, 1793437551);
	assert.equal(parseZaiPlan(fixture), "max");
	assert.deepEqual(parseZaiUsagePayload(fixture), parsed.windows);
});

test("Z.AI/BigModel parser degrades gracefully for partial and malformed payloads", () => {
	const single = parseBigModelQuota({ data: { level: "Lite", limits: [{ type: "TOKENS_LIMIT", percentage: 5 }] } });
	assert.equal(single.tier, "Lite");
	assert.equal(single.windows?.rolling?.usedPercent, 5);
	assert.equal(single.windows?.weekly, undefined);
	assert.equal(parseBigModelQuota({ data: { limits: [{ type: "OTHER" }] } }).windows, undefined);
	assert.deepEqual(parseBigModelQuota({}), {});
	for (const bad of [undefined, null, [], { data: { limits: [{ type: "TOKENS_LIMIT", percentage: "bad" }] } }]) {
		assert.equal(parseZaiUsagePayload(bad), undefined);
	}
});

test("Z.AI/BigModel sanitizes plan text and rejects non-decimal numeric strings", () => {
	const hostile = parseBigModelQuota({ data: {
		level: "max\u001b[31m\nFAKE",
		limits: [{ type: "TOKENS_LIMIT", percentage: "0x10", nextResetTime: "1e3" }],
	} });
	assert.equal(hostile.windows, undefined);
	assert.ok(hostile.tier?.startsWith("max"));
	assert.doesNotMatch(hostile.tier ?? "", /[\u0000-\u001f\u007f-\u009f]/);
	assert.equal(parseZaiPlan({ data: { level: "x".repeat(100) } })?.length, 33);

	const rendered = renderSubscriptionWindows({
		provider: "zai",
		label: "Z.AI",
		shortLabel: "Z.AI",
		available: true,
		status: "available",
		plan: "max\u001b[31m\nFAKE",
	}, (_color, text) => text, false);
	const header = rendered.find((line) => line.includes("Z.AI —")) ?? "";
	assert.match(header, /max/);
	assert.doesNotMatch(header, /[\u0000-\u001f\u007f-\u009f\u001b]/);
});

test("Z.AI and Z.AI Coding CN call their dedicated quota endpoints with raw authorization", async (t) => {
	const cases = [
		{ provider: "zai", url: ZAI_QUOTA_URL, baseUrl: "https://api.z.ai/api/coding/paas/v4" },
		{ provider: "zai-coding-cn", url: BIGMODEL_QUOTA_URL, baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
	];
	for (const { provider, url, baseUrl } of cases) {
		const config = getSubscriptionProviderConfig(provider);
		assert.ok(config?.usageApi);
		assert.equal(config.usageApi.url, url);
		assert.equal(config.usageApi.authHeader, "raw");
		const calls: string[] = [];
		t.mock.method(globalThis, "fetch", async (requestUrl: string, init: RequestInit) => {
			calls.push(requestUrl);
			assert.equal(requestUrl, url);
			assert.equal(init.method, undefined);
			assert.equal(init.body, undefined);
			assert.equal(init.redirect, "error");
			const headers = new Headers(init.headers);
			assert.equal(headers.get("authorization"), "test-key");
			assert.equal(headers.get("accept"), "application/json");
			return Response.json(fixture);
		});
		const usage = await checkSubscriptionProviderUsage(ctx, config, { apiKey: "test-key", baseUrl });
		assert.equal(usage.source, "usage_api");
		assert.equal(usage.status, "available");
		assert.equal(usage.plan, "max");
		assert.equal(usage.rolling?.usedPercent, 9);
		assert.equal(usage.weekly?.usedPercent, 1);
		assert.deepEqual(calls, [url]);
	}
});

test("Z.AI quota endpoint misses its origin binding and falls back to a bounded probe", async (t) => {
	const config = getSubscriptionProviderConfig("zai")!;
	const requests: string[] = [];
	t.mock.method(globalThis, "fetch", async (requestUrl: string, init: RequestInit) => {
		requests.push(requestUrl);
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer proxy-key");
		return new Response(null, { status: 200 });
	});
	const proxy = {
		modelRegistry: {
			find: () => undefined,
			getProvider: (provider: string) => provider === "zai"
				? {
					baseUrl: "https://proxy.example/v1",
					getModels: () => [{
						id: "glm-test",
						api: "openai-completions",
						baseUrl: "https://proxy.example/v1",
						cost: { input: 1, output: 1 },
					}],
				}
				: undefined,
		},
	} as unknown as Pick<UsageContext, "modelRegistry">;
	const usage = await checkSubscriptionProviderUsage(proxy, config, { apiKey: "proxy-key", baseUrl: "https://proxy.example/v1" });
	assert.equal(usage.status, "available");
	assert.equal(usage.source, "probe");
	assert.deepEqual(requests, ["https://proxy.example/v1/chat/completions"]);
});

test("Qwen Token Plan regional and individual providers are registered for probing", () => {
	for (const provider of ["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual"]) {
		const config = SUBSCRIPTION_PROVIDERS.find((entry) => entry.provider === provider);
		assert.ok(config, `${provider} should be registered`);
		assert.deepEqual(config.supportedApis, ["openai-completions"]);
		assert.ok(config.preferredModelIds?.includes("qwen3.6-flash"));
	}
	assert.equal(getSubscriptionProviderConfig("qwen-token-plan-cn")?.envKeys?.[0], "QWEN_TOKEN_PLAN_CN_API_KEY");
});

test("Qwen Token Plan probes the configured openai-completions endpoint", async (t) => {
	const config = getSubscriptionProviderConfig("qwen-token-plan")!;
	const baseUrl = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
	const ctx = {
		modelRegistry: {
			find: () => undefined,
			getProvider: (provider: string) => provider === config.provider
				? {
					baseUrl,
					getModels: () => [{
						id: "qwen3.6-flash",
						api: "openai-completions",
						baseUrl,
						cost: { input: 1, output: 1 },
					}],
				}
				: undefined,
		},
	} as unknown as Pick<UsageContext, "modelRegistry">;
	let calls = 0;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls++;
		assert.equal(url, `${baseUrl}/chat/completions`);
		assert.equal(init.method, "POST");
		assert.equal(init.redirect, "error");
		assert.equal(new Headers(init.headers).get("authorization"), "Bearer qwen-key");
		assert.equal(JSON.parse(String(init.body)).model, "qwen3.6-flash");
		return new Response(null, {
			status: 200,
			headers: {
				"x-qwen-token-plan-rolling-used-percent": "25",
				"x-qwen-token-plan-weekly-used-percent": "50",
			},
		});
	});
	const usage = await checkSubscriptionProviderUsage(ctx, config, { apiKey: "qwen-key", baseUrl });
	assert.equal(calls, 1);
	assert.equal(usage.status, "available");
	assert.equal(usage.workingModel, "qwen3.6-flash");
	assert.equal(usage.rolling?.usedPercent, 25);
	assert.equal(usage.weekly?.usedPercent, 50);
});
