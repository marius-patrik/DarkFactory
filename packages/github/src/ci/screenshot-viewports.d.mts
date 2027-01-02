/**
 * Type projection of the canonical screenshot viewport definition in
 * `screenshot-viewports.mjs`. The runtime module is plain JavaScript so the
 * Node bridge generator and the TypeScript publisher share one definition;
 * this file only names its shapes for TypeScript consumers.
 */

/** One named screenshot viewport dimension, in CSS pixels. */
export interface ScreenshotViewport {
	/** Viewport name; `mobile` is the only named viewport. */
	readonly name: "mobile";
	/** Viewport width in CSS pixels. */
	readonly width: number;
	/** Viewport height in CSS pixels. */
	readonly height: number;
}

/** Resolved screenshot viewports: repository mobile dimension plus per-surface overrides. */
export interface ResolvedScreenshotViewports {
	/** Repository mobile viewport, or `null` when mobile capture is disabled repository-wide. */
	readonly mobile: ScreenshotViewport | null;
	/** Per-surface resolved mobile viewports; `null` disables mobile capture for that surface. */
	readonly surfaces: Readonly<Record<string, ScreenshotViewport | null>>;
}

/** The named default mobile viewport: 390x844 CSS pixels, portrait. */
export declare const DEFAULT_MOBILE_SCREENSHOT_VIEWPORT: ScreenshotViewport;

/**
 * Resolve a screenshots `viewports` declaration into the exact viewports a
 * capture run must produce, failing closed on any malformed dimension.
 *
 * @param declared The declaration's `viewports` value, or undefined for the default.
 * @param label Configuration label used in error messages.
 * @returns Repository mobile viewport plus resolved per-surface overrides.
 */
export declare function resolveScreenshotViewports(declared: unknown, label?: string): ResolvedScreenshotViewports;

/**
 * The mobile viewport one surface must be captured at, after overrides.
 *
 * @param resolved Output of {@link resolveScreenshotViewports}.
 * @param surface Surface id.
 * @returns Named viewport, or `null` when mobile capture is disabled for this surface.
 */
export declare function mobileViewportForSurface(
	resolved: ResolvedScreenshotViewports,
	surface: string,
): ScreenshotViewport | null;

/**
 * Serialize resolved viewports as the `DF_SCREENSHOT_VIEWPORTS` environment value.
 *
 * @param resolved Output of {@link resolveScreenshotViewports}.
 * @returns Compact JSON with sorted surface keys.
 */
export declare function screenshotViewportsEnv(resolved: ResolvedScreenshotViewports): string;

/**
 * Parse and re-validate a `DF_SCREENSHOT_VIEWPORTS` environment value.
 *
 * @param text Environment value written by {@link screenshotViewportsEnv}.
 * @returns The resolved viewports, validated by the same canonical resolver.
 */
export declare function parseScreenshotViewportsEnv(text: string): ResolvedScreenshotViewports;
