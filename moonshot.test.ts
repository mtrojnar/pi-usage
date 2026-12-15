import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_TIMEOUT_MS } from "./src/config.ts";
import {
	checkMoonshotUsage,
	getMoonshotAuth,
	getMoonshotProviderConfig,
	MOONSHOT_PROVIDERS,
	parseMoonshotBalance,
} from "./src/moonshot.ts";
import {
	buildStartupUsageMessage,
	moonshotFooter,
	renderMoonshot,
	updateFooterStatus,
} from "./src/render.ts";
import type { UsageContext } from "./src/types.ts";

const plain = (_color: string, text: string): string => text;
const intl = MOONSHOT_PROVIDERS.find((config) => config.provider === "moonshotai")!;
const cn = MOONSHOT_PROVIDERS.find((config) => config.provider === "moonshotai-cn")!;

test("Moonshot balance parses available, voucher, and cash fields", () => {
	const balance = parseMoonshotBalance({
		code: 0,
		status: true,
		data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 },
	});
	assert.deepEqual(balance, {
		availableBalance: 49.58894,
		voucherBalance: 46.58893,
		cashBalance: 3.00001,
		available: true,
	});
	assert.equal(parseMoonshotBalance({ code: 0, status: true, data: { available_balance: 0 } })?.available, false);
	assert.equal(parseMoonshotBalance({ code: 0, status: true, data: { available_balance: -1 } })?.available, false);
	for (const bad of [
		undefined, null, [], {},
		{ code: 1, status: true, data: { available_balance: 1 } },
		{ code: 0, status: false, data: { available_balance: 1 } },
		{ code: 0, status: true, data: { available_balance: "bad" } },
		{ code: 0, status: true, data: { available_balance: "0x10" } },
		{ code: 0, status: true, data: { available_balance: "1e3" } },
	]) {
		assert.equal(parseMoonshotBalance(bad), undefined);
	}
});

test("Moonshot regional providers use the matching endpoint and currency", () => {
	assert.equal(getMoonshotProviderConfig("moonshotai")?.balanceUrl, "https://api.moonshot.ai/v1/users/me/balance");
	assert.equal(getMoonshotProviderConfig("moonshotai")?.currency, "USD");
	assert.equal(getMoonshotProviderConfig("moonshotai-cn")?.balanceUrl, "https://api.moonshot.cn/v1/users/me/balance");
	assert.equal(getMoonshotProviderConfig("moonshotai-cn")?.currency, "CNY");
	assert.equal(getMoonshotProviderConfig(undefined), undefined);
});

test("Moonshot report and footer show balance with only useful breakdown detail", () => {
	const usage = {
		...intl,
		currency: "USD",
		availableBalance: 49.59,
		voucherBalance: 46.59,
		cashBalance: 3,
		available: true,
	};
	const report = renderMoonshot(usage, plain).join("\n");
	assert.match(report, /Moonshot AI/);
	assert.match(report, /balance: \$49\.59/);
	assert.match(report, /voucher \$46\.59/);
	assert.match(report, /cash \$3\.00/);
	assert.equal(moonshotFooter(usage, plain), "$49.59");

	const cashOnly = renderMoonshot({
		...usage,
		availableBalance: 9.53,
		voucherBalance: 0,
		cashBalance: 9.53,
	}, plain).join("\n");
	assert.match(cashOnly, /balance: \$9\.53/);
	assert.doesNotMatch(cashOnly, /voucher|cash/);

	const cnUsage = {
		...cn,
		currency: "CNY",
		availableBalance: 40.41,
		voucherBalance: 10,
		cashBalance: 30.41,
		available: true,
	};
	assert.match(renderMoonshot(cnUsage, plain).join("\n"), /balance: ¥40\.41/);
	assert.equal(moonshotFooter(cnUsage, plain), "¥40.41");

	const low = renderMoonshot({ ...intl, availableBalance: 0, voucherBalance: 0, cashBalance: 0, available: false }, plain).join("\n");
	assert.match(low, /balance too low/);
	assert.equal(moonshotFooter({ ...intl, error: "HTTP 500" }, plain), "error");
	assert.match(buildStartupUsageMessage({ moonshots: [usage], subscriptions: [] }, false), /Moonshot AI/);

	let status: string | undefined;
	updateFooterStatus({
		hasUI: true,
		ui: {
			theme: { fg: plain } as never,
			setStatus: (_id: string, value?: string) => { status = value; },
		},
	} as unknown as UsageContext, { moonshots: [usage, cnUsage], subscriptions: [] });
	assert.match(status ?? "", /Moonshot:\$49\.59/);
	assert.match(status ?? "", /Moonshot CN:¥40\.41/);
});

