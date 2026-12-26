import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseEnv, promisify } from "node:util";
import { githubClient, waitForDeployment, type GitHubRequest } from "./github.mts";

const execute = promisify(execFile);
const askpass = fileURLToPath(new URL("./git-askpass.sh", import.meta.url));

export interface Config {
  state: string;
  repository: string;
  mode: "prepare" | "publish";
  bootstrap: boolean;
  allowShrink: boolean;
  /** Hold back a snapshot that only has newer timestamps until the published one is this many hours older; 0 publishes every run. */
  unchangedHours: number;
  /** Finished explainer pages wait here to be published. */
  explainers: string;
  gitName: string;
  gitEmail: string;
  mailto: string;
  githubToken: string;
  openalexKey: string;
  /** GSRF_MODEL_* settings for the collector; empty when no model reviews the feeds. */
  model: Record<string, string>;
}

interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}
export type Run = (command: string, args: string[], options: CommandOptions) => Promise<string>;
export interface Dependencies {
  run?: Run;
  request?: GitHubRequest;
  wait?: typeof waitForDeployment;
  log?: (message: string) => void;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Set ${name} in publisher.env`);
  return value;
}

function boolean(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name] ?? "false";
  if (!["true", "false"].includes(value)) throw new Error(`${name} must be true or false`);
  return value === "true";
}

function unchangedHours(env: NodeJS.ProcessEnv): number {
  const value = env.PUBLISH_UNCHANGED_AFTER_HOURS?.trim() || "0";
  // The reader's monitor reports a snapshot older than 48 hours, so leave room for
  // overnight schedule gaps and a missed run.
  if (!/^\d+$/.test(value) || Number(value) > 24) throw new Error("PUBLISH_UNCHANGED_AFTER_HOURS must be a whole number from 0 to 24");
  return Number(value);
}

async function credentials(file: string): Promise<{ githubToken: string; openalexKey: string }> {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.size > 65_536) throw new Error("secrets.env must be a plain text file no larger than 64 KiB");
  const contents = await readFile(file, "utf8");
  let values: ReturnType<typeof parseEnv>;
  try {
    values = parseEnv(contents);
  } catch {
    throw new Error("Cannot parse secrets.env; use plain KEY=VALUE entries");
  }
  const allowed = ["PUBLISH_GITHUB_TOKEN", "GSRF_OPENALEX_API_KEY"];
  if (Object.keys(values).some((key) => !allowed.includes(key))) {
    throw new Error("secrets.env must contain only PUBLISH_GITHUB_TOKEN and GSRF_OPENALEX_API_KEY; keep other settings in publisher.env");
  }
  const key = (name: string) => {
    const value = values[name]?.trim();
    if (!value || !/^[\x21-\x7e]+$/.test(value)) throw new Error(`${name} is missing or contains whitespace/control characters in secrets.env`);
    return value;
  };
  return { githubToken: key("PUBLISH_GITHUB_TOKEN"), openalexKey: key("GSRF_OPENALEX_API_KEY") };
}

function modelSettings(env: NodeJS.ProcessEnv): Record<string, string> {
  const url = env.GSRF_MODEL_URL?.trim();
  if (!url) return {};
  const mode = env.GSRF_MODEL_MODE?.trim() || "report";
  if (!["report", "apply"].includes(mode)) throw new Error("GSRF_MODEL_MODE must be report or apply");
  const name = env.GSRF_MODEL_NAME?.trim();
  return { GSRF_MODEL_URL: url, GSRF_MODEL_MODE: mode, ...(name ? { GSRF_MODEL_NAME: name } : {}) };
}

export async function loadConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  const repository = env.PUBLISH_REPOSITORY?.trim() || "michaelmvh/reading-site";
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(repository)) throw new Error("PUBLISH_REPOSITORY must be owner/repository");
  if (env.SITE_URL) throw new Error("Remove SITE_URL from publisher.env; the reader build now owns its public URL.");
  const mode = env.PUBLISH_MODE ?? "prepare";
  if (mode !== "prepare" && mode !== "publish") throw new Error("PUBLISH_MODE must be prepare or publish");
  const state = path.resolve(env.PUBLISH_STATE_DIR || "/state");
  if (state === path.parse(state).root) throw new Error("PUBLISH_STATE_DIR cannot be the filesystem root");
  const gitEmail = required(env, "PUBLISH_GIT_EMAIL");
  const mailto = required(env, "GSRF_MAILTO");
  if (!/^[^\s@]+@[^\s@]+$/.test(gitEmail) || !/^[^\s@]+@[^\s@]+$/.test(mailto)) throw new Error("Set valid PUBLISH_GIT_EMAIL and GSRF_MAILTO addresses in publisher.env");
  return {
    state, repository, mode,
    bootstrap: boolean(env, "BOOTSTRAP_EXPORT"),
    allowShrink: boolean(env, "ALLOW_FEED_SHRINK"),
    unchangedHours: unchangedHours(env),
    explainers: path.resolve(env.EXPLAINERS_DIR?.trim() || "/explainers"),
    gitName: required(env, "PUBLISH_GIT_NAME"),
    gitEmail,
    mailto,
    model: modelSettings(env),
    ...await credentials(env.PUBLISH_SECRETS_FILE || "/run/secrets/credentials"),
  };
}

export function redact(message: string, config: Config): string {
  for (const value of [config.githubToken, config.openalexKey]) {
    if (value) message = message.split(value).join("[REDACTED]");
  }
  return message;
}

async function exists(file: string): Promise<boolean> {
  try { await lstat(file); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function directory(file: string): Promise<void> {
  await mkdir(file, { recursive: true });
  const metadata = await lstat(file);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`Expected a real directory: ${file}`);
}

export async function removeRun(run: string, work: string): Promise<void> {
  if (path.dirname(run) !== work || !/^run-[a-zA-Z0-9]+$/.test(path.basename(run))) {
    throw new Error("Refusing to remove a path outside the publisher's disposable run directories");
  }
  await rm(run, { recursive: true, force: true });
}

const snapshotCommitSubject = "Publish scholarly article data";
const explainerCommitSubject = "Publish paper explainers";
/** What each kind of publisher commit may contain. */
const ownCommits: Record<string, string> = { [snapshotCommitSubject]: "data/", [explainerCommitSubject]: "explainers/" };

// A snapshot commit whose push failed (for example a transient GitHub error) used to
// block every later run until someone cleared it by hand. Such a commit holds only
// collected data that this run's fresh export supersedes, or explainers that are still
// waiting in the explainers folder, so it is safe to drop.
// Anything else unpushed is still left alone for a person to inspect.
async function discardStrandedSnapshotCommits(git: (args: string[]) => Promise<string>, log: (message: string) => void): Promise<void> {
  const strandedRevisions = (await git(["rev-list", "origin/main..HEAD"])).split("\n").filter(Boolean);
  if (strandedRevisions.length === 0) return;
  for (const revision of strandedRevisions) {
    const subject = await git(["log", "-1", "--format=%s", revision]);
    const parentCount = (await git(["rev-list", "--parents", "-n", "1", revision])).split(" ").length - 1;
    const changedFiles = (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", revision])).split("\n").filter(Boolean);
    const folder = ownCommits[subject];
    const isPublisherCommit = folder !== undefined && parentCount === 1
      && changedFiles.every((file) => file.startsWith(folder));
    if (!isPublisherCommit) {
      throw new Error(`Unpushed commit ${revision} is not a publisher data snapshot or explainer; inspect the checkout rather than discarding it`);
    }
  }
  await git(["reset", "--hard", "origin/main"]);
  log(`Discarded ${strandedRevisions.length} unpushed data snapshot commit(s) or explainer commit(s) from an earlier failed push (${strandedRevisions.join(", ")}); the publisher makes them again.`);
}

type StaleFeed = { id: string; collected_at: string };

/** Feeds the collector republished from the previous snapshot because their refresh failed:
 * their collected_at predates this run's collection. */
async function findStaleFeeds(snapshotPath: string, collectionStartedAt: Date): Promise<StaleFeed[]> {
  const snapshot: unknown = JSON.parse(await readFile(snapshotPath, "utf8"));
  const feeds = snapshot && typeof snapshot === "object" && "feeds" in snapshot && Array.isArray(snapshot.feeds) ? snapshot.feeds : [];
  // collected_at has whole-second precision, so compare against the start of that second.
  const startedAtSecond = Math.floor(collectionStartedAt.getTime() / 1000) * 1000;
  return feeds
    .filter((feed): feed is StaleFeed => typeof feed?.id === "string" && typeof feed?.collected_at === "string")
    .filter((feed) => Date.parse(feed.collected_at) < startedAtSecond)
    .map(({ id, collected_at }) => ({ id, collected_at }));
}

type Snapshot = Record<string, unknown> & { generated_at: string; feeds: (Record<string, unknown> & { id: string; collected_at: string })[] };

/** Whether the candidate differs from the published snapshot only by timestamps, none of which
 * would move forward by maxAgeHours or more. Article contents are covered by the shard checksums
 * in snapshot.json, and a feed becoming stale or recovering by its freshness_policy. */
export async function isPublishedCopyCurrent(published: string, candidate: string, maxAgeHours: number): Promise<boolean> {
  const [before, after] = await Promise.all([published, candidate].map(async (directory) =>
    JSON.parse(await readFile(path.join(directory, "snapshot.json"), "utf8")) as Snapshot));
  const withoutTimes = ({ generated_at: _generated, feeds, ...rest }: Snapshot) =>
    ({ ...rest, feeds: feeds.map(({ collected_at: _collected, ...feed }) => feed) });
  if (!isDeepStrictEqual(withoutTimes(before), withoutTimes(after))) return false;
  const times = (snapshot: Snapshot) => [snapshot.generated_at, ...snapshot.feeds.map((feed) => feed.collected_at)].map(Date.parse);
  const publishedTimes = times(before);
  return times(after).every((time, index) => time - publishedTimes[index] < maxAgeHours * 3_600_000);
}

async function summary(state: string, value: Record<string, unknown>): Promise<void> {
  const temporary = path.join(state, "last-run.json.tmp");
  await writeFile(temporary, JSON.stringify({ ...value, at: new Date().toISOString() }, null, 2), { mode: 0o600 });
  await rename(temporary, path.join(state, "last-run.json"));
}

interface Session {
  log: (message: string) => void;
  run: Run;
  request: GitHubRequest;
  wait: typeof waitForDeployment;
  work: string;
  cache: string;
  lock: string;
  checkout: string;
  cleanEnv: NodeJS.ProcessEnv;
  git: (args: string[], cwd?: string) => Promise<string>;
}

/** Takes the lock that every kind of run shares, so that only one publishes at a time. */
async function openSession(config: Config, dependencies: Dependencies): Promise<Session> {
  const log = (message: string) => (dependencies.log ?? console.log)(redact(message, config));
  const run: Run = dependencies.run ?? (async (command, args, options) => {
    try {
      const result = await execute(command, args, { ...options, timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024 });
      if (result.stderr.trim()) log(result.stderr.trim());
      return result.stdout.trim();
    } catch (error) {
      throw new Error(redact(`${command} failed: ${(error as Error).message}`, config));
    }
  });
  const request = dependencies.request ?? githubClient(config.githubToken);
  const wait = dependencies.wait ?? waitForDeployment;
  await directory(config.state);
  const work = path.join(config.state, "work");
  const home = path.join(config.state, "home");
  const cache = path.join(config.state, "cache");
  for (const dir of [work, home, cache]) await directory(dir);
  const lock = path.join(config.state, "publisher.lock");
  try { await mkdir(lock); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("A publisher is running, or a stale publisher.lock remains. Inspect Container Manager before removing the lock.");
    throw error;
  }
  const checkout = path.join(config.state, "checkout");
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8",
    NPM_CONFIG_CACHE: path.join(config.state, "npm-cache"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
  };
  const gitEnv: NodeJS.ProcessEnv = {
    ...cleanEnv, GIT_ASKPASS: askpass, PUBLISH_GITHUB_TOKEN: config.githubToken,
    GIT_AUTHOR_NAME: config.gitName, GIT_COMMITTER_NAME: config.gitName,
    GIT_AUTHOR_EMAIL: config.gitEmail, GIT_COMMITTER_EMAIL: config.gitEmail,
  };
  const git = (args: string[], cwd = checkout) => run("git", args, { cwd, env: gitEnv });
  return { log, run, request, wait, work, cache, lock, checkout, cleanEnv, git };
}

async function closeSession({ lock, log }: Session, failure: unknown): Promise<void> {
  try { await rmdir(lock); } catch (error) {
    if (!failure) throw error;
    log("Could not remove publisher.lock; inspect it before the next run.");
  }
}

/** Clones or fast-forwards the publishing checkout, refusing anything it doesn't recognize. */
async function refreshCheckout(config: Config, { log, run, request, checkout, git }: Session): Promise<void> {
  const remote = `https://github.com/${config.repository}.git`;
  // Fail early for an expired/revoked token, even though cloning the public repository is anonymous.
  await request(`/repos/${config.repository}`);
  if (!(await exists(checkout))) {
    await git(["clone", "--branch", "main", "--single-branch", "--", remote, checkout], config.state);
  }
  if ((await lstat(checkout)).isSymbolicLink()) throw new Error("Publishing checkout cannot be a symlink");
  if (await realpath(await git(["rev-parse", "--show-toplevel"])) !== await realpath(checkout)) throw new Error("Invalid publishing checkout root");
  if (await git(["remote", "get-url", "origin"]) !== remote) throw new Error("Publishing checkout has an unexpected origin");
  if (await git(["remote", "get-url", "--push", "origin"]) !== remote) throw new Error("Publishing checkout has an unexpected push origin");
  if (await git(["branch", "--show-current"]) !== "main") throw new Error("Publishing checkout must be on main");
  if (await git(["status", "--porcelain"])) throw new Error("Publishing checkout is dirty; inspect it rather than discarding changes");
  await git(["fetch", "origin", "main"]);
  // Runs before the fast-forward, which would fail if main moved past a stranded commit.
  await discardStrandedSnapshotCommits(git, log);
  await git(["merge", "--ff-only", "origin/main"]);
  if (await git(["rev-list", "--count", "origin/main..HEAD"]) !== "0") throw new Error("Unpushed commits remain; recover the previous push before starting another export");
}

