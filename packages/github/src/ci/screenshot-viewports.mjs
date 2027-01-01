/**
 * Canonical screenshot viewport definition.
 *
 * This module is the one place screenshot dimensions are defined. The bridge
 * generator (`.dev/scripts/fleet-control.mjs`, plain Node), the `df ci
 * screenshots` publisher (TypeScript, via the sibling declaration file), the
 * capture-command environment, and the install guide all derive from the
 * resolver here; nothing else restates the default or the override rules.
 *
 * A screenshots check declaration may carry one `viewports` object:
 *
 * ```json
 * "viewports": {
 *   "mobile": { "width": 430, "height": 932 },
 *   "surfaces": {
 *     "shell": { "width": 412, "height": 915 },
 *     "explorer": false
 *   }
 * }
 * ```
 *
 * `mobile` overrides the default mobile dimension for the whole repository
 * (`false` disables mobile capture repository-wide); `surfaces` overrides it
 * per surface (`false` disables mobile capture for that surface only). A
 * partial dimension merges over the dimension it overrides. With no
 * declaration at all, every captured surface is also captured at the default
 * mobile dimension.
 */

/** The named default mobile viewport: 390x844 CSS pixels, portrait. */
export const DEFAULT_MOBILE_SCREENSHOT_VIEWPORT = Object.freeze({
	name: "mobile",
	width: 390,
	height: 844,
});

const SURFACE_NAME = /^[a-z0-9][a-z0-9-]*$/u;

function checkObject(value, label) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " must be an object");
	return value;
}

function checkFields(value, allowed, label) {
	for (const field of Object.keys(value)) {
		if (field.startsWith("$")) continue;
		if (!allowed.includes(field)) throw new Error(label + " has unknown field " + JSON.stringify(field));
	}
}

/**
 * Resolve one declared mobile dimension over its base dimension.
 *
 * `undefined` inherits the base, `false`/`null` disables mobile capture, and
 * an object overrides `width` and/or `height`. The result is always a named
 * viewport or `null`, never a partially declared dimension.
 */
function resolveMobileDimension(declared, base, label) {
	if (declared === undefined) return base;
	if (declared === false || declared === null) return null;
	const entry = checkObject(declared, label);
	checkFields(entry, ["name", "width", "height"], label);
	if (entry.name !== undefined && entry.name !== "mobile")
		throw new Error(label + '.name must be "mobile"; the mobile viewport is the only named viewport');
	const width = entry.width ?? base?.width;
	const height = entry.height ?? base?.height;
	if (!Number.isInteger(width) || width < 240 || width > 1200)
		throw new Error(label + ".width must be an integer between 240 and 1200");
	if (!Number.isInteger(height) || height < 320 || height > 2000)
		throw new Error(label + ".height must be an integer between 320 and 2000");
	if (width >= height)
		throw new Error(label + " must be portrait (width < height); it is the mobile dimension");
	return Object.freeze({ name: "mobile", width, height });
}

/**
 * Resolve a screenshots `viewports` declaration into the exact viewports a
 * capture run must produce.
 *
 * The resolved form is itself a valid declaration (resolving it again is a
 * no-op), which is what lets the generator hand it to the capture command and
 * the publisher through one environment variable without a second format.
 *
 * @param {unknown} declared The declaration's `viewports` value, or undefined.
 * @param {string} [label] Configuration label used in error messages.
 * @returns {{ mobile: object|null, surfaces: Record<string, object|null> }}
 *   Repository mobile viewport (or `null` when disabled) plus the resolved
 *   per-surface overrides, keyed by surface id.
 */
export function resolveScreenshotViewports(declared, label = "viewports") {
	if (declared === undefined || declared === null)
		return Object.freeze({ mobile: DEFAULT_MOBILE_SCREENSHOT_VIEWPORT, surfaces: Object.freeze({}) });
	const entry = checkObject(declared, label);
	checkFields(entry, ["mobile", "surfaces"], label);
	const mobile = resolveMobileDimension(entry.mobile, DEFAULT_MOBILE_SCREENSHOT_VIEWPORT, label + ".mobile");
	const surfaces = {};
	if (entry.surfaces !== undefined) {
		const declaredSurfaces = checkObject(entry.surfaces, label + ".surfaces");
		for (const surface of Object.keys(declaredSurfaces).sort()) {
			if (!SURFACE_NAME.test(surface) || surface.endsWith("-mobile"))
				throw new Error(
					label +
						".surfaces names invalid surface " +
						JSON.stringify(surface) +
						'; surface ids are lowercase and must not end in "-mobile" (reserved for the mobile capture file)',
				);
			surfaces[surface] = resolveMobileDimension(
				declaredSurfaces[surface],
				mobile,
				label + ".surfaces." + surface,
			);
		}
	}
	return Object.freeze({ mobile, surfaces: Object.freeze(surfaces) });
}

/**
 * The mobile viewport one surface must be captured at, after overrides.
 *
 * @param {{ mobile: object|null, surfaces: Record<string, object|null> }} resolved
 *   Output of {@link resolveScreenshotViewports}.
 * @param {string} surface Surface id.
 * @returns {object|null} Named viewport, or `null` when mobile capture is
 *   disabled for this surface.
 */
export function mobileViewportForSurface(resolved, surface) {
	return Object.hasOwn(resolved.surfaces, surface) ? resolved.surfaces[surface] : resolved.mobile;
}

/**
 * Serialize resolved viewports for the capture command and publisher.
 *
 * This JSON is the single environment projection of the canonical
 * definition: `DF_SCREENSHOT_VIEWPORTS` in every screenshots job.
 *
 * @param {{ mobile: object|null, surfaces: Record<string, object|null> }} resolved
 *   Output of {@link resolveScreenshotViewports}.
 * @returns {string} Compact JSON with sorted surface keys.
 */
export function screenshotViewportsEnv(resolved) {
	const surfaces = {};
	for (const surface of Object.keys(resolved.surfaces).sort()) surfaces[surface] = resolved.surfaces[surface];
	return JSON.stringify({ mobile: resolved.mobile, surfaces });
}

/**
 * Parse and re-validate a `DF_SCREENSHOT_VIEWPORTS` environment value.
 *
 * @param {string} text Environment value written by {@link screenshotViewportsEnv}.
 * @returns {{ mobile: object|null, surfaces: Record<string, object|null> }}
 *   The resolved viewports, validated by the same canonical resolver.
 */
export function parseScreenshotViewportsEnv(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("DF_SCREENSHOT_VIEWPORTS is not valid JSON");
	}
	return resolveScreenshotViewports(parsed, "DF_SCREENSHOT_VIEWPORTS");
}
