import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MOBILE_SCREENSHOT_VIEWPORT,
	listScreenshotCaptures,
	mobileViewportForSurface,
	openCanonicalScreenshotPullRequest,
	parseScreenshotViewportsEnv,
	publishScreenshotComment,
	replaceCanonicalScreenshots,
	resolveScreenshotViewports,
	SCREENSHOT_COMMENT_MARKER,
	screenshotViewportsEnv,
	validateScreenshotViewports,
} from "../../../../../packages/github/src/ci/screenshots.ts";

/** Minimal PNG bytes carrying a real IHDR dimension, as a capture command writes. */
function png(width: number, height: number): Buffer<ArrayBuffer> {
	const bytes = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
	bytes.writeUInt32BE(13, 8);
	bytes.write("IHDR", 12, "ascii");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return bytes;
}

const PNG = png(1600, 1000);

async function captureDir(files: Record<string, Buffer | string>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "df-screenshots-"));
	for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
	return dir;
}

describe("screenshot captures", () => {
	it("lists one PNG per surface with manifest errors, empty when nothing captured", async () => {
		const dir = await captureDir({
			"shell.png": PNG,
			"explorer.png": PNG,
			"manifest.json": JSON.stringify({
				surfaces: [{ id: "explorer", file: "explorer.png", errors: ["console error"] }],
			}),
		});
		const captures = await listScreenshotCaptures(dir);
		expect(captures.map((capture) => capture.surface)).toEqual(["explorer", "shell"]);
		expect(captures.map((capture) => [capture.viewport, capture.width, capture.height])).toEqual([
			["desktop", 1600, 1000],
			["desktop", 1600, 1000],
		]);
		expect(captures[0]?.errors).toEqual(["console error"]);
		expect(await listScreenshotCaptures(join(dir, "missing"))).toEqual([]);
	});

	it("fails closed on non-PNG or unexpected files instead of publishing junk", async () => {
		await expect(listScreenshotCaptures(await captureDir({ "shell.png": "not a png" }))).rejects.toThrow(/not PNG/);
		await expect(listScreenshotCaptures(await captureDir({ "notes.txt": "hi" }))).rejects.toThrow(
			/one <surface>\.png plus one <surface>-mobile\.png per surface/,
		);
	});
});

describe("screenshot comment publishing", () => {
	it("creates one marker comment, then updates it in place for the next head", async () => {
		const comments: { id: number; body: string }[] = [];
		const store = {
			listComments: async () => comments,
			createComment: async (_pr: number, body: string) => {
				comments.push({ id: 7, body });
				return { id: 7 };
			},
			editComment: async (id: number, body: string) => {
				comments[0] = { id, body };
				return { id };
			},
		};
		const capture = {
			surface: "shell",
			viewport: "desktop" as const,
			file: "shell.png",
			width: 1600,
			height: 1000,
			bytes: PNG.length,
			errors: [],
		};
		const first = await publishScreenshotComment(store, 42, {
			headSha: "a".repeat(40),
			captures: [capture],
			artifactUrl: "https://example.invalid/artifact",
			canonicalDir: ".dev/screenshots",
		});
		expect(first).toEqual({ action: "created", commentId: 7 });
		expect(comments[0]?.body).toContain(SCREENSHOT_COMMENT_MARKER);
		expect(comments[0]?.body).toContain("never commits screenshots to the PR head");
		const second = await publishScreenshotComment(store, 42, {
			headSha: "b".repeat(40),
			captures: [],
		});
		expect(second).toEqual({ action: "updated", commentId: 7 });
		expect(comments).toHaveLength(1);
		expect(comments[0]?.body).toContain("No UI surface was captured");
	});

	it("posts nothing for a non-UI head with no earlier evidence", async () => {
		let created = 0;
		const result = await publishScreenshotComment(
			{
				listComments: async () => [],
				createComment: async () => {
					created += 1;
					return { id: 1 };
				},
				editComment: async () => ({ id: 1 }),
			},
			42,
			{ headSha: "a".repeat(40), captures: [] },
		);
		expect(result.action).toBe("skipped");
		expect(created).toBe(0);
	});
});

