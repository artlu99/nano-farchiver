/**
 * Per-run state that used to live in module globals (jobs/read.ts
 * `missingCastHashes` + `userCache`), bundled with the data backend. Module
 * globals are cross-request state in a Worker — everything jobs/ does now
 * goes through a context; the default context keeps the old single-process
 * behavior until cutover.
 */
import type { Conversation } from "@neynar/nodejs-sdk/build/api";
import { SqliteArchiveData } from "./data/sqlite";
import { StoreArchiveData } from "./data/store";
import type { ArchiveData } from "./data/types";
import type { User } from "./lib/helpers";
import { FsRenderSink, type RenderSink, StoreRenderSink } from "./sink";
import { S3Store, s3ConfigFromEnv } from "./store/s3";
import type { ArchiveStore } from "./store/types";

export interface RunContext {
	readonly data: ArchiveData;
	readonly missingCastHashes: Set<string>;
	readonly userCache: Map<number, User>;
	/** Render target: local out/ root for SQLite, bucket objects for store. */
	readonly out: (root: string) => RenderSink;
	/**
	 * Within-run upstream memos (feed / replies / conversation responses).
	 * They used to be module globals in lib/neynar.ts, which in a Worker
	 * isolate would serve every later tick the first tick's feed snapshot.
	 */
	readonly feedCache: Map<number, string>;
	readonly repliesCache: Map<number, string>;
	readonly conversationCache: Map<string, string>;
	/** Conversations being fetched right now, shared by every concurrent asker. */
	readonly conversationInFlight: Map<string, Promise<Conversation>>;
	/**
	 * Hashes THIS run has written off as "not found upstream" (getCasts, on
	 * one answer that omitted them). Self-heal runs in the same run and must
	 * not take such a tombstone — written moments earlier, on that one
	 * answer — as proof that a cast is gone.
	 */
	readonly goneUpstreamThisRun: Set<string>;
}

/** Fresh per-run scratch space — nothing here may outlive a run. */
const runCaches = () => ({
	missingCastHashes: new Set<string>(),
	userCache: new Map<number, User>(),
	feedCache: new Map<number, string>(),
	repliesCache: new Map<number, string>(),
	conversationCache: new Map<string, string>(),
	conversationInFlight: new Map<string, Promise<Conversation>>(),
	goneUpstreamThisRun: new Set<string>(),
});

export const createSqliteRunContext = (): RunContext => ({
	data: new SqliteArchiveData(),
	...runCaches(),
	out: (root: string) => new FsRenderSink(root),
});

export const createStoreRunContext = (store: ArchiveStore): RunContext => ({
	data: new StoreArchiveData(store),
	...runCaches(),
	out: () => new StoreRenderSink(store),
});

/**
 * The production backend: the bucket, for a caller that is not handed a
 * context built on the store it holds the run lock on (`doIt`'s default).
 * Executors build theirs with `createStoreRunContext(store)` instead. The
 * local SQLite backend remains available as `createSqliteRunContext()` for
 * tests and local experiments only.
 */
export const runtimeContext = (): RunContext =>
	createStoreRunContext(new S3Store(s3ConfigFromEnv()));

let defaultContext: RunContext | undefined;

/**
 * The implicit context for call sites that don't pass one (server.ts, purge,
 * backup, existing tests). Safe to memoize: SqliteArchiveData methods resolve
 * `getDb()` per call, so `initDb(":memory:")` in tests keeps working.
 */
export const defaultRunContext = (): RunContext =>
	(defaultContext ??= createSqliteRunContext());
