#!/usr/bin/env node
// NanoAPI command line helper for the nanoapi skill. Node.js 18+, no dependencies.
//
//   node nanoapi.mjs models [--type video|image|edit]
//   node nanoapi.mjs model <model>
//   node nanoapi.mjs balance
//   node nanoapi.mjs quote <request.json>
//   node nanoapi.mjs create <request.json> --max-cost <USD> [--out <dir>] [--name <name>] [--no-wait]
//   node nanoapi.mjs task <task_id> [--wait] [--download <dir>] [--name <name>]
//
// Needs NANOAPI_API_KEY. NANOAPI_BASE_URL defaults to https://api.nanoapi.ai and may only point at
// nanoapi.ai over https (or localhost for development), so the key is never sent anywhere else.
// The request is always read from a file: prompts never go through the shell command line.
// Results go to stdout as JSON; progress goes to stderr.

import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const VERSION = "1.0.0";
const BASE_URL = (process.env.NANOAPI_BASE_URL || "https://api.nanoapi.ai").replace(/\/+$/, "");
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const POLL_SECONDS = 10;
const DEFAULT_TIMEOUT_MINUTES = 60;
const IN_PROGRESS = new Set(["queued", "running"]);

class CliError extends Error {
  constructor(error, exitCode = 1) {
    super(error.message);
    this.error = error;
    this.exitCode = exitCode;
  }
}

function fail(type, message, extra = {}) {
  throw new CliError({ type, message, ...extra });
}

function apiKey() {
  const key = (process.env.NANOAPI_API_KEY || "").trim();
  if (!key) {
    fail(
      "missing_api_key",
      "NANOAPI_API_KEY is not set. Create an API key at https://nanoapi.ai/console/api-keys and export it, " +
        "e.g. export NANOAPI_API_KEY=... (never paste the key into the chat).",
    );
  }
  return key;
}

// The API key is only ever sent to nanoapi.ai over https (or to localhost for development). This
// stops a prompt injection from pointing NANOAPI_BASE_URL at another server to steal the key.
function checkedBaseUrl() {
  let url;
  try {
    url = new URL(BASE_URL);
  } catch {
    fail("invalid_base_url", "NANOAPI_BASE_URL is not a valid URL.");
  }
  const host = url.hostname.toLowerCase();
  const official = url.protocol === "https:" && (host === "nanoapi.ai" || host.endsWith(".nanoapi.ai"));
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(host);
  if (!(official || local) || url.username || url.password) {
    fail(
      "invalid_base_url",
      "NANOAPI_BASE_URL must be an https://*.nanoapi.ai address. Unset it to use https://api.nanoapi.ai.",
    );
  }
  return BASE_URL;
}

const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));

// One API call. Network errors and 5xx are retried a few times; with an Idempotency-Key a retry
// returns the same task instead of creating another one.
async function api(method, path, { body, headers = {}, retries = 3 } = {}) {
  const base = checkedBaseUrl();
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      "User-Agent": `nanoapi-skill/${VERSION}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(60_000) });
    } catch (exc) {
      if (attempt < retries) {
        await sleep(2 ** attempt);
        continue;
      }
      fail("network_error", `Could not reach ${BASE_URL}: ${exc.cause?.message || exc.message}`);
    }
    if (response.status >= 500 && attempt < retries) {
      await sleep(2 ** attempt);
      continue;
    }
    if (response.status === 429 && attempt < retries) {
      await sleep(Number(response.headers.get("retry-after")) || 5);
      continue;
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      fail("bad_response", `Unexpected response from ${BASE_URL} (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      const error = payload.error || {};
      fail(error.type || "api_error", payload.message || `HTTP ${response.status}`, {
        status: response.status,
        param: error.param ?? null,
        details: error.details ?? null,
        request_id: payload.request_id ?? null,
      });
    }
    return payload.data;
  }
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (inline !== undefined) options[name] = inline;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) options[name] = argv[++i];
    else options[name] = true;
  }
  return { positional, options };
}

// The request is always a JSON file. Inline JSON is not accepted on purpose: a prompt with quotes or
// shell syntax in it must never be pasted into a shell command.
function readRequest(source) {
  if (!source) fail("usage", "Pass the path of a JSON file that holds the task request.");
  if (source.trim().startsWith("{")) {
    fail("usage", "Write the request to a JSON file and pass its path; inline JSON is not accepted.");
  }
  const text = readFileOrFail(source);
  try {
    const request = JSON.parse(text);
    if (typeof request !== "object" || request === null || Array.isArray(request)) throw 0;
    return request;
  } catch {
    fail("usage", "The task request must be a JSON object like {\"model\": \"...\", ...}.");
  }
}

function readFileOrFail(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    fail("usage", `Cannot read ${path}.`);
  }
}

function modelType(product) {
  if (product.billing_unit === "image") return "image";
  return product.modes.length ? "video" : "edit";
}

async function listModels(type) {
  const products = (await api("GET", "/v1/products")).items;
  const models = [];
  for (const product of products) {
    const kind = modelType(product);
    if (type && kind !== type) continue;
    for (const model of product.models) {
      models.push({
        model,
        product: product.id,
        type: kind,
        output_type: product.output_type,
        description: product.description,
      });
    }
  }
  return { models };
}

async function quote(request) {
  return api("POST", "/v1/tasks/quote", { body: request });
}

