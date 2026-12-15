import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { GoModelStatus } from "./types.ts";

// ───────── Formatting Helpers ─────────

export function truncate(text: string, maxLen: number): string {
	return text.length <= maxLen ? text : text.slice(0, maxLen) + "…";
}

/**
 * Make provider-supplied text safe for terminal display: remove control/bidi
 * characters and ANSI escape introducers, collapse whitespace, and bound length.
 */
export function sanitizeDisplayText(value: string, maxLen = 120): string {
	const cleaned = value
		.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return truncate(cleaned, maxLen);
}

export function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export function formatDuration(seconds: number): string {
	if (seconds <= 0) return "now";
	if (seconds < 60) return `${Math.round(seconds)}s`;
	if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.round(seconds / 3600 * 10) / 10}h`;
	return `${Math.round(seconds / 86400 * 10) / 10}d`;
}

/** Cached quota data expires at its reset timestamp (Unix seconds), not before. */
export function quotaWindowIsExpired(window?: { resetAt?: number }): boolean {
	const resetAt = window?.resetAt;
	return resetAt !== undefined && resetAt > 0 && resetAt * 1000 <= Date.now();
}

export function formatResetTime(unixTsSec: number): string {
	const diff = unixTsSec * 1000 - Date.now();
	if (diff <= 0) return "now";
	return formatDuration(diff / 1000);
}

export function clampPercent(percent: number): number {
	if (!Number.isFinite(percent)) return 0;
	return Math.max(0, Math.min(100, percent));
}

export function progressBar(percent: number, width: number = 20): string {
	const filled = Math.round((clampPercent(percent) / 100) * width);
	const empty = width - filled;
	return "█".repeat(filled) + "░".repeat(empty);
}

export function usageColor(percent: number): ThemeColor {
	if (percent >= 90) return "error";
	if (percent >= 70) return "warning";
	return "success";
}

export function statusIcon(status: GoModelStatus): string {
	switch (status) {
		case "available": return "✓";
		case "rate_limited": return "⏳";
		case "credits_error": return "✗";
		case "error": return "⚠";
		case "no_key": return "—";
	}
}
