import { defineConfig } from "vitest/config";
import { createRequire } from "node:module";
import { delimiter, dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// Keep the system binary first. Unsupported installer platforms can use PATH.
let testPath = process.env.PATH;
try {
  const ffmpeg = createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg");
  testPath = [testPath, dirname(ffmpeg.path)].filter(Boolean).join(delimiter);
} catch {
  // The audio tests will report a missing binary if none is installed.
}

export default defineConfig({
  test: {
    environment: "node",
    env: { PATH: testPath },
    globals: true,
    include: ["**/*.test.js"],
    // Don't scan into git worktrees nested under .claude/ — they carry their
    // own copies of the test files but lack an installed node_modules (open-sse,
    // etc.), which makes provider imports fail during collection.
    exclude: ["**/node_modules/**", "**/.claude/**", "**/dist/**"],
    // Allow many it.concurrent cases (real provider smoke runs ~50 providers in parallel)
    maxConcurrency: 60,
    // Suppress noisy console output from handlers under test
    silent: false,
  },
  resolve: {
    // Use array form so subpath aliases (e.g. "@/lib/db/index.js") resolve correctly.
    alias: [
      { find: /^open-sse\//, replacement: resolve(__dirname, "../open-sse") + "/" },
      { find: "open-sse", replacement: resolve(__dirname, "../open-sse") },
      { find: /^@\//, replacement: resolve(__dirname, "../src") + "/" },
    ],
  },
});
