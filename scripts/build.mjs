// Build the worker entirely under .aoe-build/.
//
// The host excludes `.aoe-build/` from the plugin tree hash. Installing or
// compiling in the source root instead would add node_modules/.bin symlinks and
// dist files outside that directory, breaking the load-time re-hash and dropping
// the plugin to community trust on the next start.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const build = resolve(root, ".aoe-build");

mkdirSync(build, { recursive: true });
// npm can check the engines of omitted dependencies in a shared lockfile.
for (const name of ["package.json", "package-lock.json"]) {
  copyFileSync(resolve(root, "scripts", "build-deps", name), resolve(build, name));
}

execFileSync("npm", ["ci", "--prefix", build, "--no-audit", "--no-fund"], {
  cwd: root,
  stdio: "inherit",
});

const tsc = resolve(build, "node_modules", ".bin", "tsc");
execFileSync(tsc, ["-p", resolve(root, "tsconfig.build.json")], { cwd: root, stdio: "inherit" });
