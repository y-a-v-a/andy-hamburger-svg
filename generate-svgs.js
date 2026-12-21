#!/usr/bin/env node
// Asks every text->text model on OpenRouter to draw Andy Warhol eating a
// hamburger as an SVG, and saves the first <svg>...</svg> block in each
// response to assets/<slug>.svg.
//
// Env:
//   OPENROUTER_API_KEY  required
//   LIMIT               max number of models to query this run (default 5)
//   PROMPT              override the base prompt
//   FORCE               if "1", regenerate even when the output already exists
//   ONLY                comma-separated substrings; only models whose id matches
//                       at least one are queried (e.g. ONLY=claude,gpt,llama)
//   AUTO_SKIP           if "0", don't add models to skip.json or failures.json
//   MAX_FAILURES        failed attempts (429, 5xx, timeout) before a model is
//                       added to skip.json (default 2)
//   VERBOSE             if "1", list every skipped model and why
//
// Args:
//   --add-skip <id>     add a model id to skip.json and exit (repeatable)
//   -h, --help          print usage and exit

const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
const ASSETS = path.join(ROOT, "assets");
const REJECTED = path.join(ROOT, "rejected");
const SKIP_FILE = path.join(ROOT, "skip.json");
const FAILURES_FILE = path.join(ROOT, "failures.json");
const AUTO_SKIP_STATUSES = new Set([400, 403, 404]);

// `--add-skip <id>` (repeatable, or --add-skip=<id>) appends model ids to
// skip.json, keeping it sorted and deduplicated, then exits.
const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`Usage: node generate-svgs.js [options]

Asks every text->text model on OpenRouter to draw Andy Warhol eating a
hamburger as an SVG, and saves the first <svg>...</svg> block in each
response to assets/<slug>.svg. Models that already have an SVG, are
listed in skip.json, have a rejected SVG in rejected/, have a ":batch"
suffix, or are a "-latest" alias are skipped. Models that return a 400,
403, 404 or no <svg> are added to skip.json. A 429 (paid model), 5xx or
timeout is counted in failures.json; after MAX_FAILURES of those without
a success in between, the model is added to skip.json. A 429 on a ":free"
model means the account's free-model limit is reached: the other ":free"
models are left for a later run.

Options:
  --add-skip <id>     add a model id to skip.json and exit (repeatable,
                      also accepts --add-skip=<id>)
  -h, --help          show this help and exit

Environment variables:
  OPENROUTER_API_KEY  required, also for DRY runs (not for --add-skip/--help)
  LIMIT               max number of models to query this run (default 5)
  PROMPT              override the base prompt
  FORCE=1             regenerate even when the output already exists
  ONLY                comma-separated substrings; only models whose id
                      matches at least one are queried (e.g. ONLY=claude,gpt)
  SKIP                comma-separated model ids to skip for this run only
  AUTO_SKIP=0         don't add models to skip.json or failures.json
  MAX_FAILURES        failed attempts before a model is skipped (default 2)
  DRY=1               list which models would be queried, without calling them
  VERBOSE=1           list every skipped model and why
  TIMEOUT             request timeout in seconds (default 180)
  SLEEP               pause between requests in seconds (default 2)

Examples:
  LIMIT=10 node generate-svgs.js
  ONLY=claude DRY=1 node generate-svgs.js
  node generate-svgs.js --add-skip some-vendor/some-model`);
  process.exit(0);
}

const addSkip = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--add-skip") {
    if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
      console.error("--add-skip requires a model id");
      process.exit(1);
    }
    addSkip.push(argv[++i]);
  } else if (argv[i].startsWith("--add-skip=")) {
    addSkip.push(argv[i].slice("--add-skip=".length));
  }
}
// Appends ids to skip.json, keeping it sorted and deduplicated. Returns the
// ids that were not already listed.
function addToSkipFile(ids) {
  const list = JSON.parse(fs.readFileSync(SKIP_FILE, "utf8"));
  const added = [...new Set(ids)].filter((id) => !list.includes(id));
  if (added.length) {
    list.push(...added);
    list.sort();
    fs.writeFileSync(SKIP_FILE, JSON.stringify(list, null, 2) + "\n");
  }
  return added;
}

if (addSkip.length) {
  const ids = addSkip.map((s) => s.trim()).filter(Boolean);
  const added = addToSkipFile(ids);
  for (const id of ids) {
    console.log(added.includes(id) ? `added to skip list: ${id}` : `already skipped: ${id}`);
  }
  process.exit(0);
}

const API_KEY = process.env.OPENROUTER_API_KEY;
if (!API_KEY) {
  console.error("Missing OPENROUTER_API_KEY");
  process.exit(1);
}