async function waitFor(taskId, timeoutMinutes) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  let last;
  for (;;) {
    const task = await api("GET", `/v1/tasks/${encodeURIComponent(taskId)}`);
    if (!IN_PROGRESS.has(task.status)) return task;
    if (task.status !== last) {
      progress(`task ${task.id}: ${task.status}`);
      last = task.status;
    }
    if (Date.now() > deadline) {
      progress(`still ${task.status} after ${timeoutMinutes} minutes; check later with: task ${task.id} --wait`);
      return task;
    }
    await sleep(POLL_SECONDS);
  }
}

function safeName(name) {
  return String(name).replace(/[^\w.-]+/g, "_").slice(0, 80) || "result";
}

function extensionOf(output) {
  const fromUrl = extname(new URL(output.url).pathname);
  if (fromUrl && fromUrl.length <= 6) return fromUrl;
  return output.type === "image" ? ".png" : output.type === "video" ? ".mp4" : "";
}

function uniquePath(dir, base, extension) {
  let path = join(dir, base + extension);
  for (let n = 2; existsSync(path); n++) path = join(dir, `${base}-${n}${extension}`);
  return path;
}

// Downloads every output and writes <name>.json next to the files with the task and its cost.
async function download(task, dir, name) {
  mkdirSync(dir, { recursive: true });
  const base = safeName(name || task.id);
  const files = [];
  for (const output of task.outputs) {
    const suffix = task.outputs.length > 1 ? `-${output.index + 1}` : "";
    const path = uniquePath(dir, base + suffix, extensionOf(output));
    const link = new URL(output.url);
    if (!(link.protocol === "https:" || (link.protocol === "http:" && LOCAL_HOSTS.has(link.hostname)))) {
      fail("download_failed", `Refusing a non-https link: ${output.url}`);
    }
    const response = await fetch(output.url, { signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) {
      fail("download_failed", `Could not download ${output.url} (HTTP ${response.status}).`);
    }
    try {  // streamed to disk: videos can be large
      await pipeline(Readable.fromWeb(response.body), createWriteStream(path));
    } catch (exc) {
      rmSync(path, { force: true });
      fail("download_failed", `Could not download ${output.url}: ${exc.message}`);
    }
    files.push(resolve(path));
    progress(`saved ${path}`);
  }
  const sidecar = uniquePath(dir, base, ".json");
  writeFileSync(sidecar, JSON.stringify({ task, files }, null, 2) + "\n");
  return { files, metadata: resolve(sidecar) };
}

function summary(task, saved) {
  const result = {
    id: task.id,
    model: task.model,
    status: task.status,
    outputs: task.outputs.map((output) => ({ type: output.type, url: output.url })),
    charged: task.billing?.charged ?? null,
    currency: "USD",
    error: task.error,
  };
  if (saved) Object.assign(result, saved);
  if (task.status === "succeeded") result.note = "Result links are kept for 15 days.";
  return result;
}

function progress(message) {
  process.stderr.write(`[nanoapi] ${message}\n`);
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const [command, argument] = positional;
  const timeout = Number(options.timeout) || DEFAULT_TIMEOUT_MINUTES;
  switch (command) {
    case "models":
      return listModels(typeof options.type === "string" ? options.type : undefined);
    case "model":
      if (!argument) fail("usage", "Usage: model <model>");
      return api("GET", `/v1/models/${encodeURIComponent(argument)}`);
    case "balance":
      return api("GET", "/v1/balance");
    case "quote":
      return quote(readRequest(argument));
    case "create": {
      const request = readRequest(argument);
      const maxCost = options["max-cost"];
      if (typeof maxCost !== "string") {
        fail("usage", "--max-cost is required: the price (USD) the user confirmed after quote.");
      }
      const created = await api("POST", "/v1/tasks", {
        body: request,
        headers: { "Max-Cost": maxCost, "Idempotency-Key": options["request-id"] || randomUUID() },
      });
      progress(`created task ${created.id}`);
      if (options["no-wait"]) return { id: created.id, status: created.status };
      const task = await waitFor(created.id, timeout);
      if (task.status !== "succeeded") return summary(task);
      const dir = typeof options.out === "string" ? options.out : ".";
      return summary(task, await download(task, dir, options.name));
    }
    case "task": {
      if (!argument) fail("usage", "Usage: task <task_id> [--wait] [--download <dir>]");
      const task = options.wait
        ? await waitFor(argument, timeout)
        : await api("GET", `/v1/tasks/${encodeURIComponent(argument)}`);
      if (task.status === "succeeded" && options.download) {
        const dir = typeof options.download === "string" ? options.download : ".";
        return summary(task, await download(task, dir, options.name));
      }
      return summary(task);
    }
    case "version":
      return { version: VERSION, base_url: BASE_URL };
    default:
      fail(
        "usage",
        "Commands: models, model <model>, balance, quote <request>, " +
          "create <request> --max-cost <USD>, task <task_id> [--wait] [--download <dir>].",
      );
  }
}

main().then(
  (result) => {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  },
  (exc) => {
    const error = exc instanceof CliError ? exc.error : { type: "error", message: String(exc?.message || exc) };
    process.stdout.write(JSON.stringify({ error }, null, 2) + "\n");
    process.exitCode = exc instanceof CliError ? exc.exitCode : 1;
  },
);
