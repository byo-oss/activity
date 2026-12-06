import { defineConfig } from "tsup";

const external = [
  "react",
  "better-auth",
  "better-call",
  "zod",
  "@better-auth/core",
  "@byo-oss/core",
];

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      client: "src/client.ts",
      testing: "src/testing.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    // clean is done in the build script: with parallel configs, tsup's
    // own clean races the other config's output and can delete emitted files
    clean: false,
    external,
  },
  {
    // its own config so only the React bundle carries the directive
    entry: { "react/index": "src/react/index.ts" },
    format: ["esm", "cjs"],
    dts: true,
    clean: false,
    external,
    banner: { js: '"use client";' },
  },
]);
