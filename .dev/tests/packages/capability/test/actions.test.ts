import { describe, expect, it } from "bun:test";
import {
	declaredChecksFromEnvironment,
	qualityActionsForKind,
	requiredChecksForDetectedQuality,
} from "../../../../../packages/capability/src/actions.ts";

const matrix = [
	{
		id: "node:.:test",
		packageId: "node:.",
		kind: "test",
		command: "bun test",
		cwd: ".",
		ecosystem: "node",
		packageManager: "bun",
	},
	{
		id: "node:.:lint",
		packageId: "node:.",
		kind: "lint",
		command: "biome lint .",
		cwd: ".",
		ecosystem: "node",
		packageManager: "bun",
	},
] as const;

describe("quality kind filter", () => {
	it("selects exactly the rows of one kind", () => {
		expect(qualityActionsForKind(matrix, "test").map((entry) => entry.id)).toEqual(["node:.:test"]);
		expect(qualityActionsForKind(matrix, "lint").map((entry) => entry.id)).toEqual(["node:.:lint"]);
	});

	it("fails closed when a kind has no executable rows", () => {
		expect(() => qualityActionsForKind(matrix, "typecheck")).toThrow(/vacuous green typecheck check/);
		expect(() => qualityActionsForKind([], "format_check")).toThrow(/vacuous green format_check check/);
	});
});

describe("declared checks", () => {
	it("parses the canonical checks block keyed by exact name", () => {
		const checks = declaredChecksFromEnvironment({
			checks: {
				Verify: { command: "bun verify", quality_kinds: ["test"] },
				"Dead code": { command: "bun run dead-code" },
				"Up to date with base": { type: "up_to_date", required_checkboxes: ["Contract complete"] },
			},
		});
		expect(checks.map((check) => check.name)).toEqual(["Verify", "Dead code", "Up to date with base"]);
		expect(checks[0]?.qualityKinds).toEqual(["test"]);
		expect(checks[2]?.type).toBe("up_to_date");
	});

	it("fails closed on reserved names, non-test claims and double claims", () => {
		expect(() => declaredChecksFromEnvironment({ checks: { Typecheck: { command: "x" } } })).toThrow(/redeclare/);
		expect(() => declaredChecksFromEnvironment({ checks: { Verify: { quality_kinds: ["lint"] } } })).toThrow(
			/may only claim "test"/,
		);
		expect(() =>
			declaredChecksFromEnvironment({
				checks: { Verify: { quality_kinds: ["test"] }, Smoke: { quality_kinds: ["test"] } },
			}),
		).toThrow(/both claim/);
	});
});

describe("required checks for detected quality", () => {
	it("returns the names the flattened bridge jobs actually report", () => {
		const declared = declaredChecksFromEnvironment({
			checks: {
				Verify: { command: "bun verify", quality_kinds: ["test"] },
				"Dead code": { command: "bun run dead-code" },
				"Up to date with base": { type: "up_to_date" },
			},
		});
		const checks = requiredChecksForDetectedQuality({ packages: [], gaps: [], notApplicable: [] }, declared);
		expect(checks.map((check) => check.name).sort()).toEqual(
			["Dead code", "Format", "Lint", "Typecheck", "Up to date with base", "Verify"].sort(),
		);
		expect(checks.every((check) => check.workflow === "darkfactory.yml")).toBe(true);
	});

	it("never requires the screenshots evidence check", () => {
		const declared = declaredChecksFromEnvironment({
			checks: { "UI screenshots": { type: "screenshots", command: "capture", canonical_issue: 1012 } },
		});
		expect(declared[0]?.type).toBe("screenshots");
		const checks = requiredChecksForDetectedQuality({ packages: [], gaps: [], notApplicable: [] }, declared);
		expect(checks.map((check) => check.name)).toEqual(["Typecheck", "Lint", "Format", "Test"]);
		expect(() =>
			declaredChecksFromEnvironment({
				checks: { "UI screenshots": { type: "screenshots", command: "x", quality_kinds: ["test"] } },
			}),
		).toThrow(/cannot claim quality kinds/);
		expect(() =>
			declaredChecksFromEnvironment({ checks: { Verify: { command: "x", viewports: { mobile: false } } } }),
		).toThrow(/viewports belongs to a screenshots check/);
	});

	it("reports Test when no declared check claims the test kind", () => {
		const checks = requiredChecksForDetectedQuality({ packages: [], gaps: [], notApplicable: [] });
		expect(checks.map((check) => check.name)).toEqual(["Typecheck", "Lint", "Format", "Test"]);
	});
});
