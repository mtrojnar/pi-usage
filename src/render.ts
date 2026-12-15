import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type {
	AnthropicUsage,
	CodexUsage,
	CopilotUsage,
	DeepSeekUsage,
	GoModelStatus,
	MinimaxAccountUsage,
	MinimaxUsage,
	MoonshotUsage,
	OpenCodeGoUsage,
	OpenRouterUsage,
	SubscriptionUsage,
	UsageContext,
	UsageSnapshot,
} from "./types.ts";
import { USAGE_WIDGET_HELP } from "./config.ts";
import {
	clampPercent,
	formatDuration,
	formatResetTime,
	progressBar,
	quotaWindowIsExpired,
	sanitizeDisplayText,
	statusIcon,
	usageColor,
} from "./format.ts";

type Fmt = (color: ThemeColor, text: string) => string;

const DIVIDER = "─".repeat(40);

// ───────── Status Labels ─────────

const STATUS_COLOR: Record<GoModelStatus, ThemeColor> = {
	available: "success",
	rate_limited: "warning",
	credits_error: "error",
	error: "warning",
	no_key: "dim",
};

const GO_STATUS_TEXT: Record<GoModelStatus, string> = {
	available: "available",
	rate_limited: "rate limited",
	credits_error: "credits exhausted",
	error: "error",
	no_key: "no key",
};

const ANTHROPIC_STATUS_TEXT: Record<GoModelStatus, string> = {
	...GO_STATUS_TEXT,
	no_key: "no auth",
};

const COPILOT_STATUS_TEXT: Record<GoModelStatus, string> = {
	...GO_STATUS_TEXT,
	credits_error: "quota exhausted",
	no_key: "no auth",
};

// ───────── Shared Line Builders ─────────

export function resetDuration(resetAt?: number, resetAfterSeconds?: number): string | undefined {
	if (resetAt !== undefined && resetAt > 0) return formatResetTime(resetAt);
	if (resetAfterSeconds !== undefined && resetAfterSeconds > 0) return formatDuration(resetAfterSeconds);
	return undefined;
}

/** Consistent " resets in <duration>" / " resets now" suffix from a reset timestamp or countdown. */
function resetPhrase(resetAt?: number, resetAfterSeconds?: number): string {
	const duration = resetDuration(resetAt, resetAfterSeconds);
	if (!duration) return "";
	return duration === "now" ? " resets now" : ` resets in ${duration}`;
}

interface UsageWindowLine {
	label: string;
	usedPercent?: number;
	remainingPercent?: number;
	resetAt?: number;
	resetAfterSeconds?: number;
}

/** One "  label ████░░ 42%[ used][ / 58% left][ resets in 2h]" line per window with data. */
function windowLines(
	windows: UsageWindowLine[],
	pad: number,
	fmt: Fmt,
	useColor: boolean,
	percentSuffix = "",
): string[] {
	const lines: string[] = [];
	for (const window of windows) {
		if (window.usedPercent === undefined) continue;
		const expired = quotaWindowIsExpired(window);
		const percent = expired ? `--${percentSuffix}` : `${window.usedPercent.toFixed(0)}%${percentSuffix}`;
		const remaining = !expired && window.remainingPercent !== undefined ? ` / ${window.remainingPercent.toFixed(0)}% left` : "";
		const reset = expired ? " stale" : resetPhrase(window.resetAt, window.resetAfterSeconds);
		const bar = progressBar(expired ? 0 : window.usedPercent);
		if (useColor) {
			const color = expired ? "dim" : usageColor(window.usedPercent);
			lines.push(`  ${window.label.padEnd(pad)} ${fmt(color, bar)} ${fmt(color, percent)}${fmt("dim", remaining + reset)}`);
		} else {
			lines.push(`  ${window.label.padEnd(pad)} ${bar} ${percent}${remaining}${reset}`);
		}
	}
	return lines;
}

/** Section divider plus a "title subtitle" heading line. */
function sectionLines(fmt: Fmt, title: string, titleColor: ThemeColor, subtitle: string): string[] {
	return [fmt("dim", DIVIDER), `${fmt(titleColor, title)} ${fmt("dim", subtitle)}`];
}

