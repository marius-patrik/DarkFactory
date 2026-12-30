import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { DarkFactoryShell } from "../../../../../apps/web/src/index.ts";

// A plain location hook rather than wouter's `memoryLocation`.
//
// `memoryLocation` is store-backed: it reports the path through `useSyncExternalStore`, and React 18's
// `renderToString` refuses a store with no `getServerSnapshot` — the error surfaces inside react-dom's
// server renderer and reads like a React bug. Bumping React would silence it; passing a hook that is
// not store-backed fixes it, because what this package owns is "given a location, render the right
// view", and a fixed pair is exactly that claim. `apps/web` has no server entry and nothing in
// `src` calls `renderToString`, so server-rendering wouter's store is not a capability being tested.
//
// The hook is still the package's own: `DarkFactoryShell` renders its own `Router`, so an outer
// `<Router hook={...}>` is overridden by the inner one handed `hook: undefined` — and wouter's answer
// to an undefined hook is the browser location, which reads a global `location` that does not exist
// while rendering to a string. The `hook` prop is the capability a component library owes its
// embedders, not a test seam.
function renderAt(path: string, repository = "marius-patrik/DarkFactory"): string {
	// Mutable, not `as const`: wouter's `BaseLocationHook` is a mutable tuple, and a readonly
	// one is a type error rather than a location.
	const hook = (): [string, (to: string) => void] => [path, () => undefined];
	return renderToString(<DarkFactoryShell hook={hook} repository={repository} />);
}
test("different live resource routes have distinct product headings", () => {
	const overview = renderAt("/");
	const requests = renderAt("/requests");
	const graph = renderAt("/graph");
	expect(overview).toContain("Authoritative repository identity");
	expect(requests).toContain("Recently updated issues labeled Request");
	expect(graph).toContain("Graph execution");
	expect(requests).not.toContain("DarkFactory operator UI and runtime shell.");
	expect(graph).not.toBe(requests);
});
test("Pages-safe operator navigation exposes hash links and static Docs entry", () => {
	const output = renderAt("/configuration");
	expect(output).toContain('aria-current="page"');
	expect(output).toContain("Live read-only canonical repository configuration file.");
	expect(output).toContain("Skip to main content");
	expect(output).toContain('id="df-main"');
	expect(output).toContain("#/configuration");
	expect(output).toContain("docs/");
});
test("detail links are routable without mutable client-side records", () => {
	const detail = renderAt("/requests/42");
	expect(detail.replaceAll("<!-- -->", "")).toContain("Requests · #42");
	expect(detail).toContain("Loading the authoritative GitHub record");
	expect(detail).toContain('href="#/requests"');
	expect(detail).toContain("Approval, cancellation, retry, and mutation require");
});
test("skip link does not corrupt the hash router", () => {
	const html = renderAt("/requests");
	expect(html).not.toContain('href="#df-main"');
	expect(html).toContain('href="/#/requests"');
	expect(html).toMatch(/tabindex="-1"/iu);
});
test("unknown routes fail closed with recovery navigation", () => {
	const output = renderAt("/unknown");
	expect(output).toContain("Page not found");
	expect(output).toContain("Return to overview");
});
test("unconfigured broker cannot fake authenticated operator actions", () => {
	const output = renderAt("/approvals");
	expect(output).toContain("Public read-only");
	expect(output).not.toContain("Approved successfully");
	expect(output).not.toContain("Mutation complete");
});
