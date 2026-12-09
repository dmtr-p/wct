#!/usr/bin/env bun
import { dirname, join } from "node:path";
import { compileTargetArgs, hostTarget } from "./compile-target";

const projectDir = dirname(import.meta.dirname);
const child = Bun.spawn(
  [
    process.execPath,
    "build",
    "src/index.ts",
    "--compile",
    "--outfile",
    join(projectDir, "dist/wct"),
    ...compileTargetArgs(hostTarget),
    ...process.argv.slice(2),
  ],
  { cwd: projectDir, stdio: ["ignore", "inherit", "inherit"] },
);
process.exitCode = await child.exited;
