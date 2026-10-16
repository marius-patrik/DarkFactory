<<<<<<< HEAD:apps/cli/src/image-resize-worker.ts
// Bun compiled workers are embedded by entrypoint identity. Keep the entry
// beside the CLI that constructs new URL("./image-resize-worker.ts", import.meta.url).
// The actual image processing implementation stays in the harness package.
import "../../../packages/harness/src/image-resize-worker.ts";
||||||| parent of 10c58d53 (fix(release): add CLI-colocated embedded worker entry for Bun compiled binary):apps/cli/src/image-resize-worker.ts
=======
// The Bun compiled executable embeds workers by their entrypoint identity.
// Keep this entry next to the CLI that constructs new URL("./image-resize-worker.ts", import.meta.url).
// The implementation remains owned by the harness and is bundled into this worker entry.
import "../../harness/src/image-resize-worker.ts";
>>>>>>> 10c58d53 (fix(release): add CLI-colocated embedded worker entry for Bun compiled binary):packages/cli/src/image-resize-worker.ts
