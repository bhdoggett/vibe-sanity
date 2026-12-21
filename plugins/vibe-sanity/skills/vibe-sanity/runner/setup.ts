#!/usr/bin/env node
// Wires the dev-only MCP bridge into a Tauri 2 app, so the runner beside
// this file can drive it for checklist tests.
//
//   node setup.ts <repo> [--port 1430] [--bridge-port 9223] [--upgrade-tauri] [--check] [--dry-run]
//
// What it adds, each step skipped if it is there already:
// - tauri-plugin-mcp-bridge as an optional dependency, behind a cargo
//   feature `mcp-bridge`
// - the plugin, registered only in a debug build with that feature, bound to
//   127.0.0.1, and its permission added at runtime from src-tauri/dev/ so a
//   release build never names it
// - src-tauri/dev/tauri.mcp.conf.json: its own app identifier and dev port, so
//   the agent gets a fresh data folder and leaves a dev app already running alone
// - a `tauri:dev:mcp` script in package.json
//
// Node 23.6 or later runs this file as it is (type stripping).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const PLUGIN = "tauri-plugin-mcp-bridge";
const PLUGIN_VERSION = "=0.13.3";
// The plugin is built against this tauri and won't take an older one.
const TAURI_MIN = [2, 12, 2] as const;
const TAURI_PIN = "~2.12.7";
const NPM_PINS = { "@tauri-apps/api": "~2.12.5", "@tauri-apps/cli": "~2.12.6" };

// ---------- arguments ----------
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);
const repoArg = args.find((a, i) => !a.startsWith("--") && !(args[i - 1]?.startsWith("--") && ["port", "bridge-port"].includes(args[i - 1].slice(2))));
if (!repoArg) {
  console.error("usage: node setup.ts <repo> [--port 1430] [--bridge-port 9223] [--upgrade-tauri] [--check] [--dry-run]");
  process.exit(2);
}
const repo = resolve(repoArg);
const dry = has("dry-run");

const done: string[] = [];
const skipped: string[] = [];
const warnings: string[] = [];
const write = (file: string, text: string, what: string) => {
  if (!dry) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  done.push(`${what} (${relative(repo, file)})`);
};
const fail = (msg: string): never => {
  console.error(`setup: ${msg}`);
  process.exit(1);
};