interface ProbeDetails {
	status: GoModelStatus;
	workingModel?: string;
	rateLimitedModel?: string;
	checkedModels?: number;
	totalModels?: number;
	availableModels?: number;
	retryAfterSeconds?: number;
	retryResetAt?: number;
	errorMessage?: string;
	error?: string;
}

/** Trailing detail lines shared by the probe-based providers. */
function detailLines(usage: ProbeDetails, modelNoun: string, hasWindowData: boolean, fmt: Fmt): string[] {
	const lines: string[] = [];
	const limited = usage.status === "rate_limited" || usage.status === "credits_error";
	const retryDuration = resetDuration(usage.retryResetAt, usage.retryAfterSeconds);
	if (limited && retryDuration && !hasWindowData) {
		lines.push(`  ${fmt("warning", `retry: ${retryDuration}`)}`);
	}
	if (usage.workingModel) lines.push(`  ${fmt("dim", `working: ${sanitizeDisplayText(usage.workingModel, 80)}`)}`);
	if (usage.checkedModels && usage.totalModels) {
		lines.push(`  ${fmt("dim", `checked: ${usage.checkedModels}/${usage.totalModels} ${modelNoun} models`)}`);
	}
	if (usage.availableModels) lines.push(`  ${fmt("dim", `available: ${usage.availableModels} account models`)}`);
	if (usage.rateLimitedModel) lines.push(`  ${fmt("warning", `limited: ${sanitizeDisplayText(usage.rateLimitedModel, 80)}`)}`);
	const error = usage.errorMessage || usage.error;
	if (error) lines.push(`  ${fmt("dim", sanitizeDisplayText(error, 80))}`);
	return lines;
}

// ───────── Rendering: Codex Windows ─────────

/** Label Codex windows by duration because weekly-only plans can put the week in the primary slot. */
export function codexWindowLabel(windowMinutes: number, fallback: "5hr" | "week"): string {
	if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) return fallback;
	if (windowMinutes === 5 * 60) return "5hr";
	if (windowMinutes === 7 * 24 * 60) return "week";
	if (windowMinutes >= 24 * 60 && windowMinutes % (24 * 60) === 0) return `${windowMinutes / (24 * 60)}d`;
	if (windowMinutes >= 60) return `${windowMinutes / 60}h`;
	return `${windowMinutes}m`;
}

export function renderCodexWindows(codex: CodexUsage, fmt: Fmt, useColor: boolean): string[] {
	if (codex.error && !codex.rateLimited) {
		return sectionLines(fmt, "✗ Codex", "error", `— ${sanitizeDisplayText(codex.error, 120)}`);
	}

	const planLabel = codex.planType !== "unknown" ? ` (${sanitizeDisplayText(codex.planType, 24)})` : "";
	const limitLabel = codex.activeLimit !== "unknown" && codex.activeLimit !== "normal"
		? ` [${sanitizeDisplayText(codex.activeLimit, 24)}]`
		: "";
	const rateLimitLabel = codex.rateLimited ? " [rate_limited]" : "";
	const primaryLabel = codexWindowLabel(codex.primaryWindowMinutes, "5hr");
	const secondaryLabel = codexWindowLabel(codex.secondaryWindowMinutes, "week");
	const windows: UsageWindowLine[] = [
		{ label: primaryLabel, usedPercent: codex.primaryUsedPercent, resetAt: codex.primaryResetAt, resetAfterSeconds: codex.primaryResetAfterSeconds },
		{ label: secondaryLabel, usedPercent: codex.secondaryUsedPercent, resetAt: codex.secondaryResetAt, resetAfterSeconds: codex.secondaryResetAfterSeconds },
		{ label: "review", usedPercent: codex.codeReviewUsedPercent, resetAt: codex.codeReviewResetAt, resetAfterSeconds: codex.codeReviewResetAfterSeconds },
	];

	const lines = [
		fmt("dim", DIVIDER),
		`${fmt("accent", "Codex")}${fmt("dim", planLabel + limitLabel + rateLimitLabel)}`,
		...windowLines(windows, 6, fmt, useColor),
	];

	const retryDuration = resetDuration(codex.primaryResetAt, codex.primaryResetAfterSeconds);
	if (codex.rateLimited && codex.primaryUsedPercent === undefined && retryDuration) {
		lines.push(`  ${fmt("warning", `retry: ${retryDuration}`)}`);
	}
	if (codex.creditsHasCredits && codex.creditsBalance) {
		lines.push(`  ${fmt("dim", `credits: ${sanitizeDisplayText(codex.creditsBalance, 32)}`)}`);
	}
	if (codex.primaryOverSecondaryLimitPercent > 0) {
		lines.push(`  ${fmt("warning", `⚠ ${primaryLabel} exceeds ${secondaryLabel} allocation: ${codex.primaryOverSecondaryLimitPercent}%`)}`);
	}

	return lines;
}