test("Moonshot requests are read-only, regional, origin-bound, and cancellable", async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push(url);
		assert.equal(init.method, undefined);
		assert.equal(init.body, undefined);
		assert.equal(init.redirect, "error");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer test-key");
		assert.equal(headers.get("accept"), "application/json");
		return Response.json({
			code: 0,
			status: true,
			data: { available_balance: 49.58894, voucher_balance: 46.58893, cash_balance: 3.00001 },
		});
	});
	const auth = { apiKey: "test-key", baseUrl: "https://api.moonshot.ai/v1" };
	const usage = await checkMoonshotUsage(intl, auth);
	assert.equal(usage.availableBalance, 49.58894);
	assert.equal(usage.currency, "USD");
	assert.equal(usage.error, undefined);
	assert.deepEqual(calls, ["https://api.moonshot.ai/v1/users/me/balance"]);
	calls.length = 0;

	const cnUsage = await checkMoonshotUsage(cn, { apiKey: "test-key", baseUrl: "https://api.moonshot.cn/v1" });
	assert.equal(cnUsage.currency, "CNY");

	const foreign = await checkMoonshotUsage(intl, { ...auth, baseUrl: "https://custom.example/v1" });
	assert.match(foreign.error ?? "", /Refusing credentialed request/);
	assert.equal(calls.length, 1, "foreign request must not fetch");

	const controller = new AbortController();
	controller.abort();
	const aborted = await checkMoonshotUsage(intl, auth, controller.signal);
	assert.match(aborted.error ?? "", /abort/i);
	assert.equal(calls.length, 1);

	t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
	const failed = await checkMoonshotUsage(intl, auth);
	assert.match(failed.error ?? "", /HTTP 503/);
	assert.equal(failed.provider, "moonshotai");
	assert.equal(failed.currency, "USD");
});

test("stalled Moonshot balance request times out", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let requestSignal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		requestSignal = init.signal ?? undefined;
		return new Promise<Response>(() => {});
	});
	const pending = checkMoonshotUsage(intl, { apiKey: "test-key", baseUrl: "https://api.moonshot.ai/v1" });
	await new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.tick(CHECK_TIMEOUT_MS);
	const usage = await pending;
	assert.equal(requestSignal?.aborted, true);
	assert.match(usage.error ?? "", /timed out/);
});

test("Moonshot reuses resolved auth for each regional provider", async () => {
	const seen: string[] = [];
	const ctx = { modelRegistry: {
		find: () => undefined,
		getProviderAuth: async (provider: string) => {
			seen.push(provider);
			return { auth: { apiKey: ` ${provider}-key `, baseUrl: `https://api.${provider === "moonshotai" ? "moonshot.ai" : "moonshot.cn"}/v1` }, source: "test" };
		},
	} } as unknown as UsageContext;
	const intlAuth = await getMoonshotAuth(ctx, intl);
	const cnAuth = await getMoonshotAuth(ctx, "moonshotai-cn");
	assert.equal(intlAuth?.apiKey, "moonshotai-key");
	assert.equal(cnAuth?.apiKey, "moonshotai-cn-key");
	assert.deepEqual(seen, ["moonshotai", "moonshotai-cn"]);
});
