import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_TIMEOUT_MS } from "./src/config.ts";
import {
	checkDeepSeekUsage,
	getDeepSeekAuth,
	parseDeepSeekBalance,
} from "./src/deepseek.ts";
import {
	buildStartupUsageMessage,
	deepSeekFooter,
	renderDeepSeek,
	updateFooterStatus,
} from "./src/render.ts";
import type { UsageContext } from "./src/types.ts";

const plain = (_color: string, text: string): string => text;

test("DeepSeek balance parses string amounts, defaults currency, and records availability", () => {
	const balance = parseDeepSeekBalance({
		is_available: true,
		balance_infos: [{ currency: "CNY", total_balance: "40.41", granted_balance: "10.00", topped_up_balance: "30.41" }],
	});
	assert.deepEqual(balance, {
		amount: 40.41,
		currency: "CNY",
		granted: 10,
		toppedUp: 30.41,
		available: true,
	});
	assert.equal(parseDeepSeekBalance({ balance_infos: [{ total_balance: "1.50" }] })?.currency, "CNY");
	assert.equal(parseDeepSeekBalance({ balance_infos: [] }), undefined);
	assert.equal(parseDeepSeekBalance({ balance_infos: [{ currency: "USD" }] }), undefined);
	for (const bad of [
		undefined, null, [], {}, { balance_infos: [{ total_balance: "NaN" }] },
		{ balance_infos: [{ total_balance: "0x10" }] },
		{ balance_infos: [{ total_balance: "1e3" }] },
	]) {
		assert.equal(parseDeepSeekBalance(bad), undefined);
	}
	const hostileCurrency = parseDeepSeekBalance({ balance_infos: [{ currency: "\u001b[31mUSD", total_balance: "5" }] });
	assert.equal(hostileCurrency?.currency, "CNY");
	assert.equal(parseDeepSeekBalance({ balance_infos: [{ currency: "usd", total_balance: "5" }] })?.currency, "USD");
});

test("DeepSeek prefers CNY when entry order is unstable, otherwise the largest balance", () => {
	const cny = parseDeepSeekBalance({
		is_available: true,
		balance_infos: [
			{ currency: "USD", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" },
			{ currency: "CNY", total_balance: "73.99", granted_balance: "0.00", topped_up_balance: "73.99" },
		],
	});
	assert.equal(cny?.currency, "CNY");
	assert.equal(cny?.amount, 73.99);
	const largest = parseDeepSeekBalance({
		is_available: false,
		balance_infos: [
			{ currency: "EUR", total_balance: "1.00" },
			{ currency: "USD", total_balance: "5.00" },
		],
	});
	assert.equal(largest?.currency, "USD");
	assert.equal(largest?.amount, 5);
	assert.equal(largest?.available, false);
});

test("DeepSeek report and footer display total and nonzero grant breakdown", () => {
	const usage = { amount: 40.41, currency: "CNY", granted: 10, toppedUp: 30.41, available: true };
	const report = renderDeepSeek(usage, plain).join("\n");
	assert.match(report, /DeepSeek/);
	assert.match(report, /balance: ¥40\.41/);
	assert.match(report, /grant ¥10\.00/);
	assert.match(report, /top-up ¥30\.41/);
	const noGrant = renderDeepSeek({ amount: 9.53, currency: "USD", granted: 0, toppedUp: 9.53, available: true }, plain).join("\n");
	assert.match(noGrant, /balance: \$9\.53/);
	assert.doesNotMatch(noGrant, /grant|top-up/);
	assert.equal(deepSeekFooter(usage, plain), "¥40.41");
	assert.equal(deepSeekFooter({ amount: 2, currency: "USD", available: true }, plain), "$2.00");
	assert.equal(deepSeekFooter({ error: "HTTP 500" }, plain), "error");
	assert.match(buildStartupUsageMessage({ deepseek: usage, subscriptions: [] }, false), /DeepSeek/);
	assert.match(renderDeepSeek({ amount: 0.5, currency: "CNY", available: false }, plain).join("\n"), /balance too low/);

	let status: string | undefined;
	updateFooterStatus({
		hasUI: true,
		ui: {
			theme: { fg: plain } as never,
			setStatus: (_id: string, value?: string) => { status = value; },
		},
	} as unknown as UsageContext, { deepseek: usage, subscriptions: [] });
	assert.match(status ?? "", /DeepSeek:¥40\.41/);
});

test("read-only DeepSeek request, origin binding, errors, and abort handling", async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push(url);
		assert.equal(String(url), "https://api.deepseek.com/user/balance");
		assert.equal(init.method, undefined);
		assert.equal(init.body, undefined);
		assert.equal(init.redirect, "error");
		const headers = new Headers(init.headers);
		assert.equal(headers.get("authorization"), "Bearer test-key");
		assert.equal(headers.get("accept"), "application/json");
		return Response.json({
			is_available: true,
			balance_infos: [{ currency: "CNY", total_balance: "40.41", granted_balance: "10.00", topped_up_balance: "30.41" }],
		});
	});
	const auth = { apiKey: "test-key", baseUrl: "https://api.deepseek.com" };
	const usage = await checkDeepSeekUsage(auth);
	assert.equal(usage.amount, 40.41);
	assert.equal(usage.error, undefined);
	calls.length = 0;

	const foreign = await checkDeepSeekUsage({ ...auth, baseUrl: "https://custom.example/v1" });
	assert.match(foreign.error ?? "", /Refusing credentialed request/);
	assert.equal(calls.length, 0);

	const controller = new AbortController();
	controller.abort();
	const aborted = await checkDeepSeekUsage(auth, controller.signal);
	assert.match(aborted.error ?? "", /abort/i);
	assert.equal(calls.length, 0);

	t.mock.method(globalThis, "fetch", async () => new Response("unavailable", { status: 503 }));
	assert.match((await checkDeepSeekUsage(auth)).error ?? "", /HTTP 503/);
	t.mock.method(globalThis, "fetch", async () => new Response("{}"));
	assert.match((await checkDeepSeekUsage(auth)).error ?? "", /Invalid balance response/);
});

test("stalled DeepSeek balance request times out", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let requestSignal: AbortSignal | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		requestSignal = init.signal ?? undefined;
		return new Promise<Response>(() => {});
	});
	const pending = checkDeepSeekUsage({ apiKey: "test-key", baseUrl: "https://api.deepseek.com" });
	await new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.tick(CHECK_TIMEOUT_MS);
	const usage = await pending;
	assert.equal(requestSignal?.aborted, true);
	assert.ok(usage.error);
});

test("DeepSeek reuses resolved auth and preserves its bound origin", async () => {
	const ctx = { modelRegistry: {
		find: () => undefined,
		getProviderAuth: async (provider: string) => {
			assert.equal(provider, "deepseek");
			return { auth: { apiKey: " key ", baseUrl: "https://custom.example/v1" }, source: "test" };
		},
	} } as unknown as UsageContext;
	assert.deepEqual(await getDeepSeekAuth(ctx), { apiKey: "key", baseUrl: "https://custom.example/v1", source: "test" });
});
