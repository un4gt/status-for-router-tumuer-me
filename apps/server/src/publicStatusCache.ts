import type { Services } from './db';
import { computeSchedulerTickSeconds } from './intervals';
import { createLongOverview, HISTORICAL_WINDOWS, type LongWindow } from './longOverview';
import { getOverview, type OverviewResponse } from './overview';
import { getSummary, getSummaryCheckSettings, type WindowKey } from './summary';
import { getBucketMs } from './timeseries';

type Snapshot = {
	db: Services['db'];
	changes: number;
	dataVersion: number;
	expiresAt: number;
	checkSettings: string;
	summary: ReturnType<typeof getSummary>;
	overviews: Map<WindowKey, OverviewResponse>;
};

type HistoricalRefresh = ReturnType<ReturnType<typeof createLongOverview>['load']>;
const MAX_HISTORICAL_STALE_MS = 10 * 60 * 1000;
// A visible page polls every minute. Allow one missed poll before stopping prefetch.
const HISTORICAL_ACTIVE_MS = 2 * 60 * 1000;

export function createPublicStatusCache(services: Services, clock = Date.now) {
	let snapshot: Snapshot | undefined;
	const longOverview = services.db.filename && services.db.filename !== ':memory:' ? createLongOverview(services) : undefined;
	const previousLongWindows = new Map<LongWindow, { overview: OverviewResponse; snapshot: Snapshot }>();
	const pendingLongWindows = new Map<LongWindow, { snapshot: Snapshot; result: HistoricalRefresh }>();
	const lastRequestedAt = new Map<LongWindow, number>();
	let closed = false;

	function readSnapshot<T>(read: (current: Snapshot) => T): T {
		const { db } = services;
		const now = clock();
		const canCache = !db.inTransaction;
		return db.transaction(() => {
			// Detect both local writes and commits made through a separate SQLite connection.
			const { changes, dataVersion } = db
				.query<{ changes: number; dataVersion: number }, []>(
					'SELECT total_changes() AS changes, data_version AS dataVersion FROM pragma_data_version',
				)
				.get()!;
			if (
				canCache &&
				snapshot?.db === db &&
				snapshot.changes === changes &&
				snapshot.dataVersion === dataVersion &&
				now >= snapshot.summary.generated_at &&
				now < snapshot.expiresAt
			) {
				return read(snapshot);
			}

			const tickMs = computeSchedulerTickSeconds(services) * 1000;
			const untilNextTick = tickMs - (now % tickMs);
			// Keep rolling ranges moving even when the next scheduled check is far away.
			const expiresAt = now + Math.min(untilNextTick, getBucketMs('5h'));
			const summary = getSummary(services, now);
			const current: Snapshot = {
				db,
				changes,
				dataVersion,
				expiresAt,
				checkSettings: getSummaryCheckSettings(summary),
				summary,
				overviews: new Map(),
			};
			const result = read(current);
			if (canCache) {
				snapshot = current;
				// The previous response may be served during refresh only if its
				// check configurations still match the currently committed ones.
				for (const [window, previous] of previousLongWindows) {
					if (current.db !== previous.snapshot.db || current.checkSettings !== previous.snapshot.checkSettings) {
						previousLongWindows.delete(window);
					}
				}
			}
			return result;
		})();
	}

	function buildOverview(current: Snapshot, window: WindowKey) {
		const cached = current.overviews.get(window);
		if (cached) return cached;
		const overview = getOverview(services, window, current.summary.generated_at, current.summary);
		current.overviews.set(window, overview);
		return overview;
	}

	async function overview(window: WindowKey, waitForFresh = false): Promise<OverviewResponse> {
		if (closed) throw new Error('Public status cache is closed');
		if (!longOverview || services.db.inTransaction || (window !== '7d' && window !== '30d')) {
			return readSnapshot((current) => buildOverview(current, window));
		}
		if (!waitForFresh) lastRequestedAt.set(window, clock());
		const current = readSnapshot((value) => value);
		const cached = previousLongWindows.get(window);
		const usable =
			cached &&
			cached.overview.generated_at <= current.summary.generated_at &&
			clock() - cached.overview.generated_at <= MAX_HISTORICAL_STALE_MS;
		// Keep requests moving while one reader refreshes each historical window.
		if (cached?.snapshot === current) return cached.overview;
		let pending = pendingLongWindows.get(window);
		if (!pending) {
			const result = longOverview.load(window, current.summary.generated_at)
				.then((result) => {
					if (!closed && snapshot?.db === current.db && snapshot.checkSettings === result.checkSettings) {
						previousLongWindows.set(window, { overview: result.overview, snapshot: current });
					}
					return result;
				})
				.finally(() => pendingLongWindows.delete(window));
			pending = { snapshot: current, result };
			pendingLongWindows.set(window, pending);
			if (usable && !waitForFresh) void result.catch(() => console.error(`Unable to refresh the ${window} status overview`));
		}
		if (usable && !waitForFresh) return cached.overview;
		if (pending.snapshot === current) {
			const result = await pending.result;
			if (closed) throw new Error('Public status cache is closed');
			const latest = readSnapshot((value) => value);
			if (latest.db === current.db && latest.checkSettings === result.checkSettings) return result.overview;
			return overview(window, waitForFresh);
		}
		await pending.result;
		return overview(window, waitForFresh);
	}

	return {
		summary: () => readSnapshot(({ summary }) => summary),
		overview,
		refreshHistorical: () => {
			if (!longOverview || closed) return;
			const now = clock();
			const active = HISTORICAL_WINDOWS.filter((window) => {
				const last = lastRequestedAt.get(window);
				return last !== undefined && now >= last && now - last < HISTORICAL_ACTIVE_MS;
			});
			if (!active.length) return;
			return Promise.all(active.map((window) => overview(window, true)))
				.catch(() => console.error('Unable to refresh historical status overviews'));
		},
		close: () => {
			closed = true;
			return longOverview?.close();
		},
	};
}
