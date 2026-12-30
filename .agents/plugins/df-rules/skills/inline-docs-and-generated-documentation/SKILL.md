---
name: inline-docs-and-generated-documentation
description: Use when adding or changing a public TypeScript or Rust API, or producing documentation: document public symbols inline, generate docs from canonical source and architecture records through the docs block, keep root `README.md` a symlink to `.agents/PRD.md` and root `CONTRIBUTING.md` a symlink to `.agents/AGENTS.md`, and leave generated sites and JSON content graphs as CI-only output.
title: Inline documentation and generated documentation
status: normative
applies_to: [agents, automation, contributors]
activation: always
owners: [docs, ci]
license: MIT
---

# Inline documentation and generated documentation

## Requirement

Public source APIs MUST be documented inline.

- **TypeScript**: TSDoc on every exported public symbol in first-party packages and capabilities.
- **Rust**: `///` documentation on public items, including error/panic behavior where applicable.

Documentation MUST be generated from canonical source and architecture records. DarkFactory's documentation engine is `@darkfactory/docs`; TypeDoc may be used internally for TypeScript extraction. The `docs` block of the combined DarkFactory configuration is the only documentation configuration contract. Generated sites and JSON content graphs are CI outputs and MUST NOT be committed.

`.agents/PRD.md` is the product-documentation homepage; root `README.md` is a symlink to it and root `CONTRIBUTING.md` is a symlink to `.agents/AGENTS.md`. `.agents/plugins/df-rules/skills/**` is the canonical governance skill set, one skill per governed concern, and `.agents/ADRs.md` is the canonical current long-term note set. These discovery surfaces are never a second declaration of the same content.

The final web rendering layer is `@darkfactory/web`; docs must not maintain a second frontend or theme runtime.

## Rationale

One content graph can publish product docs, rules and notes without turning generated projections into competing authorities. Canonical records stay in their owning directories while generated indexes and supported discovery aliases make them accessible.

## Enforcement

Docs/API/projection checks consume the canonical capability-aware detection contract and first-party docs compiler. Required API surfaces build with zero required documentation warnings; every rule skill must satisfy the shared skill validator, and the root `README.md` alias must target `.agents/PRD.md` and the root `CONTRIBUTING.md` alias must target `.agents/AGENTS.md`, and generated site/JSON output must remain ignored and CI-only.

## Exceptions

Generated or intentionally private/internal symbols may be excluded only by the canonical docs/export policy.

## Change control

Presentation belongs to the shared web package; source extraction/content ownership belongs to the docs package/capabilities.
