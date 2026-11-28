import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import gulp from "gulp";
import newer from "gulp-newer";
import purgecss from "gulp-purgecss";
import purgeHtml from "purgecss-from-html";
import { fileURLToPath } from "url";

const build = "build";
const srcVue = "src/app/**/*.vue";
const srcHtml = "src/public/index.html";

const __filename = fileURLToPath(import.meta.url);

// This is a very native extractor for Vuetify
function vuetifyExtract(content, attr, prefix = attr) {
	return (content.match(new RegExp(`(?<=${attr}=")[^"]+(?=")`, "g")) ?? []).map(s => prefix + "-" + s);
}

export const css = () =>
	gulp.src("node_modules/vuetify/dist/vuetify.css")
		.pipe(newer({
			dest: build + "/vuetify.css",
			extra: [__filename, srcVue, srcHtml],
		}))
		.pipe(purgecss({
			content: [srcVue, srcHtml],
			defaultExtractor: content => {
				const result = purgeHtml(content);
				result.classes.push(
					...vuetifyExtract(content, "justify"),
					...vuetifyExtract(content, "align"),
					...vuetifyExtract(content, "elevation"),
					...vuetifyExtract(content, "color", "bg")
				);
				return result;
			},
			safelist: {
				standard: [
					/text-none/,
					/d-sm-table-cell/,
				],
			},
			variables: false,
		}))
		.pipe(gulp.dest(build));

function run(command, args, cwd, env) {
	console.log("> " + [command, ...args].join(" "));
	const result = spawnSync(command, args, { cwd, stdio: "inherit", env: env && { ...process.env, ...env } });
	if(result.status !== 0) throw new Error(`${command} failed with exit code ${result.status ?? result.error}`);
}

/**
 * Rustc flags replacing the absolute paths of the sources
 * embedded in the module (e.g. in panic messages),
 * which would reveal the local user name
 * and make the output depend on the machine.
 * The dependencies must have been fetched, so that the registry folders exist.
 */
function remapPaths(crate) {
	const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
	const registry = join(cargoHome, "registry", "src");
	// With the rust-src component, std paths point to the local toolchain.
	const options = { cwd: crate, encoding: "utf8" };
	const sysroot = spawnSync("rustc", ["--print", "sysroot"], options).stdout.trim();
	const maps = [
		[resolve(crate), "fontfreeze"],
		[join(cargoHome, "git", "checkouts"), "git"],
		[join(sysroot, "lib", "rustlib", "src", "rust"), "rust"],
	];
	// One folder for each registry index,
	// e.g. "index.crates.io-1949cf8c6b5b557f".
	if(existsSync(registry)) {
		for(const index of readdirSync(registry)) {
			maps.push([join(registry, index), "crates"]);
		}
	}
	return maps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
}

/**
 * Builds the Rust crate into build/wasm.
 * Cargo builds incrementally,
 * and the rest is skipped if the module is unchanged.
 * @param {boolean} optimize Whether to run wasm-opt, which takes minutes.
 */
function buildWasm(optimize) {
	const crate = "src/rust";
	const out = build + "/wasm";
	const target = "wasm32-unknown-unknown";
	run("cargo", ["fetch", "--target", target], crate);
	// The encoded form allows spaces in the paths; it overrides RUSTFLAGS.
	const rustflags = { CARGO_ENCODED_RUSTFLAGS: remapPaths(crate).join("\x1f") };
	run("cargo", ["build", "--release", "--target", target], crate, rustflags);

	const wasmFile = `${crate}/target/${target}/release/fontfreeze.wasm`;
	const stamp = out + "/.source";
	const source = statSync(wasmFile).mtimeMs + (optimize ? " optimized" : "");
	if(existsSync(stamp) && readFileSync(stamp, "utf8") == source) return;

	// The default module path is omitted,
	// as the worker fetches the module itself to report the progress.
	run("wasm-bindgen", [wasmFile, "--out-dir", out, "--target", "web", "--omit-default-module-path"]);
	if(optimize) {
		// The features enabled by default on the target,
		// which wasm-opt must be told about.
		const features = ["bulk-memory", "nontrapping-float-to-int", "sign-ext", "multivalue", "reference-types", "mutable-globals"];
		const bg = out + "/fontfreeze_bg.wasm";
		run(process.execPath, ["node_modules/binaryen/bin/wasm-opt", bg, "-Oz", "-o", bg, ...features.map(f => "--enable-" + f)]);
	}
	writeFileSync(stamp, source);
}

export const wasm = done => {
	buildWasm(false);
	done();
};

export const wasmRelease = done => {
	buildWasm(true);
	done();
};

export const release = gulp.parallel(css, wasmRelease);

export default gulp.parallel(css, wasm);
