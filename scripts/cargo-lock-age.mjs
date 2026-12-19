#!/usr/bin/env node
/*
 * 齢 · Which crates in server/Cargo.lock were published too recently?
 *
 *   node scripts/cargo-lock-age.mjs            # younger than 7 days
 *   node scripts/cargo-lock-age.mjs 14         # younger than 14 days
 *   node scripts/cargo-lock-age.mjs --hold     # and step each one back
 *
 * A release that has been out for a week has been looked at; one from
 * this morning has not. pnpm applies that rule by itself
 * (`--config.minimumReleaseAge=10080`); cargo has no stable equivalent
 * (`--publish-time` is nightly-only), so after a `cargo update` this
 * reads each locked crate's publication time from the sparse index and
 * names, for the ones that are too young, the newest version that is
 * old enough and still semver-compatible.
 *
 * `--hold` runs the `cargo update -p … --precise …` for each of them,
 * a few passes over, because crates that pin each other (`rmcp` and
 * `rmcp-macros`, the `aws-*` family) only move together. Holding one
 * crate back can let cargo pick another young one in its place: run it
 * again until it prints nothing, then `cargo audit` — a security fix
 * may be the release that was too young, and that is a case to decide
 * by hand, not by rule.
 *
 * Exit status: 0 when no locked crate is younger than the limit, 1
 * otherwise. Reads the public index only; sends nothing about this
 * project but crate names.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const HOLD = args.includes("--hold");
const DAYS = Number(args.find((a) => /^\d+$/.test(a)) ?? 7);
const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "server");
const LOCK = join(SERVER, "Cargo.lock");
const DAY = 86_400_000;

/** Registry packages of the lockfile, as `[name, version]`. */
export function lockedPackages(lock) {
  return [
    ...lock.matchAll(
      /\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry/g,
    ),
  ].map((m) => [m[1], m[2]]);
}

/** Where the sparse index keeps a crate: `1/a`, `2/ab`, `3/a/abc`, `ab/cd/abcd…`. */
export function indexPath(name) {
  const n = name.toLowerCase();
  if (n.length === 1) return `1/${n}`;
  if (n.length === 2) return `2/${n}`;
  if (n.length === 3) return `3/${n[0]}/${n}`;
  return `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
}

const core = (v) => v.split("+")[0];
const parts = (v) => core(v).split("-")[0].split(".").map(Number);

export function compare(a, b) {
  const [x, y] = [parts(a), parts(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** Cargo's caret rule: same major, or same minor under 0.x, or same patch under 0.0.x. */
export function compatible(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (x[0] !== 0) return x[0] === y[0];
  if (x[1] !== 0) return y[0] === 0 && x[1] === y[1];
  return y[0] === 0 && y[1] === 0 && x[2] === y[2];
}

/**
 * The newest release of `entries` that is older than `days`, compatible
 * with `version` and below it — never a pre-release, never a yanked one.
 */
export function matureBelow(entries, version, days, now) {
  const old = (e) => e.pubtime && (now - Date.parse(e.pubtime)) / DAY >= days;
  const candidates = entries
    .filter(
      (e) =>
        !e.yanked &&
        !core(e.vers).includes("-") &&
        compatible(version, e.vers) &&
        compare(e.vers, version) < 0 &&
        old(e),
    )
    .sort((a, b) => compare(a.vers, b.vers));
  return candidates.at(-1)?.vers ?? null;
}

async function indexEntries(name) {
  const res = await fetch(`https://index.crates.io/${indexPath(name)}`);
  if (!res.ok) throw new Error(`${name}: index answered ${res.status}`);
  return (await res.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

async function tooYoung(lock, days) {
  const now = Date.now();
  const queue = lockedPackages(lock);
  const found = [];
  const worker = async () => {
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [name, version] = next;
      const entries = await indexEntries(name);
      const entry = entries.find((e) => e.vers === version);
      if (!entry?.pubtime) continue;
      const age = (now - Date.parse(entry.pubtime)) / DAY;
      if (age < days) {
        found.push({ name, version, age, target: matureBelow(entries, version, days, now) });
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function lockedVersions(name) {
  const lock = readFileSync(LOCK, "utf8");
  return lockedPackages(lock)
    .filter(([n]) => n === name)
    .map(([, v]) => v);
}

async function main() {
  let young = await tooYoung(readFileSync(LOCK, "utf8"), DAYS);
  if (HOLD) {
    for (let pass = 0; pass < 4 && young.some((c) => c.target); pass += 1) {
      for (const c of young) {
        if (!c.target || !lockedVersions(c.name).includes(c.version)) continue;
        try {
          execFileSync(
            "cargo",
            ["update", "-p", `${c.name}@${c.version}`, "--precise", c.target],
            { cwd: SERVER, stdio: "pipe" },
          );
        } catch {
          // Pinned to a sibling that has not moved yet: the next pass gets it.
        }
      }
      young = await tooYoung(readFileSync(LOCK, "utf8"), DAYS);
    }
  }
  for (const c of young) {
    const where = c.target ? `→ ${c.target}` : "no older compatible release";
    console.log(`${c.name} ${c.version}  ${c.age.toFixed(1)} d  ${where}`);
  }
  if (young.length === 0) console.log(`No locked crate is younger than ${DAYS} days.`);
  process.exitCode = young.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
