import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyScreenshotLabelOverrides,
	listScreenshotCaptures,
	openCanonicalScreenshotPullRequest,
	parseScreenshotViewports,
	publishScreenshotComment,
	replaceCanonicalScreenshots,
	resolveScreenshotViewport,
	SCREENSHOT_COMMENT_MARKER,
} from "../../../../../packages/github/src/ci/screenshots.ts";

/** Minimal PNG bytes carrying an IHDR chunk with the given pixel dimensions. */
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
		expect(captures[0]?.errors).toEqual(["console error"]);
		expect(await listScreenshotCaptures(join(dir, "missing"))).toEqual([]);
	});

	it("fails closed on non-PNG or unexpected files instead of publishing junk", async () => {
		await expect(listScreenshotCaptures(await captureDir({ "shell.png": "not a png" }))).rejects.toThrow(/not PNG/);
		await expect(listScreenshotCaptures(await captureDir({ "notes.txt": "hi" }))).rejects.toThrow(
			/one <surface>\.png per surface/,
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
			viewport: "default",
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

describe("screenshot viewports", () => {
	it("defaults to desktop plus mobile and resolves per-surface overrides", () => {
		expect(parseScreenshotViewports(undefined)).toEqual({
			default: { width: 1600, height: 1000 },
			mobile: { width: 390, height: 844 },
		});
		const viewports = parseScreenshotViewports({
			mobile: { width: 430, height: 932 },
			surfaces: { shell: { mobile: { width: 360, height: 800 } }, settings: { mobile: false } },
		});
		expect(resolveScreenshotViewport(viewports, "explorer", "mobile")).toEqual({ width: 430, height: 932 });
		expect(resolveScreenshotViewport(viewports, "shell", "mobile")).toEqual({ width: 360, height: 800 });
		expect(resolveScreenshotViewport(viewports, "settings", "mobile")).toBeNull();
		expect(parseScreenshotViewports({ mobile: false }).mobile).toBe(false);
		expect(() => parseScreenshotViewports({ default: false })).toThrow(/cannot be disabled/);
		expect(() => parseScreenshotViewports({ mobile: { width: 0, height: 844 } })).toThrow(/between 1 and 10000/);
		expect(() => parseScreenshotViewports({ mobile: { width: 390, height: 844, scale: 2 } })).toThrow(/unknown fields/);
	});

	it("validates exact PNG dimensions per viewport and fails closed on mismatch", async () => {
		const viewports = parseScreenshotViewports({
			surfaces: { shell: { mobile: { width: 430, height: 932 } } },
		});
		const dir = await captureDir({
			"shell.png": png(1600, 1000),
			"shell@mobile.png": png(430, 932),
			"explorer@mobile.png": png(390, 844),
		});
		const captures = await listScreenshotCaptures(dir, viewports);
		expect(captures.map((c) => `${c.file} ${c.width}x${c.height}`)).toEqual([
			"explorer@mobile.png 390x844",
			"shell.png 1600x1000",
			"shell@mobile.png 430x932",
		]);
		// Desktop-sized bytes under a mobile name, an unconfigured viewport, and
		// a disabled viewport all fail closed instead of publishing evidence.
		await expect(
			listScreenshotCaptures(await captureDir({ "shell@mobile.png": png(1600, 1000) }), viewports),
		).rejects.toThrow(/is 1600x1000; viewport "mobile" .* configured 430x932/);
		await expect(
			listScreenshotCaptures(await captureDir({ "shell@tablet.png": png(820, 1180) }), viewports),
		).rejects.toThrow(/not configured/);
		await expect(
			listScreenshotCaptures(
				await captureDir({ "shell@mobile.png": png(390, 844) }),
				parseScreenshotViewports({ mobile: false }),
			),
		).rejects.toThrow(/not configured/);
	});

	it("applies per-PR label overrides and rejects malformed ones", () => {
		const viewports = applyScreenshotLabelOverrides(parseScreenshotViewports(undefined), [
			"enhancement",
			"screenshots:mobile=430x932",
			"screenshots:shell@mobile=360x800",
			"screenshots:settings@mobile=off",
		]);
		expect(resolveScreenshotViewport(viewports, "explorer", "mobile")).toEqual({ width: 430, height: 932 });
		expect(resolveScreenshotViewport(viewports, "shell", "mobile")).toEqual({ width: 360, height: 800 });
		expect(resolveScreenshotViewport(viewports, "settings", "mobile")).toBeNull();
		expect(() => applyScreenshotLabelOverrides(viewports, ["screenshots:mobile=big"])).toThrow(
			/not a screenshot viewport override/,
		);
		expect(() => applyScreenshotLabelOverrides(viewports, ["screenshots:default=off"])).toThrow(
			/cannot disable the default/,
		);
	});
});
