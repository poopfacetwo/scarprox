// The htm + Preact "standalone" UMD build, bundled into the controller at
// build time so semantic view pages carry their own UI runtime with no
// external assets. `?raw` imports the file as a plain string; rspack resolves
// it from the `htm` package.
import runtimeSource from "htm/preact/standalone.umd.js?raw";

export { runtimeSource as htmPreactRuntime };