// ---------- find the app ----------
function findTauriDir(dir: string, depth = 0): string | undefined {
  if (existsSync(join(dir, "tauri.conf.json")) && existsSync(join(dir, "Cargo.toml"))) return dir;
  if (depth > 3) return undefined;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules" || name === "target" || name === "dist") continue;
    const sub = join(dir, name);
    if (statSync(sub).isDirectory()) {
      const hit = findTauriDir(sub, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}
const tauriDir = findTauriDir(repo) ?? fail(`no tauri.conf.json beside a Cargo.toml under ${repo}. (tauri.conf.json5 and Tauri.toml are not handled.)`);
const conf = JSON.parse(readFileSync(join(tauriDir, "tauri.conf.json"), "utf8"));
const identifier: string = conf.identifier ?? fail("tauri.conf.json has no identifier: is this Tauri 2?");
const devUrl: string | undefined = conf.build?.devUrl;
const devPort = devUrl ? Number(new URL(devUrl).port || 80) : undefined;
const testPort = Number(flag("port") ?? (devPort ? devPort + 10 : 1430));
const bridgePort = flag("bridge-port") ? Number(flag("bridge-port")) : undefined;

// ---------- tauri version ----------
const cargoTomlPath = join(tauriDir, "Cargo.toml");
let cargoToml = readFileSync(cargoTomlPath, "utf8");
const lockPath = [join(tauriDir, "Cargo.lock"), join(repo, "Cargo.lock")].find(existsSync);
const lockedTauri = lockPath
  ? /\[\[package\]\]\nname = "tauri"\nversion = "(\d+)\.(\d+)\.(\d+)"/.exec(readFileSync(lockPath, "utf8"))?.slice(1).map(Number)
  : undefined;
const older = (v: number[]) => v[0] < TAURI_MIN[0] || (v[0] === TAURI_MIN[0] && (v[1] < TAURI_MIN[1] || (v[1] === TAURI_MIN[1] && v[2] < TAURI_MIN[2])));
const pkgPath = join(repo, "package.json");
if (lockedTauri && older(lockedTauri)) {
  const now = lockedTauri.join(".");
  if (!has("upgrade-tauri")) {
    fail(`the app is on tauri ${now}; ${PLUGIN} ${PLUGIN_VERSION} needs ${TAURI_MIN.join(".")} or later. Run again with --upgrade-tauri to move it to ${TAURI_PIN} (and @tauri-apps/api and cli with it), or upgrade by hand.`);
  }
  // The tauri line in [dependencies], whichever form it takes.
  const line = /^tauri\s*=\s*(\{[^\n]*\}|"[^"\n]*")/m;
  const m = line.exec(cargoToml) ?? fail("can't find the tauri line in Cargo.toml to upgrade it");
  const next = m[1].startsWith("{") ? m[1].replace(/version\s*=\s*"[^"]*"/, `version = "${TAURI_PIN}"`) : `"${TAURI_PIN}"`;
  cargoToml = cargoToml.replace(m[0], `tauri = ${next}`);
  done.push(`tauri ${now} → ${TAURI_PIN} in Cargo.toml`);
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    for (const [name, pin] of Object.entries(NPM_PINS)) {
      for (const section of ["dependencies", "devDependencies"]) {
        if (pkg[section]?.[name]) pkg[section][name] = pin;
      }
    }
    write(pkgPath, JSON.stringify(pkg, null, 2) + "\n", `@tauri-apps/api and cli → 2.12 in package.json`);
  }
  warnings.push("Tauri was upgraded: run the app's tests, and check its other tauri-plugin-* versions still build (cargo check below).");
} else if (!lockedTauri) {
  warnings.push(`No Cargo.lock to read the tauri version from. ${PLUGIN} needs tauri ${TAURI_MIN.join(".")} or later.`);
}

// ---------- Cargo.toml: the optional dependency and the feature ----------
if (cargoToml.includes(PLUGIN)) skipped.push("Cargo.toml already names the plugin");
else {
  const deps = /^\[dependencies\][^\n]*\n/m.exec(cargoToml) ?? fail("Cargo.toml has no [dependencies] table");
  // Put at the end of [dependencies], before the next table.
  const after = deps.index + deps[0].length;
  const nextTable = cargoToml.slice(after).search(/^\[/m);
  const at = nextTable < 0 ? cargoToml.length : after + nextTable;
  const block = `# Dev only, behind the mcp-bridge feature: lets an agent drive the app's
# windows (screenshots, clicks, typing) to run manual tests. Pinned exactly,
# as it scripts the webview and its socket has no login.
${PLUGIN} = { version = "${PLUGIN_VERSION}", optional = true }
`;
  cargoToml = cargoToml.slice(0, at).replace(/\n*$/, "\n") + block + "\n" + cargoToml.slice(at);
  const feature = `# \`npm run tauri:dev:mcp\` turns this on. Only debug builds register it.\nmcp-bridge = ["dep:${PLUGIN}"]\n`;
  const features = /^\[features\][^\n]*\n/m.exec(cargoToml);
  if (features) {
    const i = features.index + features[0].length;
    cargoToml = cargoToml.slice(0, i) + feature + cargoToml.slice(i);
  } else {
    // Straight after [dependencies], so it is easy to find.
    const deps2 = /^\[dependencies\][^\n]*\n/m.exec(cargoToml)!;
    const after2 = deps2.index + deps2[0].length;
    const next2 = cargoToml.slice(after2).search(/^\[/m);
    const at2 = next2 < 0 ? cargoToml.length : after2 + next2;
    cargoToml = cargoToml.slice(0, at2) + `[features]\n${feature}\n` + cargoToml.slice(at2);
  }
  done.push("optional dependency and the mcp-bridge feature in Cargo.toml");
}
if (done.some((d) => d.includes("Cargo.toml"))) write(cargoTomlPath, cargoToml, "Cargo.toml written");

// ---------- the Rust entry: register the plugin ----------
function rustFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? rustFiles(p) : n.endsWith(".rs") ? [p] : [];
  });
}
const builderRe = /\b(tauri::)?Builder::default\(\)/;
const entry = rustFiles(join(tauriDir, "src")).find((f) => builderRe.test(readFileSync(f, "utf8")))
  ?? fail("no Builder::default() in src-tauri/src: register the plugin by hand (see setup.md)");
let rs = readFileSync(entry, "utf8");
if (rs.includes("tauri_plugin_mcp_bridge")) skipped.push(`${relative(repo, entry)} already registers the plugin`);
else {
  const capPath = relative(dirname(entry), join(tauriDir, "dev", "mcp-bridge.json")).split("\\").join("/");
  const port = bridgePort ? `.base_port(${bridgePort})` : "";
  // A block in place of the builder expression, so it fits wherever the app
  // makes its builder. The permission comes in through a tiny plugin's setup,
  // as the app's own .setup can only be given once.
  const m = builderRe.exec(rs)!;
  const indent = /[^\n]*$/.exec(rs.slice(0, m.index))![0].match(/^\s*/)![0];
  const i2 = indent + "    ";
  const block = `{
${i2}let builder = ${m[0]};
${i2}// An agent's hands on the app for manual tests: screenshots, clicks and
${i2}// typing in every window. Only in a debug build with the mcp-bridge
${i2}// feature, and only on this machine: its socket has no login. Its
${i2}// permission is added at runtime, so a release build never names it.
${i2}#[cfg(all(debug_assertions, feature = "mcp-bridge"))]
${i2}let builder = builder
${i2}    .plugin(tauri_plugin_mcp_bridge::Builder::new().bind_address("127.0.0.1")${port}.build())
${i2}    .plugin(
${i2}        tauri::plugin::Builder::<tauri::Wry>::new("mcp-bridge-dev")
${i2}            .setup(|app, _| {
${i2}                use tauri::Manager;
${i2}                app.add_capability(include_str!("${capPath}"))?;
${i2}                Ok(())
${i2}            })
${i2}            .build(),
${i2}    );
${i2}builder
${indent}}`;
  rs = rs.slice(0, m.index) + block + rs.slice(m.index + m[0].length);
  write(entry, rs, "plugin registered for debug + mcp-bridge builds");
}

