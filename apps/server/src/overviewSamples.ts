import { getMeta, type ResultRow, type Services } from './db';
import type { SeriesPoint } from './overview';
import type { WindowKey } from './summary';

type Sample = Pick<ResultRow, 'check_id' | 'source' | 'region_id' | 'ts' | 'success' | 'latency_ms'>;
type SampleChecks = Map<string, { provider: string; bucketMs: number }>;
type Bucket = { total: number; success: number; latencySum: number; latencyCount: number };
type LatencyCounts = Map<number, number>;
type Region = { buckets: Map<number, Bucket>; latencies: LatencyCounts };
type Samples = Map<string, Map<string, Region>>;
type History = {
	from: number;
	to: number;
	lastId: number;
	revision: string | null;
	settings: string;
	samples: Samples;
};

export type OverviewHistory = Map<WindowKey, History>;

function updateSamples(
	samples: Samples,
	rows: Iterable<Sample>,
	checks: SampleChecks,
	delta: 1 | -1,
) {
	for (const row of rows) {
		const check = checks.get(row.check_id);
		if (!check || check.provider !== row.source) continue;
		let regions = samples.get(row.check_id);
		if (!regions) {
			regions = new Map();
			samples.set(row.check_id, regions);
		}
		let region = regions.get(row.region_id);
		if (!region) {
			region = { buckets: new Map(), latencies: new Map() };
			regions.set(row.region_id, region);
		}
		const ts = Math.trunc(row.ts / check.bucketMs) * check.bucketMs;
		let bucket = region.buckets.get(ts);
		if (!bucket) {
			bucket = { total: 0, success: 0, latencySum: 0, latencyCount: 0 };
			region.buckets.set(ts, bucket);
		}
		bucket.total += delta;
		bucket.success += delta * row.success;
		const latency = row.latency_ms;
		if (latency !== null) {
			bucket.latencySum += delta * latency;
			bucket.latencyCount += delta;
			const count = (region.latencies.get(latency) ?? 0) + delta;
			if (count === 0) region.latencies.delete(latency);
			else region.latencies.set(latency, count);
		}
		if (bucket.total === 0) region.buckets.delete(ts);
		if (!region.buckets.size) regions.delete(row.region_id);
		if (!regions.size) samples.delete(row.check_id);
	}
}

const COLUMNS = 'SELECT check_id, source, region_id, ts, success, latency_ms FROM results';

export function loadOverviewSamples(
	{ db }: Pick<Services, 'db'>,
	window: WindowKey,
	from: number,
	to: number,
	checks: SampleChecks,
	history?: OverviewHistory,
) {
	const previous = history?.get(window);
	const settings = history ? JSON.stringify([...checks]) : '';
	const revision = history ? getMeta({ db }, 'results:history_revision') : null;
	const lastId = history ? db.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM results').get()!.id : 0;
	const byTime = COLUMNS + ' INDEXED BY idx_results_overview';
	let samples: Samples;
	// Only the worker reuses aggregates. Its read transaction covers both the
	// watermark and the rows. Never reuse partially updated state after an error.
	history?.delete(window);
	if (
		previous &&
		previous.settings === settings &&
		revision !== null &&
		previous.revision === revision &&
		from >= previous.from &&
		from <= previous.to &&
		to >= previous.to &&
		lastId >= previous.lastId
	) {
		samples = previous.samples;
		// Remove only rows that were present in the old inclusive window.
		const expired = db.query<Sample, [number, number, number]>(
			byTime + ' WHERE ts >= ? AND ts < ? AND id <= ?',
		);
		updateSamples(samples, expired.iterate(previous.from, from, previous.lastId), checks, -1);
		// Old rows with future timestamps may now be inside the window.
		const entering = db.query<Sample, [number, number, number]>(
			byTime + ' WHERE ts > ? AND ts <= ? AND id <= ?',
		);
		updateSamples(samples, entering.iterate(previous.to, to, previous.lastId), checks, 1);
		// Read appends by rowid, including late or backfilled observations.
		const appended = db.query<Sample, [number, number, number]>(
			COLUMNS + ' NOT INDEXED WHERE id > ? AND ts >= ? AND ts <= ?',
		);
		updateSamples(samples, appended.iterate(previous.lastId, from, to), checks, 1);
	} else {
		samples = new Map();
		const initial = db.query<Sample, [number, number]>(byTime + ' WHERE ts >= ? AND ts <= ?');
		updateSamples(samples, initial.iterate(from, to), checks, 1);
	}
	history?.set(window, { from, to, lastId, revision, settings, samples });
	return samples;
}

function percentile95(counts: LatencyCounts): number {
	let samples = 0;
	for (const count of counts.values()) samples += count;
	let rank = Math.ceil(samples * 0.95);
	for (const latency of Float64Array.from(counts.keys()).sort()) {
		rank -= counts.get(latency)!;
		if (rank <= 0) return Math.round(latency);
	}
	throw new Error('Cannot calculate p95 without latency samples');
}

export function summarizeSamples(samples: Samples, networkIds: Set<string>) {
	const series = new Map<string, Map<string, SeriesPoint[]>>();
	const checkRegion = new Map<string, Map<string, number>>();
	const check = new Map<string, number>();
	const headCounts = new Map<string, LatencyCounts>();
	for (const [id, regions] of samples) {
		const points = new Map<string, SeriesPoint[]>();
		const regionalP95 = new Map<string, number>();
		const modelCounts: LatencyCounts = new Map();
		for (const [regionId, { buckets, latencies }] of regions) {
			const list: SeriesPoint[] = [];
			for (const [ts, bucket] of buckets) {
				list.push({
					ts,
					total_count: bucket.total,
					success_count: bucket.success,
					availability: bucket.success / bucket.total,
					avg_latency_ms: bucket.latencyCount ? Math.round(bucket.latencySum / bucket.latencyCount) : null,
				});
			}
			points.set(regionId, list.sort((a, b) => a.ts - b.ts));
			if (!latencies.size) continue;
			regionalP95.set(regionId, percentile95(latencies));
			// Model percentiles combine regions. Gateway cards combine endpoints within a region.
			let combined = modelCounts;
			if (networkIds.has(id)) {
				if (!headCounts.has(regionId)) headCounts.set(regionId, new Map());
				combined = headCounts.get(regionId)!;
			}
			for (const [latency, count] of latencies) combined.set(latency, (combined.get(latency) ?? 0) + count);
		}
		series.set(id, points);
		checkRegion.set(id, regionalP95);
		if (modelCounts.size) check.set(id, percentile95(modelCounts));
	}
	const headRegion = new Map<string, number>();
	for (const [id, counts] of headCounts) headRegion.set(id, percentile95(counts));
	return { series, checkRegion, check, headRegion };
}