const installValidator = ({ run, checkout, cleanEnv }: Session) =>
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: checkout, env: cleanEnv });

/** Commits what is staged, which must all be in the folder that belongs to the subject, and waits until it is live. */
async function pushAndWait(config: Config, { log, request, wait, git }: Session, subject: string): Promise<string> {
  const folder = ownCommits[subject];
  const files = (await git(["diff", "--cached", "--name-only"])).split("\n");
  if (files.some((file) => !file.startsWith(folder))) throw new Error(`Refusing to commit changes outside ${folder}`);
  await git(["commit", "-m", subject]);
  const revision = await git(["rev-parse", "HEAD"]);
  await git(["push", "origin", "HEAD:main"]);
  log(`Pushed ${revision}; waiting for the matching Pages deploy job.`);
  await wait(request, config.repository, revision);
  return revision;
}

export async function publish(config: Config, dependencies: Dependencies = {}): Promise<void> {
  const session = await openSession(config, dependencies);
  const { log, run, request, wait, work, cache, checkout, cleanEnv, git } = session;
  const destination = path.join(checkout, "data");
  let attempt: string | undefined;
  let failure: unknown;
  try {
    await refreshCheckout(config, session);
    if (!(await exists(path.join(checkout, "scripts/validate-data.ts")))) throw new Error("Merge the JSON-first reading-site PR before running the publisher");
    let previous = await exists(destination);
    if (previous) {
      if (!(await lstat(destination)).isDirectory() || (await lstat(destination)).isSymbolicLink()) throw new Error("Previous data must be a real directory");
      if (!(await exists(path.join(destination, "snapshot.json")))) throw new Error("Previous article snapshot is missing; restore it before publishing");
    } else if (!config.bootstrap) {
      throw new Error("No previous data exists. Set BOOTSTRAP_EXPORT=true only for the initial publication");
    }
    attempt = await mkdtemp(path.join(work, "run-"));
    const candidate = path.join(attempt, "data");
    log("Collecting a JSON snapshot; HTML and RSS are built by GitHub Actions.");
    const collectionStartedAt = new Date();
    const args = ["--export", candidate];
    if (previous) args.push("--previous", destination);
    const output = await run("scholarly-rss-feed", args, {
      cwd: config.state,
      env: { ...cleanEnv, GSRF_CONFIG: "/config/feeds.toml", GSRF_CACHE_DIR: cache, GSRF_PROVIDER: "openalex", GSRF_MAILTO: config.mailto, GSRF_OPENALEX_API_KEY: config.openalexKey, ...config.model },
    });
    if (output) log(output);
    const staleFeeds = await findStaleFeeds(path.join(candidate, "snapshot.json"), collectionStartedAt);
    // Only listed when present, so a fully refreshed run's summary is unchanged.
    const staleSummary = staleFeeds.length ? { stale_feeds: staleFeeds } : {};
    for (const feed of staleFeeds) {
      log(`WARNING: feed ${feed.id} failed to refresh and was republished as collected at ${feed.collected_at}; see the STALE FEED lines above.`);
    }
    await installValidator(session);
    await run("node", ["scripts/validate-data.ts", candidate], {
      cwd: checkout, env: { ...cleanEnv, PREVIOUS_DATA: previous ? destination : "", ALLOW_FEED_SHRINK: String(config.allowShrink) },
    });
    if (config.mode === "prepare") {
      const previousSummary = path.join(config.state, "last-run.json");
      if (await exists(previousSummary)) {
        const old: unknown = JSON.parse(await readFile(previousSummary, "utf8"));
        if (old && typeof old === "object" && "status" in old && old.status === "prepared" && "attempt" in old && typeof old.attempt === "string" && old.attempt !== attempt) {
          await removeRun(old.attempt, work);
        }
      }
      await summary(config.state, { status: "prepared", attempt, output: candidate, ...staleSummary });
      log(`Prepared and validated ${candidate}. Nothing was committed, pushed, or deployed. Set PUBLISH_MODE=publish when ready.`);
      return;
    }
    // UI code can change during collection. Refresh the data handoff against main
    // and validate against that version's schema without overwriting source changes.
    await git(["fetch", "origin", "main"]);
    await git(["merge", "--ff-only", "origin/main"]);
    previous = await exists(destination);
    await installValidator(session);
    await run("node", ["scripts/validate-data.ts", candidate], {
      cwd: checkout, env: { ...cleanEnv, PREVIOUS_DATA: previous ? destination : "", ALLOW_FEED_SHRINK: String(config.allowShrink) },
    });
    if (previous && config.unchangedHours > 0 && await isPublishedCopyCurrent(destination, candidate, config.unchangedHours)) {
      const revision = await git(["rev-parse", "HEAD"]);
      let deployed = true;
      try { await wait(request, config.repository, revision); } catch (error) {
        // Publishing starts a new build, which is how a failed deployment has always recovered.
        deployed = false;
        log(`Only timestamps changed, but the published revision's deployment could not be confirmed; publishing again. ${(error as Error).message}`);
      }
      if (deployed) {
        await summary(config.state, { status: "unchanged", revision, ...staleSummary });
        log(`Only timestamps changed, so nothing was published; the deployment of ${revision} was confirmed.`);
        await removeRun(attempt, work);
        return;
      }
    }
    const backup = path.join(attempt, "previous-data");
    if (previous) await rename(destination, backup);
    try { await rename(candidate, destination); } catch (error) {
      if (previous) await rename(backup, destination);
      throw error;
    }
    await git(["add", "--", "data"]);
    // An empty staged diff is a normal no-op, unlike a failed command.
    const diff = await git(["diff", "--cached", "--name-only"]);
    if (!diff) {
      const revision = await git(["rev-parse", "HEAD"]);
      await wait(request, config.repository, revision);
      await summary(config.state, { status: "unchanged", revision, ...staleSummary });
      log("No public snapshot changes; the existing revision's deployment was confirmed.");
    } else {
      const revision = await pushAndWait(config, session, snapshotCommitSubject);
      await summary(config.state, { status: "deployed", revision, ...staleSummary });
      log(`Snapshot ${revision} deployed successfully.`);
    }
    await removeRun(attempt, work);
  } catch (error) {
    failure = error;
    try {
      await summary(config.state, { status: "failed", attempt, message: redact((error as Error).message, config) });
    } catch (summaryError) {
      log(`Could not save failure summary: ${(summaryError as Error).message}`);
    }
    log(`Publication failed. ${attempt ? `Inspect ${attempt}. ` : ""}The last successful Pages deployment is not replaced by a failed export or validation.`);
    throw error;
  } finally {
    await closeSession(session, failure);
  }
}