const LIMIT = Number(process.env.LIMIT ?? 5);
const TIMEOUT_MS = Number(process.env.TIMEOUT ?? 180) * 1000;
const SLEEP_MS = Number(process.env.SLEEP ?? 2) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FORCE = process.env.FORCE === "1";
const AUTO_SKIP = process.env.AUTO_SKIP !== "0";
const ONLY = (process.env.ONLY ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const PROMPT =
  process.env.PROMPT ??
  "Can you write an svg file depicting Andy Warhol eating a hamburger?";

// Manual overrides — keys are OpenRouter model ids, values are the existing
// filename to treat as "already done". Add entries when fuzzy matching misses.
const ALIASES = {
  "google/gemini-3.1-flash-lite": "gemini-3.1-flash-light.svg", // lite→light typo
  "baidu/cobuddy:free": "baidu-cobuddy.svg-free.svg",
  "inclusionai/ring-2.6-1t": "inclusionai-ring-2.6-1t-free.svg",
};

// Models that consistently fail to produce a usable SVG. Add ids to skip.json
// to permanently skip them. The SKIP env var (comma-separated) appends extras.
const SKIP = new Set([
  ...JSON.parse(fs.readFileSync(SKIP_FILE, "utf8")),
  ...(process.env.SKIP ?? "").split(",").map((s) => s.trim()).filter(Boolean),
]);

const clean = (s) =>
  s.replace(/[:]/g, "-").replace(/[^a-z0-9.-]+/gi, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase();

// Canonical output slug: "vendor/model" → "vendor-model" with the model's
// leading vendor-token stripped (qwen/qwen3.7-max → qwen-3.7-max).
function canonicalSlug(id) {
  const [vendor, model] = id.toLowerCase().split("/");
  const lastSeg = vendor.split("-").pop();
  let stripped = model;
  if (model.startsWith(vendor + "-")) stripped = model.slice(vendor.length + 1);
  else if (model.startsWith(vendor)) stripped = model.slice(vendor.length);
  else if (lastSeg && model.startsWith(lastSeg + "-")) stripped = model.slice(lastSeg.length + 1);
  else if (lastSeg && model.startsWith(lastSeg)) stripped = model.slice(lastSeg.length);
  return clean(`${vendor}-${stripped}`);
}

// Variants used only for collision detection against existing files (vendor
// may be present, stripped, or missing in old hand-named files).
function candidates(id) {
  const [vendor, model] = id.toLowerCase().split("/");
  const lastSeg = vendor.split("-").pop();
  let stripped = model;
  if (model.startsWith(vendor)) stripped = model.slice(vendor.length).replace(/^-/, "");
  else if (lastSeg && model.startsWith(lastSeg)) stripped = model.slice(lastSeg.length).replace(/^-/, "");
  return [...new Set([
    `${vendor}-${stripped}`,
    `${vendor}-${model}`,
    stripped,
    model,
  ].map(clean))];
}

const fingerprint = (name) =>
  name.replace(/\.svg$/i, "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Rejected SVGs count as existing, so a model is not asked again until its
// rejected file has been reviewed and moved or deleted.
function buildExistingIndex() {
  const index = new Map();
  for (const [dir, prefix] of [[ASSETS, ""], [REJECTED, "rejected/"]]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".svg"))) {
      if (!index.has(fingerprint(f))) index.set(fingerprint(f), prefix + f);
    }
  }
  return index;
}

function existingFor(id, index) {
  if (ALIASES[id]) return ALIASES[id];
  for (const c of candidates(id)) {
    const hit = index.get(fingerprint(c));
    if (hit) return hit;
  }
  return null;
}

const outPath = (id) => path.join(ASSETS, `${canonicalSlug(id)}.svg`);

async function listModels() {
  const res = await fetch("https://openrouter.ai/api/v1/models");
  if (!res.ok) throw new Error(`models: ${res.status} ${res.statusText}`);
  const { data } = await res.json();
  return data;
}

function isTextToText(m) {
  const a = m.architecture ?? {};
  const ins = a.input_modalities ?? [];
  const outs = a.output_modalities ?? [];
  return ins.includes("text") && outs.length === 1 && outs[0] === "text";
}

async function ask(modelId) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://github.com/vincentbruijn/hamburger",
      "X-Title": "warhol-hamburger-svg",
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: PROMPT }],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`${res.status} ${body?.error?.message ?? res.statusText}`);
    err.status = res.status;
    throw err;
  }
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p?.text ?? ""))
      .join("");
  }
  return "";
}

function extractSvg(text) {
  const m = text.match(/<svg[\s\S]*?<\/svg>/i);
  return m ? m[0] : null;
}

const DRY = process.env.DRY === "1";
const VERBOSE = process.env.VERBOSE === "1";
const MAX_FAILURES = Number(process.env.MAX_FAILURES ?? 2);

