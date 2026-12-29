#!/usr/bin/env bun
/** Validate portable plugin layout and byte-identical skill copies. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const manifest = JSON.parse(readFileSync(join(root, "packages/agentic-specs/plugin.json"), "utf8"));
const market = JSON.parse(readFileSync(join(root, ".agents/plugins/marketplace.json"), "utf8"));
if (manifest.$schema !== "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json") throw new Error("bad schema");
if (manifest.name !== "agentic-specs") throw new Error("bad name");
if (!market.plugins.some((x: { name: string }) => x.name === "agentic-specs")) throw new Error("not in marketplace");
for (const [name, template] of [
	["agentic-plan", "PLAN_TEMPLATE.md"],
	["product-prd", "PRD_TEMPLATE.md"],
] as const) {
	for (const suffix of ["SKILL.md", `references/${template}`]) {
		const left = readFileSync(join(root, ".agents/skills", name, suffix));
		const right = readFileSync(join(root, "packages/agentic-specs/skills", name, suffix));
		if (!left.equals(right)) throw new Error(`skill drift: ${name}/${suffix}`);
	}
	const contents = readFileSync(join(root, ".agents/skills", name, "SKILL.md"), "utf8");
	if (!contents.startsWith("---\n")) throw new Error(`missing frontmatter: ${name}`);
	if (!new RegExp(`^name: ${name}$`, "m").test(contents)) throw new Error(`bad skill name: ${name}`);
	if (!/^description: .+/m.test(contents)) throw new Error(`missing description: ${name}`);
}
console.log("PASS: agentic-specs plugin, marketplace and skill copies");
