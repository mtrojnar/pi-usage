/** Treat external JSON as unknown until the fields we consume are validated. */
export function jsonObject(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

/** Accept finite numbers and strict decimal strings, but never coerce null, booleans, hex, or exponent forms. */
export function jsonNumber(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return undefined;
	const number = Number(trimmed);
	return Number.isFinite(number) ? number : undefined;
}