describe("canonical screenshot replacement", () => {
	it("replaces captured surfaces in place and leaves the rest canonical", async () => {
		const root = await mkdtemp(join(tmpdir(), "df-canonical-"));
		await mkdir(join(root, ".dev/screenshots"), { recursive: true });
		await writeFile(join(root, ".dev/screenshots/shell.png"), Buffer.from([0]));
		await writeFile(join(root, ".dev/screenshots/explorer.png"), PNG);
		const dir = await captureDir({ "shell.png": PNG, "explorer.png": PNG });
		const changed = await replaceCanonicalScreenshots({ repoRoot: root, dir, canonicalDir: ".dev/screenshots" });
		expect(changed).toEqual([".dev/screenshots/shell.png"]);
		expect(await readFile(join(root, ".dev/screenshots/shell.png"))).toEqual(PNG);
		// Idempotent: the same captures replace nothing a second time.
		expect(await replaceCanonicalScreenshots({ repoRoot: root, dir, canonicalDir: ".dev/screenshots" })).toEqual([]);
		await expect(replaceCanonicalScreenshots({ repoRoot: root, dir, canonicalDir: "../outside" })).rejects.toThrow(
			/relative repository path/,
		);
	});

	it("refuses pull-request events and opens a dedicated PR on landing", async () => {
		const root = await mkdtemp(join(tmpdir(), "df-canonical-pr-"));
		const dir = await captureDir({ "shell.png": PNG });
		const commands: string[][] = [];
		const created: unknown[] = [];
		const options = {
			repoRoot: root,
			dir,
			canonicalDir: ".dev/screenshots",
			base: "dev",
			issue: 1012,
			headSha: "c".repeat(40),
			store: {
				listPullRequests: async () => [],
				createPullRequest: async (input: unknown) => {
					created.push(input);
					return { number: 99 };
				},
				updatePullRequest: async () => ({ number: 99 }),
			},
			run: async (command: readonly string[]) => {
				commands.push([...command]);
				return { code: 0, stdout: "", stderr: "" };
			},
		};
		await expect(openCanonicalScreenshotPullRequest({ ...options, eventName: "pull_request" })).rejects.toThrow(
			/never on "pull_request"/,
		);
		const result = await openCanonicalScreenshotPullRequest({ ...options, eventName: "push" });
		expect(result).toEqual({
			changed: [".dev/screenshots/shell.png"],
			branch: "darkfactory/screenshots-ccccccccc",
			pullRequest: 99,
		});
		expect(commands.map((command) => command[1])).toEqual(["config", "config", "checkout", "add", "commit", "push"]);
		expect(JSON.stringify(created)).toContain("Advances #1012");
	});
});

describe("mobile screenshot viewport", () => {
	it("resolves the named default mobile dimension with no declaration", () => {
		expect(DEFAULT_MOBILE_SCREENSHOT_VIEWPORT).toEqual({ name: "mobile", width: 390, height: 844 });
		const resolved = resolveScreenshotViewports(undefined);
		expect(mobileViewportForSurface(resolved, "shell")).toEqual({ name: "mobile", width: 390, height: 844 });
		// The environment projection round-trips through the same canonical resolver.
		expect(parseScreenshotViewportsEnv(screenshotViewportsEnv(resolved))).toEqual(resolved);
	});

	it("uses the declared non-default dimensions, per repository and per surface", async () => {
		const resolved = resolveScreenshotViewports({
			mobile: { width: 430, height: 932 },
			surfaces: { shell: { width: 412, height: 915 }, explorer: false },
		});
		expect(mobileViewportForSurface(resolved, "shell")).toEqual({ name: "mobile", width: 412, height: 915 });
		expect(mobileViewportForSurface(resolved, "terminal")).toEqual({ name: "mobile", width: 430, height: 932 });
		expect(mobileViewportForSurface(resolved, "explorer")).toBeNull();
		expect(JSON.parse(screenshotViewportsEnv(resolved))).toEqual({
			mobile: { name: "mobile", width: 430, height: 932 },
			surfaces: { explorer: null, shell: { name: "mobile", width: 412, height: 915 } },
		});
		// Fixture captures at the overridden dimensions validate; the same surface at
		// the default dimension does not, proving the override is the dimension used.
		const dir = await captureDir({
			"shell.png": PNG,
			"shell-mobile.png": png(412, 915),
			"terminal.png": PNG,
			"terminal-mobile.png": png(430, 932),
			"explorer.png": PNG,
		});
		const captures = await listScreenshotCaptures(dir);
		expect(captures.find((capture) => capture.file === "shell-mobile.png")).toMatchObject({
			surface: "shell",
			viewport: "mobile",
			width: 412,
			height: 915,
		});
		expect(() => validateScreenshotViewports(captures, resolved)).not.toThrow();
		const atDefault = await listScreenshotCaptures(
			await captureDir({ "shell.png": PNG, "shell-mobile.png": png(390, 844) }),
		);
		expect(() => validateScreenshotViewports(atDefault, resolved)).toThrow(
			/expected the resolved mobile viewport 412x915/,
		);
	});

	it("fails closed on a missing, disabled or orphan mobile capture and on bad dimensions", async () => {
		const resolved = resolveScreenshotViewports(undefined);
		const missing = await listScreenshotCaptures(await captureDir({ "shell.png": PNG }));
		expect(() => validateScreenshotViewports(missing, resolved)).toThrow(/has no mobile capture/);
		const orphan = await listScreenshotCaptures(await captureDir({ "shell-mobile.png": png(390, 844) }));
		expect(() => validateScreenshotViewports(orphan, resolved)).toThrow(/no desktop capture/);
		const disabled = resolveScreenshotViewports({ surfaces: { shell: false } });
		const present = await listScreenshotCaptures(
			await captureDir({ "shell.png": PNG, "shell-mobile.png": png(390, 844) }),
		);
		expect(() => validateScreenshotViewports(present, disabled)).toThrow(/mobile capture is disabled/);
		expect(() => resolveScreenshotViewports({ mobile: { width: 844, height: 390 } })).toThrow(/portrait/);
		expect(() => resolveScreenshotViewports({ mobile: { width: 100, height: 844 } })).toThrow(/width/);
		expect(() => resolveScreenshotViewports({ tablet: { width: 768, height: 1024 } })).toThrow(/unknown field/);
		expect(() => resolveScreenshotViewports({ surfaces: { "shell-mobile": false } })).toThrow(/invalid surface/);
		expect(resolveScreenshotViewports({ mobile: false }).mobile).toBeNull();
	});
});
