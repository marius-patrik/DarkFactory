import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..", "..");
const files: string[] = [];
function collect(directory: string): void {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) collect(path);
		else if (entry.isFile() && /(?:\.test|\.spec|_test|_spec)\.(?:js|jsx|ts|tsx|mjs|cjs)$/u.test(entry.name))
			files.push(`./${relative(root, path).replaceAll("\\", "/")}`);
	}
}
for (const area of ["packages", "apps", ".dev"]) {
	const directory = join(root, area);
	if (existsSync(directory)) collect(directory);
}
files.sort();
if (files.length === 0) throw new Error("No runnable tests found in colocated test directories");
console.log(`Running ${files.length} colocated test files`);
const proc = Bun.spawn([process.execPath, "test", "--timeout=30000", ...files], {
	cwd: root,
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
});
process.exit(await proc.exited);
