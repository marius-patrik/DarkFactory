import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCiCli } from "../../../../../apps/cli/src/ci.ts";
import { GitHubClient } from "../../../../../packages/github/src/client.ts";
import { GitHubRepository } from "../../../../../packages/github/src/repository.ts";
import { json, scripted } from "../../../packages/harness/test/github/helpers.ts";

describe("df ci CLI commands", () => {
	it("never treats invalid subcommands or run identities as successful help", async () => {
		const errors: string[] = [];
		const log: string[] = [];
		const context = { log: (line: string) => log.push(line), error: (line: string) => errors.push(line) };
		expect(await runCiCli(["unsupported"], context)).toBe(2);
		expect(await runCiCli(["logs", "nan"], context)).toBe(2);
		expect(await runCiCli(["rerun", "0"], context)).toBe(2);
		expect(await runCiCli(["rerun", "9007199254740992"], context)).toBe(2);
		expect(errors.join("\n")).toContain("Unknown df ci command");
		expect(errors.join("\n")).toContain("positive integer");
		expect(log).toEqual([]);
	});

	it("advertises the native configuration command exposed by the CLI", async () => {
		const lines: string[] = [];
		const exit = await runCiCli(["help"], { log: (line) => lines.push(line) });
		expect(exit).toBe(0);
		expect(lines.join("\\n")).toContain("df ci native-config [--repo <path>] [--write]");
	});
	it("executes install and offline doctor without ci.json", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-cli-"));
		try {
			const installOutput: string[] = [];
			await runCiCli(["install", "--repo", temp], { log: (line) => installOutput.push(line) });
			expect(installOutput.join("\n")).toContain("Installed");

			const doctorOutput: string[] = [];
			const code = await runCiCli(["doctor", "--repo", temp, "--offline"], {
				log: (line) => doctorOutput.push(line),
			});
			expect(code).toBe(1);
			expect(doctorOutput.join("\n")).toContain("Repository:");
			expect(doctorOutput.join("\n")).not.toContain("Config:");
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("rejects a green matrix when no executable actions are detected", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-empty-"));
		try {
			const output: string[] = [];
			const errors: string[] = [];
			const code = await runCiCli(["matrix", "--repo", temp], {
				log: (line) => output.push(line),
				error: (line) => errors.push(line),
			});
			expect(code).toBe(1);
			expect(JSON.parse(output.join("\\n")).matrix).toEqual([]);
			expect(errors.join("\\n")).toContain("No executable quality actions");
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("rejects incomplete required action coverage even with executable rows", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-gaps-"));
		try {
			await writeFile(join(temp, "package.json"), JSON.stringify({ name: "consumer" }));
			const output: string[] = [];
			const errors: string[] = [];
			const code = await runCiCli(["matrix", "--repo", temp], {
				log: (line) => output.push(line),
				error: (line) => errors.push(line),
			});
			const matrix = JSON.parse(output.join("\\n"));
			expect(matrix.matrix.length).toBeGreaterThan(0);
			expect(matrix.gaps.some((gap: { kind: string }) => gap.kind === "test")).toBe(true);
			expect(code).toBe(1);
			expect(errors.join("\\n")).toContain("Uncovered required quality actions");
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("accepts executable quality coverage when mandatory package actions are present", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-covered-"));
		try {
			await writeFile(join(temp, "package.json"), JSON.stringify({ name: "consumer", scripts: { test: "bun test" } }));
			const errors: string[] = [];
			const code = await runCiCli(["matrix", "--repo", temp], {
				log: () => {},
				error: (line) => errors.push(line),
			});
			expect(code).toBe(0);
			expect(errors).toEqual([]);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("refuses to execute green direct quality when coverage is empty or incomplete", async () => {
		for (const incomplete of [false, true]) {
			const temp = await mkdtemp(join(tmpdir(), incomplete ? "df-quality-gaps-" : "df-quality-empty-"));
			try {
				if (incomplete) await writeFile(join(temp, "package.json"), JSON.stringify({ name: "consumer" }));
				const errors: string[] = [];
				const output: string[] = [];
				const code = await runCiCli(["quality", "--repo", temp, "--json"], {
					log: (line) => output.push(line),
					error: (line) => errors.push(line),
				});
				expect(code).toBe(1);
				expect(output).toHaveLength(1);
				const details = JSON.parse(output[0]!);
				expect(details.executions).toEqual([]);
				expect(details.error).toContain(
					incomplete ? "Uncovered required quality actions" : "No executable quality actions",
				);
				expect(errors.join("\n")).toContain(
					incomplete ? "Uncovered required quality actions" : "No executable quality actions",
				);
			} finally {
				await rm(temp, { recursive: true, force: true });
			}
		}
	});

	it("refuses green status and branch protection when required quality coverage is absent", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-uncovered-status-"));
		try {
			const { fetch } = scripted([]);
			const repo = new GitHubRepository(new GitHubClient({ token: "test", fetch }), "owner", "repo");
			for (const command of ["status", "protect"]) {
				const errors: string[] = [];
				const exitCode = await runCiCli([command, "--repo", temp, "--verify"], {
					repo,
					log: () => undefined,
					error: (message) => errors.push(message),
				});
				expect(exitCode).toBe(1);
				expect(errors.join("\n")).toContain("No executable quality actions");
			}
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("exits nonzero for pending checks instead of returning a false success", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-pending-status-"));
		try {
			await writeFile(join(temp, "package.json"), JSON.stringify({ name: "consumer", scripts: { test: "bun test" } }));
			const { fetch } = scripted([
				json({ check_runs: [{ name: "Typecheck", status: "in_progress", conclusion: null }] }),
				json({ statuses: [] }),
			]);
			const repo = new GitHubRepository(new GitHubClient({ token: "test", fetch }), "owner", "repo");
			const output: string[] = [];
			const exit = await runCiCli(["status", "--repo", temp, "--ref", "HEAD", "--json"], {
				repo,
				log: (line) => output.push(line),
			});
			expect(exit).toBe(1);
			expect(JSON.parse(output.join("")).state).toBe("pending");
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("checks the immutable SHA of an exact PR rather than its mutable branch name", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-pr-status-"));
		try {
			await writeFile(join(temp, "package.json"), JSON.stringify({ name: "consumer", scripts: { test: "bun test" } }));
			const sha = "a".repeat(40);
			const { fetch } = scripted([
				json({ head: { ref: "mutable-branch", sha } }),
				json({
					check_runs: ["Typecheck", "Lint", "Format", "Test"].map((name) => ({
						name,
						status: "completed",
						conclusion: "success",
					})),
				}),
				json({ statuses: [] }),
			]);
			const repo = new GitHubRepository(new GitHubClient({ token: "test", fetch }), "owner", "repo");
			const output: string[] = [];
			const exit = await runCiCli(["status", "--repo", temp, "--pr", "77", "--json"], {
				repo,
				log: (line) => output.push(line),
			});
			expect(exit).toBe(0);
			expect(JSON.parse(output.join("")).ref).toBe(sha);
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("executes status with detector-derived required checks", async () => {
		const temp = await mkdtemp(join(tmpdir(), "df-ci-cli-"));
		try {
			await writeFile(join(temp, "package.json"), JSON.stringify({ name: "consumer", scripts: { test: "bun test" } }));
			const { fetch } = scripted([
				json({
					check_runs: ["Typecheck", "Lint", "Format", "Test"].map((name) => ({
						name,
						status: "completed",
						conclusion: "success",
					})),
				}),
				json({ statuses: [] }),
			]);
			const repo = new GitHubRepository(new GitHubClient({ token: "test", fetch }), "owner", "repo");
			const output: string[] = [];
			await runCiCli(["status", "--repo", temp, "--ref", "darkfactory", "--json"], {
				repo,
				log: (line) => output.push(line),
			});
			expect(JSON.parse(output.join("")).state).toBe("green");
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});

	it("rejects an unknown quality kind and fails closed with no actions", async () => {
		const errors: string[] = [];
		const context = { log: () => undefined, error: (line: string) => errors.push(line) };
		expect(await runCiCli(["quality", "--kind", "smoke"], context)).toBe(2);
		expect(errors.join("\n")).toContain("--kind must be one of");
		const temp = await mkdtemp(join(tmpdir(), "df-ci-kind-empty-"));
		try {
			const kindErrors: string[] = [];
			const code = await runCiCli(["quality", "--repo", temp, "--kind", "typecheck", "--json"], {
				log: () => undefined,
				error: (line) => kindErrors.push(line),
			});
			expect(code).toBe(1);
			expect(kindErrors.join("\n")).toContain("No executable quality actions");
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	});
});