/** Publishes the finished pages waiting in the explainers folder, without collecting papers.
 * Published files move to its "published" subfolder, so deleting a page from the site is final.
 * A page the reader refuses moves to "rejected", so it can't hold up the others. */
export async function publishExplainers(config: Config, dependencies: Dependencies = {}): Promise<void> {
  const session = await openSession(config, dependencies);
  const { log, run, checkout, cleanEnv, git, request, wait } = session;
  const moveTo = async (folder: string, name: string) => {
    await directory(path.join(config.explainers, folder));
    await rename(path.join(config.explainers, name), path.join(config.explainers, folder, name));
  };
  let attempt: string | undefined;
  let failure: unknown;
  try {
    const waiting = (await readdir(config.explainers, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".html")).map((entry) => entry.name).sort();
    if (!waiting.length) { log("No explainers are waiting."); return; }
    await refreshCheckout(config, session);
    if (!(await exists(path.join(checkout, "scripts/validate-explainers.ts")))) throw new Error("The reading site does not accept explainers yet; update it first");
    await installValidator(session);
    attempt = await mkdtemp(path.join(session.work, "run-"));
    const checked = new Map<string, string>();
    const refused: string[] = [];
    for (const [index, name] of waiting.entries()) {
      // Checked on a copy, so what is committed is exactly what was checked.
      const folder = path.join(attempt, String(index));
      await mkdir(folder);
      await copyFile(path.join(config.explainers, name), path.join(folder, name));
      try {
        await run("node", ["scripts/validate-explainers.ts", folder], { cwd: checkout, env: cleanEnv });
        checked.set(name, path.join(folder, name));
      } catch (error) {
        refused.push(`${name}: ${(error as Error).message}`);
        if (config.mode === "publish") await moveTo("rejected", name);
      }
    }
    if (config.mode === "prepare") {
      log(`Checked ${waiting.length} explainer(s). Nothing was committed or pushed. Set PUBLISH_MODE=publish when ready.`);
    } else if (checked.size) {
      const destination = path.join(checkout, "explainers");
      await directory(destination);
      for (const [name, file] of checked) await copyFile(file, path.join(destination, name));
      await git(["add", "--", "explainers"]);
      if (await git(["diff", "--cached", "--name-only"])) await pushAndWait(config, session, explainerCommitSubject);
      // Pushed before, but that run may have failed before the page went live.
      else await wait(request, config.repository, await git(["rev-parse", "HEAD"]));
      for (const name of checked.keys()) await moveTo("published", name);
      log(`Published ${[...checked.keys()].join(", ")}.`);
    }
    if (refused.length) throw new Error(`The reading site refused ${refused.length} explainer(s):\n${refused.join("\n")}`);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (attempt) await removeRun(attempt, session.work);
    await closeSession(session, failure);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv[2] === "--help") {
    console.log("One-shot reading publisher. Configure publisher.env and the read-only secrets.env credentials file. PUBLISH_MODE=prepare is the default; publish commits, pushes, and verifies Pages deployment. With --explainers it publishes only the pages waiting in EXPLAINERS_DIR.");
  } else {
    let config: Config | undefined;
    try {
      const [flag, ...rest] = process.argv.slice(2);
      if (rest.length || (flag !== undefined && flag !== "--explainers")) throw new Error("The only argument is --explainers; other configuration is supplied through publisher.env");
      process.umask(0o077);
      config = await loadConfig(process.env);
      await (flag ? publishExplainers(config) : publish(config));
    } catch (error) {
      const message = (error as Error).message;
      console.error(config ? redact(message, config) : message);
      process.exitCode = 1;
    }
  }
}
