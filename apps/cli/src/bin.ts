#!/usr/bin/env node
import { redactErrorMessage } from "../../../packages/harness/src/redaction.ts";
import { exitCodeFor, main } from "./cli.ts";

main().catch((error: unknown) => {
	const message = redactErrorMessage(error);
	const exitCode = exitCodeFor(error);
	if (process.argv.includes("--json")) console.log(JSON.stringify({ type: "error", message, exitCode }));
	console.error(message);
	process.exitCode = exitCode;
});