// ───────── Rendering: Anthropic Windows ─────────

export function renderAnthropicWindows(anthropic: AnthropicUsage, fmt: Fmt, useColor: boolean): string[] {
	const authLabel = anthropic.authType === "oauth"
		? "Claude Pro/Max"
		: anthropic.authType === "api_key"
			? "API"
			: "Claude";

	return [
		...sectionLines(
			fmt,
			`${statusIcon(anthropic.status)} Anthropic`,
			STATUS_COLOR[anthropic.status],
			`(${authLabel}) — ${ANTHROPIC_STATUS_TEXT[anthropic.status]}`,
		),
		...windowLines([
			{ label: "5hr", usedPercent: anthropic.fiveHour?.utilizationPercent, resetAt: anthropic.fiveHour?.resetAt, resetAfterSeconds: anthropic.fiveHour?.resetAfterSeconds },
			{ label: "week", usedPercent: anthropic.weekly?.utilizationPercent, resetAt: anthropic.weekly?.resetAt, resetAfterSeconds: anthropic.weekly?.resetAfterSeconds },
		], 6, fmt, useColor),
		...detailLines(anthropic, "Anthropic", Boolean(anthropic.fiveHour || anthropic.weekly), fmt),
	];
}

// ───────── Rendering: GitHub Copilot Windows ─────────

export function renderCopilotWindows(copilot: CopilotUsage, fmt: Fmt, useColor: boolean): string[] {
	const windows: UsageWindowLine[] = [
		{ label: "premium", ...copilot.premiumRequests },
		{ label: "requests", ...copilot.requests },
	];

	return [
		...sectionLines(
			fmt,
			`${statusIcon(copilot.status)} GitHub Copilot`,
			STATUS_COLOR[copilot.status],
			`— ${COPILOT_STATUS_TEXT[copilot.status]}`,
		),
		...windowLines(windows, 8, fmt, useColor, " used"),
		...detailLines(copilot, "Copilot", windows.some((window) => window.usedPercent !== undefined), fmt),
	];
}

// ───────── Rendering: Generic Subscription Providers ─────────

export function renderSubscriptionWindows(subscription: SubscriptionUsage, fmt: Fmt, useColor: boolean): string[] {
	const windows: UsageWindowLine[] = [
		{ label: "rolling", ...subscription.rolling },
		{ label: "week", ...subscription.weekly },
		{ label: "month", ...subscription.monthly },
	];
	const plan = subscription.plan ? sanitizeDisplayText(subscription.plan, 32) : "";

	return [
		...sectionLines(
			fmt,
			`${statusIcon(subscription.status)} ${subscription.label}`,
			STATUS_COLOR[subscription.status],
			`— ${GO_STATUS_TEXT[subscription.status]}${plan ? ` · ${plan}` : ""}`,
		),
		...windowLines(windows, 7, fmt, useColor, " used"),
		...detailLines(subscription, subscription.shortLabel, windows.some((window) => window.usedPercent !== undefined), fmt),
	];
}

// ───────── Rendering: Go Windows ─────────

export function renderGoWindows(go: OpenCodeGoUsage, fmt: Fmt, useColor: boolean): string[] {
	const lines = renderSubscriptionWindows(go, fmt, useColor);
	if (go.quotaError) lines.push(`  ${fmt("dim", `quota: ${sanitizeDisplayText(go.quotaError, 80)}`)}`);
	return lines;
}

// ───────── OpenRouter Accounting ─────────

export function formatMoney(value: number): string {
	if (value !== 0 && Math.abs(value) < 0.01) return value < 0 ? "-<$0.01" : "<$0.01";
	return value < 0 ? `-$${Math.abs(value).toFixed(2)}` : `$${value.toFixed(2)}`;
}