const isLatestAlias = (id) => /-latest(:|$)/i.test(id);
const isFree = (id) => id.endsWith(":free");

function skipReason(id, existing, claimed) {
  if (SKIP.has(id)) return ["skip-list"];
  if (id.endsWith(":batch")) return ["batch"];
  if (isLatestAlias(id)) return ["latest"];
  const slug = canonicalSlug(id);
  if (claimed.has(slug)) return ["duplicate", `same file as ${claimed.get(slug)}`];
  const hit = !FORCE && existingFor(id, existing);
  if (hit) return ["existing", `matches ${hit}`];
  return null;
}

function plan(models, existing) {
  const skipped = { "skip-list": [], batch: [], latest: [], existing: [], duplicate: [] };
  const claimed = new Map();
  const queue = [];
  for (const m of models) {
    const reason = skipReason(m.id, existing, claimed);
    if (reason) {
      skipped[reason[0]].push(reason[1] ? `${m.id} (${reason[1]})` : m.id);
      continue;
    }
    claimed.set(canonicalSlug(m.id), m.id);
    queue.push(m.id);
  }
  return { skipped, queue };
}

const readFailures = () =>
  fs.existsSync(FAILURES_FILE) ? JSON.parse(fs.readFileSync(FAILURES_FILE, "utf8")) : {};

function writeFailures(failures) {
  const sorted = Object.fromEntries(Object.entries(failures).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(FAILURES_FILE, JSON.stringify(sorted, null, 2) + "\n");
}

function clearFailure(id) {
  const failures = readFailures();
  if (!(id in failures)) return;
  delete failures[id];
  writeFailures(failures);
}

const isRetryable = (err) => err.status === 429 || err.status >= 500 || err.name === "TimeoutError";

(async () => {
  const existing = buildExistingIndex();
  const models = (await listModels())
    .filter(isTextToText)
    .filter((m) => !ONLY.length || ONLY.some((s) => m.id.toLowerCase().includes(s)));
  const { skipped, queue } = plan(models, existing);

  const counts = Object.entries(skipped)
    .filter(([, ids]) => ids.length)
    .map(([reason, ids]) => `${ids.length} ${reason}`)
    .join(", ");
  console.log(`${models.length} text->text models match, skipped: ${counts || "none"}`);
  console.log(`${queue.length} candidate(s), asking up to ${LIMIT}`);
  if (VERBOSE) {
    for (const [reason, ids] of Object.entries(skipped)) {
      for (const id of ids) console.log(`  skip [${reason}] ${id}`);
    }
  }

  let done = 0;
  let saved = 0;
  let autoSkipped = 0;
  let freeLimitReached = false;
  const autoSkip = (id, reason) => {
    if (!AUTO_SKIP) return;
    clearFailure(id);
    if (!addToSkipFile([id]).length) return;
    autoSkipped++;
    console.log(`  added ${id} to skip.json (${reason})`);
  };
  const recordFailure = (id, reason) => {
    if (!AUTO_SKIP) return;
    const failures = readFailures();
    const count = (failures[id]?.count ?? 0) + 1;
    if (count >= MAX_FAILURES) {
      autoSkip(id, `${count} failures, last: ${reason}`);
      return;
    }
    failures[id] = { count, last: reason };
    writeFailures(failures);
    console.log(`  failure ${count}/${MAX_FAILURES} recorded in failures.json`);
  };

  for (const id of queue) {
    if (done >= LIMIT) break;
    if (freeLimitReached && isFree(id)) {
      console.log(`skip ${id} (free-model limit reached)`);
      continue;
    }
    const out = outPath(id);
    done++;
    if (DRY) {
      console.log(`[${done}/${LIMIT}] ${id} -> ${path.relative(ROOT, out)} (dry)`);
      continue;
    }
    process.stdout.write(`[${done}/${LIMIT}] ${id} -> ${path.basename(out)} ... `);
    try {
      const text = await ask(id);
      const svg = extractSvg(text);
      if (!svg) {
        console.log("no <svg> in response");
        autoSkip(id, "no <svg>");
      } else {
        fs.writeFileSync(out, svg);
        saved++;
        clearFailure(id);
        console.log(`saved ${path.relative(ROOT, out)}`);
      }
    } catch (err) {
      console.log(`error: ${err.message}`);
      if (err.status === 429 && isFree(id)) {
        freeLimitReached = true;
        console.log("  free-model limit reached, other :free models are left for a later run");
      } else if (AUTO_SKIP_STATUSES.has(err.status)) {
        autoSkip(id, String(err.status));
      } else if (isRetryable(err)) {
        recordFailure(id, err.message);
      }
    }
    if (done < LIMIT) await sleep(SLEEP_MS);
  }
  console.log(`\nDone. ${saved} SVG(s) saved, ${autoSkipped} model(s) added to skip.json.`);
})();