// ---------- the capability and the dev config ----------
const capFile = join(tauriDir, "dev", "mcp-bridge.json");
if (existsSync(capFile)) skipped.push("dev/mcp-bridge.json exists");
else
  write(capFile, JSON.stringify({
    identifier: "mcp-bridge-dev",
    description: "Dev builds with the mcp-bridge feature only: lets the Tauri MCP bridge script every window, for agents running manual tests. Kept out of capabilities/ so release builds never see it.",
    windows: ["*"],
    permissions: ["mcp-bridge:default"],
  }, null, 2) + "\n", "bridge permission");

const devConfFile = join(tauriDir, "dev", "tauri.mcp.conf.json");
if (existsSync(devConfFile)) skipped.push("dev/tauri.mcp.conf.json exists");
else {
  const before = conf.build?.beforeDevCommand;
  const beforeScript: string | undefined = typeof before === "string" ? before : before?.script;
  // 127.0.0.1, not localhost: Vite may listen on ::1 only, while the tauri
  // CLI waits for the dev server on IPv4 and never starts the app.
  const build: Record<string, unknown> = { devUrl: `http://127.0.0.1:${testPort}` };
  if (beforeScript) {
    // Vite and most dev servers take --port; npm needs `--` to pass it on.
    const runs = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?dev\b/.exec(beforeScript);
    if (runs) {
      const sep = runs[1] === "npm" ? " --" : "";
      const cmd = beforeScript.replace(runs[0], `${runs[0]}${sep} --host 127.0.0.1 --port ${testPort} --strictPort`);
      build.beforeDevCommand = typeof before === "string" ? cmd : { ...before, script: cmd };
    } else {
      warnings.push(`beforeDevCommand "${beforeScript}" isn't a plain "npm run dev": edit dev/tauri.mcp.conf.json so the dev server listens on ${testPort}.`);
      build.beforeDevCommand = before;
    }
  } else if (devUrl) warnings.push(`No beforeDevCommand: start the frontend on port ${testPort} yourself before tauri:dev:mcp.`);
  write(devConfFile, JSON.stringify({ identifier: `${identifier}.agent-test`, build }, null, 2) + "\n", `dev config (app id ${identifier}.agent-test, port ${testPort})`);
}

// ---------- package.json script ----------
if (existsSync(pkgPath)) {
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  if (pkg.scripts?.["tauri:dev:mcp"]) skipped.push("package.json already has tauri:dev:mcp");
  else {
    const confRel = relative(repo, devConfFile).split("\\").join("/");
    const manifest = relative(repo, cargoTomlPath).split("\\").join("/");
    // The tauri CLI looks for src-tauri itself; --features reaches cargo.
    pkg.scripts = { ...pkg.scripts, "tauri:dev:mcp": `tauri dev --features mcp-bridge --config ${confRel}` };
    void manifest;
    write(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "tauri:dev:mcp script");
  }
} else warnings.push("No package.json at the repo root: run `cargo tauri dev --features mcp-bridge --config <dev config>` instead.");

// ---------- report, then optionally prove it builds ----------
console.log(`Tauri app: ${relative(repo, tauriDir) || "."} (${identifier})${dry ? "  [dry run: nothing written]" : ""}`);
for (const d of done) console.log(`  + ${d}`);
for (const s of skipped) console.log(`  = ${s}`);
for (const w of warnings) console.log(`  ! ${w}`);

if (!dry && has("upgrade-tauri") && done.some((d) => d.startsWith("tauri "))) {
  console.log("\nUpdating locks: cargo update -p tauri, then npm install");
  spawnSync("cargo", ["update", "-p", "tauri"], { cwd: tauriDir, stdio: "inherit" });
  if (existsSync(pkgPath)) spawnSync("npm", ["install"], { cwd: repo, stdio: "inherit" });
}
if (!dry && has("check")) {
  console.log("\ncargo check --features mcp-bridge (a first build takes a few minutes)");
  const r = spawnSync("cargo", ["check", "--features", "mcp-bridge"], { cwd: tauriDir, stdio: "inherit" });
  if (r.status !== 0) fail("cargo check failed; see above");
  console.log("cargo check: ok");
}
console.log(`
Next:
  npm run tauri:dev:mcp     (in the background; wait for "[MCP][PLUGIN][INFO] ... initialized")
  node ${join(here, "run.mjs")} <spec.json>${bridgePort ? ` --port ${bridgePort}` : ""}
Commit the change on its own branch; nothing here ships in a release build.`);