function budgetPercent(budget: NonNullable<OpenRouterUsage["budget"]>): number | undefined {
	if (budget.used === undefined) return undefined;
	return budget.limit === 0 ? 100 : clampPercent(budget.used / budget.limit * 100);
}

function budgetText(budget: NonNullable<OpenRouterUsage["budget"]>): string {
	const used = quotaWindowIsExpired(budget) || budget.used === undefined ? "--" : formatMoney(budget.used);
	return `${used}/${formatMoney(budget.limit).replace(/\.00$/, "")}`;
}

export function renderOpenRouter(usage: OpenRouterUsage, fmt: Fmt): string[] {
	const lines = sectionLines(fmt, "OpenRouter", "accent", "");
	if (usage.dailySpend !== undefined) {
		const daily = quotaWindowIsExpired({ resetAt: usage.dailyResetAt }) ? "--" : formatMoney(usage.dailySpend);
		lines.push(`  ${fmt("dim", `today: ${daily}`)}`);
	}
	if (usage.budget) {
		const budget = usage.budget;
		const expired = quotaWindowIsExpired(budget);
		const percent = budgetPercent(budget);
		const bar = percent !== undefined && !expired ? `${progressBar(percent)} ` : "";
		const reset = expired ? " stale" : resetPhrase(budget.resetAt);
		lines.push(`  key: ${fmt(expired || percent === undefined ? "dim" : usageColor(percent), bar + budgetText(budget))}${fmt("dim", reset)}`);
	}
	if (usage.creditRemaining !== undefined) lines.push(`  ${fmt(usage.creditRemaining <= 0 ? "error" : "dim", `credit: ${formatMoney(usage.creditRemaining)} left`)}`);
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function openRouterFooter(usage: OpenRouterUsage, fmt: Fmt): string {
	const parts: string[] = [];
	if (usage.dailySpend !== undefined) {
		parts.push(fmt("dim", `${quotaWindowIsExpired({ resetAt: usage.dailyResetAt }) ? "--" : formatMoney(usage.dailySpend)}/d`));
	}
	if (usage.budget) {
		const expired = quotaWindowIsExpired(usage.budget);
		const percent = budgetPercent(usage.budget);
		const reset = expired ? undefined : resetDuration(usage.budget.resetAt);
		parts.push(fmt(expired || percent === undefined ? "dim" : footerUsageColor(percent), budgetText(usage.budget) + (reset ? `/${reset}` : "")));
	}
	if (usage.creditRemaining !== undefined) parts.push(fmt(usage.creditRemaining <= 0 ? "error" : "dim", `${formatMoney(usage.creditRemaining)} left`));
	if (usage.error) parts.push(fmt("warning", "error"));
	return parts.join(fmt("dim", ","));
}

// ───────── DeepSeek Accounting ─────────

function currencySymbol(currency: string): string {
	const code = typeof currency === "string" ? currency.trim().toUpperCase() : "";
	if (!/^[A-Z]{3}$/.test(code)) return "¥";
	return code === "USD" ? "$" : code === "CNY" ? "¥" : `${code} `;
}

function moneyAmount(amount: number, currency: string): string {
	const symbol = currencySymbol(currency);
	const formatted = Math.abs(amount).toFixed(2);
	return amount < 0 ? `-${symbol}${formatted}` : `${symbol}${formatted}`;
}

export function renderDeepSeek(usage: DeepSeekUsage, fmt: Fmt): string[] {
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, "DeepSeek", unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.amount !== undefined) {
		const currency = usage.currency ?? "CNY";
		// A zero grant means topped-up equals total, so the breakdown adds no information.
		const showGrant = usage.granted !== undefined && usage.granted > 0;
		const detail = showGrant ? [
			`grant ${moneyAmount(usage.granted!, currency)}`,
			usage.toppedUp !== undefined ? `top-up ${moneyAmount(usage.toppedUp, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.amount, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

/** Alias matching the renderer naming used for balance-style sections. */
export const renderDeepSeekBalance = renderDeepSeek;

export function deepSeekFooter(usage: DeepSeekUsage, fmt: Fmt): string {
	if (usage.amount !== undefined) {
		const amount = moneyAmount(usage.amount, usage.currency ?? "CNY");
		return fmt(usage.available === false ? "warning" : "dim", amount);
	}
	return usage.error ? fmt("warning", "error") : "";
}

export const deepseekFooter = deepSeekFooter;

// ───────── Moonshot Accounting ─────────

export function renderMoonshot(usage: MoonshotUsage, fmt: Fmt): string[] {
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, usage.label, unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.availableBalance !== undefined) {
		const currency = usage.currency;
		// Voucher-only or overdrawn cash accounts benefit from the breakdown;
		// otherwise cash equals available and the detail is redundant.
		const showBreakdown = (usage.voucherBalance ?? 0) > 0 || (usage.cashBalance ?? 0) < 0;
		const detail = showBreakdown ? [
			usage.voucherBalance !== undefined ? `voucher ${moneyAmount(usage.voucherBalance, currency)}` : undefined,
			usage.cashBalance !== undefined ? `cash ${moneyAmount(usage.cashBalance, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.availableBalance, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function moonshotFooter(usage: MoonshotUsage, fmt: Fmt): string {
	if (usage.availableBalance !== undefined) {
		return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.availableBalance, usage.currency));
	}
	return usage.error ? fmt("warning", "error") : "";
}

// ───────── MiniMax Quota and Accounting ─────────

export function renderMinimax(usage: MinimaxUsage, fmt: Fmt, useColor: boolean): string[] {
	if (usage.kind === "token-plan") return renderSubscriptionWindows(usage, fmt, useColor);
	const unavailable = usage.available === false;
	const lines = sectionLines(fmt, usage.label, unavailable ? "warning" : "accent", unavailable ? "— balance too low" : "");
	if (usage.availableBalance !== undefined) {
		const currency = usage.currency;
		const hasBreakdown = (usage.voucherBalance ?? 0) > 0
			|| (usage.creditBalance ?? 0) > 0
			|| (usage.owedAmount ?? 0) > 0
			|| (usage.cashBalance ?? 0) < 0;
		const detail = hasBreakdown ? [
			usage.cashBalance !== undefined ? `cash ${moneyAmount(usage.cashBalance, currency)}` : undefined,
			usage.voucherBalance !== undefined && usage.voucherBalance > 0 ? `voucher ${moneyAmount(usage.voucherBalance, currency)}` : undefined,
			usage.creditBalance !== undefined && usage.creditBalance > 0 ? `credit ${moneyAmount(usage.creditBalance, currency)}` : undefined,
			usage.owedAmount !== undefined && usage.owedAmount > 0 ? `owed ${moneyAmount(usage.owedAmount, currency)}` : undefined,
		].filter((part): part is string => part !== undefined) : [];
		lines.push(`  ${fmt("dim", "balance: ")}${fmt(unavailable ? "warning" : "accent", moneyAmount(usage.availableBalance, currency))}${detail.length ? fmt("dim", ` · ${detail.join(" · ")}`) : ""}`);
	}
	if (usage.error) lines.push(`  ${fmt("warning", sanitizeDisplayText(usage.error, 120))}`);
	return lines;
}

export function minimaxFooter(usage: MinimaxAccountUsage, fmt: Fmt): string {
	if (usage.availableBalance !== undefined) {
		return fmt(usage.available === false ? "warning" : "dim", moneyAmount(usage.availableBalance, usage.currency));
	}
	return usage.error ? fmt("warning", "error") : "";
}

// ───────── Report Builder ─────────

interface UsageReportOptions {
	fmt: Fmt;
	bold: (text: string) => string;
	useColor: boolean;
	helpLine?: string;
}

function buildUsageReportLines(snapshot: UsageSnapshot, opts: UsageReportOptions): string[] {
	const { fmt, bold, useColor, helpLine } = opts;
	const lines: string[] = [];

	lines.push(bold(fmt("accent", "⚡ Usage Limits")));

	if (snapshot.codex) lines.push(...renderCodexWindows(snapshot.codex, fmt, useColor));
	if (snapshot.anthropic) lines.push(...renderAnthropicWindows(snapshot.anthropic, fmt, useColor));
	if (snapshot.copilot) lines.push(...renderCopilotWindows(snapshot.copilot, fmt, useColor));
	if (snapshot.go) lines.push(...renderGoWindows(snapshot.go, fmt, useColor));
	if (snapshot.openrouter) lines.push(...renderOpenRouter(snapshot.openrouter, fmt));
	if (snapshot.deepseek) lines.push(...renderDeepSeek(snapshot.deepseek, fmt));
	for (const usage of snapshot.moonshots ?? []) lines.push(...renderMoonshot(usage, fmt));
	for (const usage of snapshot.minimax ?? []) {
		if (usage.kind === "token-plan" && !usageHasData(usage)) continue;
		lines.push(...renderMinimax(usage, fmt, useColor));
	}
	for (const subscription of snapshot.subscriptions) {
		if (usageHasData(subscription)) lines.push(...renderSubscriptionWindows(subscription, fmt, useColor));
	}

	if (helpLine) {
		lines.push(fmt("dim", DIVIDER));
		lines.push(helpLine);
	}

	return lines;
}

// ───────── Widget ─────────

export function buildUsageWidget(snapshot: UsageSnapshot, theme: Theme, loading: boolean): string[] {
	const lines = buildUsageReportLines(snapshot, {
		fmt: (color, text) => theme.fg(color, text),
		bold: (text) => theme.bold(text),
		useColor: true,
	});
	if (loading) {
		lines.push(theme.fg("dim", DIVIDER));
		lines.push(theme.fg("muted", "⚡ Checking usage limits..."));
	}
	return lines;
}

// ───────── Startup Message ─────────

export function buildStartupUsageMessage(snapshot: UsageSnapshot, includeHelp: boolean): string {
	const lines = buildUsageReportLines(snapshot, {
		fmt: (_color, text) => text,
		bold: (text) => text,
		useColor: false,
		helpLine: includeHelp ? USAGE_WIDGET_HELP : undefined,
	});

	return lines.join("\n");
}

// ───────── Status Line ─────────

export function footerUsageColor(usedPercent: number): "dim" | "accent" | "warning" | "error" {
	const rounded = Math.round(clampPercent(usedPercent));
	if (rounded >= 100) return "error";
	if (rounded >= 81) return "warning";
	if (rounded >= 51) return "accent";
	return "dim";
}

interface FooterWindow {
	usedPercent?: number;
	resetAt?: number;
	resetAfterSeconds?: number;
	suffix?: string;
}

/** Compact "42%w/2h" summary for one usage window. */
function footerWindowSummary(window: FooterWindow & { usedPercent: number }, theme: Theme): string {
	if (quotaWindowIsExpired(window)) return theme.fg("dim", `--${window.suffix ?? ""}`);
	const reset = resetDuration(window.resetAt, window.resetAfterSeconds);
	const used = `${Math.round(clampPercent(window.usedPercent))}%${window.suffix ?? ""}`;
	return theme.fg(footerUsageColor(window.usedPercent), reset ? `${used}/${reset}` : used);
}

function footerQuotaParts(theme: Theme, windows: FooterWindow[]): string[] {
	return windows
		.filter((window): window is FooterWindow & { usedPercent: number } => window.usedPercent !== undefined)
		.map((window) => footerWindowSummary(window, theme));
}

/** Join window summaries; fall back to a retry hint or a bare status icon. */
function footerSummary(
	theme: Theme,
	windows: FooterWindow[],
	status: GoModelStatus,
	retryAfterSeconds?: number,
	retryResetAt?: number,
): string {
	const parts = footerQuotaParts(theme, windows);
	if (parts.length > 0) return parts.join(theme.fg("dim", ","));
	const retryDuration = resetDuration(retryResetAt, retryAfterSeconds);
	if ((status === "rate_limited" || status === "credits_error") && retryDuration) {
		return theme.fg("warning", `limited/${retryDuration}`);
	}
	return theme.fg("dim", statusIcon(status));
}

export function updateFooterStatus(ctx: UsageContext, snapshot: UsageSnapshot): void {
	if (!ctx.hasUI) return;

	const { codex, anthropic, copilot, go, subscriptions } = snapshot;
	const theme = ctx.ui.theme;
	const dim = (text: string) => theme.fg("dim", text);
	const parts: string[] = [];
	const addPart = (label: string, limited: boolean, summary: string) => {
		parts.push(`${dim(`${label}${limited ? " limited" : ""}:`)}${summary}`);
	};

	if (codexUsageHasData(codex)) {
		const limited = codex.rateLimited;
		const quotaParts = footerQuotaParts(theme, [
			{ usedPercent: codex.primaryUsedPercent, resetAt: codex.primaryResetAt, resetAfterSeconds: codex.primaryResetAfterSeconds },
			{ usedPercent: codex.secondaryUsedPercent, resetAt: codex.secondaryResetAt, resetAfterSeconds: codex.secondaryResetAfterSeconds },
		]);
		const retryDuration = resetDuration(codex.primaryResetAt, codex.primaryResetAfterSeconds);
		if (limited && codex.primaryUsedPercent === undefined && retryDuration) {
			quotaParts.unshift(theme.fg("warning", `⏳/${retryDuration}`));
		}
		const fallback = limited ? "⏳" : "✓";
		const summary = quotaParts.length > 0
			? quotaParts.join(dim(","))
			: theme.fg(limited ? "warning" : "dim", fallback);
		addPart("Codex", limited, summary);
	}
	if (usageHasData(anthropic)) {
		addPart("Claude", anthropic.status === "rate_limited", footerSummary(theme, [
			{ usedPercent: anthropic.fiveHour?.utilizationPercent, resetAt: anthropic.fiveHour?.resetAt, resetAfterSeconds: anthropic.fiveHour?.resetAfterSeconds },
			{ usedPercent: anthropic.weekly?.utilizationPercent, resetAt: anthropic.weekly?.resetAt, resetAfterSeconds: anthropic.weekly?.resetAfterSeconds },
		], anthropic.status, anthropic.retryAfterSeconds, anthropic.retryResetAt));
	}
	if (usageHasData(copilot)) {
		addPart("Copilot", copilot.status === "rate_limited" || copilot.status === "credits_error", footerSummary(theme, [
			{ ...copilot.premiumRequests, suffix: "p" },
			{ ...copilot.requests, suffix: "r" },
		], copilot.status, copilot.retryAfterSeconds, copilot.retryResetAt));
	}
	for (const subscription of [go, ...subscriptions]) {
		if (!usageHasData(subscription)) continue;
		addPart(
			subscription.shortLabel,
			subscription.status === "rate_limited" || subscription.status === "credits_error",
			footerSummary(theme, [
				{ ...subscription.rolling, suffix: "r" },
				{ ...subscription.weekly, suffix: "w" },
				{ ...subscription.monthly, suffix: "m" },
			], subscription.status, subscription.retryAfterSeconds, subscription.retryResetAt),
		);
	}

	if (snapshot.openrouter) {
		addPart("OpenRouter", false, openRouterFooter(snapshot.openrouter, (color, text) => theme.fg(color, text)));
	}
	if (snapshot.deepseek) {
		const summary = deepSeekFooter(snapshot.deepseek, (color, text) => theme.fg(color, text));
		if (summary) addPart("DeepSeek", false, summary);
	}
	for (const usage of snapshot.moonshots ?? []) {
		const summary = moonshotFooter(usage, (color, text) => theme.fg(color, text));
		if (summary) addPart(usage.shortLabel, false, summary);
	}
	for (const usage of snapshot.minimax ?? []) {
		if (usage.kind === "token-plan") {
			if (!usageHasData(usage)) continue;
			addPart(
				usage.shortLabel,
				usage.status === "rate_limited" || usage.status === "credits_error",
				footerSummary(theme, [
					{ ...usage.rolling, suffix: "r" },
					{ ...usage.weekly, suffix: "w" },
					{ ...usage.monthly, suffix: "m" },
				], usage.status, usage.retryAfterSeconds, usage.retryResetAt),
			);
			continue;
		}
		const summary = minimaxFooter(usage, (color, text) => theme.fg(color, text));
		if (summary) addPart(usage.shortLabel, false, summary);
	}

	if (parts.length > 0) {
		ctx.ui.setStatus("pi-usage", `${dim("⚡ ")}${parts.join(dim(" │ "))}`);
	} else {
		ctx.ui.setStatus("pi-usage", undefined);
	}
}

// ───────── Data Presence Guards ─────────

export function codexUsageHasData(codex: CodexUsage | undefined): codex is CodexUsage {
	return codex !== undefined && (codex.error === undefined || codex.rateLimited);
}

/** True when a probe-based provider is configured (anything but no_key). */
export function usageHasData<T extends { status: GoModelStatus }>(usage: T | undefined): usage is T {
	return usage !== undefined && usage.status !== "no_key";
}
