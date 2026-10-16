import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { detectRepositoryEvidence } from "../../../../packages/core/src/repository-evidence.ts";
import { reconcileNativeConfigs, type NativeConfigStatus } from "../../../harness/src/ci/native-config.ts";
import {
	renderWorkflowTemplate,
	STANDARD_WORKFLOW_TEMPLATES,
	type TemplateContext,
	verifyWorkflowHash,
} from "./templates.ts";

interface InstallOptions {
	dryRun?: boolean;
	force?: boolean;
	templates?: readonly string[];
}
interface InstallReport {
	nativeConfigs?: NativeConfigStatus[];
	installed: string[];
	skippedModified: string[];
	skippedUnmanaged: string[];
	dryRun: boolean;
}
interface UpdateOptions {
	dryRun?: boolean;
	force?: boolean;
	templates?: readonly string[];
}
interface UpdateReport {
	nativeConfigs?: NativeConfigStatus[];
	updated: string[];
	upToDate: string[];
	skippedModified: string[];
	skippedUnmanaged: string[];
	missing: string[];
	dryRun: boolean;
}
interface WorkflowDriftItem {
	file: string;
	status: "in_sync" | "outdated" | "modified" | "unmanaged" | "missing";
	details?: string;
}

async function resolveTemplateContext(repoDir: string): Promise<TemplateContext> {
	const evidence = await detectRepositoryEvidence(repoDir);
	const upstream = evidence.repoDf.upstream;
	return {
		...(upstream?.repo ? { pipeline_repo: upstream.repo } : {}),
		...(upstream?.ref ? { pipeline_ref: upstream.ref } : {}),
		default_branch: evidence.repoDf.identity?.default_branch ?? "main",
	};
}

export async function checkWorkflowsDrift(
	repoDir = process.cwd(),
	templates = STANDARD_WORKFLOW_TEMPLATES,
): Promise<WorkflowDriftItem[]> {
	const context = await resolveTemplateContext(repoDir);
	const workflowsDir = join(repoDir, ".github", "workflows");
	const results: WorkflowDriftItem[] = [];

	for (const template of templates) {
		const filePath = join(workflowsDir, template);
		let content: string;
		try {
			content = await readFile(filePath, "utf-8");
		} catch {
			results.push({ file: template, status: "missing", details: "File does not exist" });
			continue;
		}

		const verification = verifyWorkflowHash(content);
		if (verification.status === "unmanaged") {
			results.push({ file: template, status: "unmanaged", details: "No managed-by header found" });
			continue;
		}

		if (verification.status === "modified") {
			results.push({
				file: template,
				status: "modified",
				details: `Hash mismatch (user edited): header=${verification.expectedHash?.slice(0, 8)} computed=${verification.computedHash?.slice(0, 8)}`,
			});
			continue;
		}

		const freshlyRendered = renderWorkflowTemplate(template, context);
		if (freshlyRendered.trim() === content.trim()) {
			results.push({ file: template, status: "in_sync" });
		} else {
			results.push({ file: template, status: "outdated", details: "Upstream template or config ref updated" });
		}
	}

	for (const item of await reconcileNativeConfigs(repoDir)) {
		results.push({ file: item.file, status: item.state, details: item.message });
	}
	return results;
}

export async function installWorkflows(repoDir = process.cwd(), options: InstallOptions = {}): Promise<InstallReport> {
	const dryRun = options.dryRun === true;
	const nativeConfigs = await reconcileNativeConfigs(repoDir, !dryRun);
	if (!dryRun) {
		const conflicts = nativeConfigs.filter((item) => item.state !== "in_sync");
		if (conflicts.length > 0)
			throw new Error(
				"Cannot overwrite user-owned native configuration: " + conflicts.map((item) => item.file).join(", "),
			);
	}
	const force = options.force === true;
	const templates = options.templates ?? STANDARD_WORKFLOW_TEMPLATES;
	const context = await resolveTemplateContext(repoDir);
	const workflowsDir = join(repoDir, ".github", "workflows");

	const installed: string[] = [];
	const skippedModified: string[] = [];
	const skippedUnmanaged: string[] = [];

	for (const template of templates) {
		const filePath = join(workflowsDir, template);
		let existingContent: string | null = null;
		try {
			existingContent = await readFile(filePath, "utf-8");
		} catch {
			// file does not exist
		}

		if (existingContent !== null && !force) {
			const verification = verifyWorkflowHash(existingContent);
			if (verification.status === "unmanaged") {
				skippedUnmanaged.push(template);
				continue;
			}
			if (verification.status === "modified") {
				skippedModified.push(template);
				continue;
			}
		}

		const rendered = renderWorkflowTemplate(template, context);
		if (!dryRun) {
			await mkdir(workflowsDir, { recursive: true });
			await writeFile(filePath, rendered, "utf-8");
		}
		installed.push(template);
	}

	return {
		...(nativeConfigs.length > 0 ? { nativeConfigs } : {}),
		installed: [...installed],
		skippedModified: [...skippedModified],
		skippedUnmanaged: [...skippedUnmanaged],
		dryRun,
	};
}

export async function updateWorkflows(repoDir = process.cwd(), options: UpdateOptions = {}): Promise<UpdateReport> {
	const dryRun = options.dryRun === true;
	const nativeConfigs = await reconcileNativeConfigs(repoDir, !dryRun);
	if (!dryRun) {
		const conflicts = nativeConfigs.filter((item) => item.state !== "in_sync");
		if (conflicts.length > 0)
			throw new Error(
				"Cannot overwrite user-owned native configuration: " + conflicts.map((item) => item.file).join(", "),
			);
	}
	const force = options.force === true;
	const templates = options.templates ?? STANDARD_WORKFLOW_TEMPLATES;
	const context = await resolveTemplateContext(repoDir);
	const workflowsDir = join(repoDir, ".github", "workflows");

	const updated: string[] = [];
	const upToDate: string[] = [];
	const skippedModified: string[] = [];
	const skippedUnmanaged: string[] = [];
	const missing: string[] = [];

	for (const template of templates) {
		const filePath = join(workflowsDir, template);
		let existingContent: string;
		try {
			existingContent = await readFile(filePath, "utf-8");
		} catch {
			missing.push(template);
			continue;
		}

		const verification = verifyWorkflowHash(existingContent);
		if (verification.status === "unmanaged" && !force) {
			skippedUnmanaged.push(template);
			continue;
		}
		if (verification.status === "modified" && !force) {
			skippedModified.push(template);
			continue;
		}

		const rendered = renderWorkflowTemplate(template, context);
		if (rendered.trim() === existingContent.trim()) {
			upToDate.push(template);
			continue;
		}

		if (!dryRun) {
			await mkdir(workflowsDir, { recursive: true });
			await writeFile(filePath, rendered, "utf-8");
		}
		updated.push(template);
	}

	return {
		...(nativeConfigs.length > 0 ? { nativeConfigs } : {}),
		updated,
		upToDate,
		skippedModified,
		skippedUnmanaged,
		missing,
		dryRun,
	};
}
