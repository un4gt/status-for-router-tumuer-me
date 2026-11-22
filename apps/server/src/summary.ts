import { listChecks, type Services } from './db';

export type WindowKey = '5h' | '24h' | '7d' | '30d';
export type AvailabilityStats = { success_count: number; total_count: number; availability: number | null };

const HOUR_MS = 3_600_000;
const WINDOWS: Record<WindowKey, number> = {
	'5h': 5 * HOUR_MS,
	'24h': 24 * HOUR_MS,
	'7d': 7 * 24 * HOUR_MS,
	'30d': 30 * 24 * HOUR_MS,
};
const WINDOWS_LONGEST_FIRST = ['30d', '7d', '24h', '5h'] as const;

type Counts = Pick<AvailabilityStats, 'success_count' | 'total_count'>;
type RegionCounts = Counts & { check_id: string; region_id: string };
type LastResult = { check_id: string; region_id: string; ts: number; success: number; latency_ms: number | null };

export function getWindowStarts(nowMs = Date.now()) {
	return {
		nowMs,
		starts: {
			'5h': nowMs - WINDOWS['5h'],
			'24h': nowMs - WINDOWS['24h'],
			'7d': nowMs - WINDOWS['7d'],
			'30d': nowMs - WINDOWS['30d'],
		},
	};
}

export function emptyStats(): Record<WindowKey, AvailabilityStats> {
	return {
		'5h': { success_count: 0, total_count: 0, availability: null },
		'24h': { success_count: 0, total_count: 0, availability: null },
		'7d': { success_count: 0, total_count: 0, availability: null },
		'30d': { success_count: 0, total_count: 0, availability: null },
	};
}

function availability({ success_count, total_count }: Counts): AvailabilityStats {
	return { success_count, total_count, availability: total_count > 0 ? success_count / total_count : null };
}

export function getSummary(services: Pick<Services, 'db'>, now = Date.now()) {
	const { db } = services;
	const { starts } = getWindowStarts(now);
	const checks = listChecks(services);
	if (checks.length === 0) return { generated_at: now, checks: [] };

	const statsByCheck = new Map<string, Map<string, Record<WindowKey, AvailabilityStats>>>();

	// The leading partial hour uses raw rows to preserve the exact rolling window.
	const countByRegion = db.query<RegionCounts, [number, number, number]>(
		`WITH counts AS (
			SELECT h.check_id, h.region_id, SUM(h.total_count) AS total_count, SUM(h.success_count) AS success_count
			FROM result_hourly_counts h
			JOIN checks c ON c.id = h.check_id AND c.provider = h.source
			WHERE h.hour >= ?
			GROUP BY h.check_id, h.region_id
			UNION ALL
			SELECT r.check_id, r.region_id, COUNT(*), SUM(r.success)
			FROM results r INDEXED BY idx_results_ts
			JOIN checks c ON c.id = r.check_id AND c.provider = r.source
			WHERE r.ts >= ? AND r.ts < ?
			GROUP BY r.check_id, r.region_id
		)
		SELECT check_id, region_id, SUM(total_count) AS total_count, SUM(success_count) AS success_count
		FROM counts GROUP BY check_id, region_id ORDER BY check_id, region_id`,
	);
	for (const window of WINDOWS_LONGEST_FIRST) {
		const from = starts[window];
		const firstFullHour = Math.ceil(from / HOUR_MS);
		for (const row of countByRegion.all(firstFullHour, from, firstFullHour * HOUR_MS)) {
			let byRegion = statsByCheck.get(row.check_id);
			if (!byRegion) statsByCheck.set(row.check_id, (byRegion = new Map()));
			let stats = byRegion.get(row.region_id);
			if (!stats) byRegion.set(row.region_id, (stats = emptyStats()));
			stats[window] = availability(row);
		}
	}

	const latest = db.query<LastResult, [string, string, string, number]>(
		`SELECT check_id, region_id, ts, success, latency_ms FROM results
		WHERE check_id = ?1 AND source = ?2 AND region_id = ?3 AND ts = (
			SELECT MAX(ts) FROM results WHERE check_id = ?1 AND source = ?2 AND region_id = ?3 AND ts >= ?4
		)
		ORDER BY id`,
	);
	const summaries = checks.map((check) => {
		const stats = emptyStats();
		const byRegion = statsByCheck.get(check.id) ?? new Map<string, Record<WindowKey, AvailabilityStats>>();
		const lastByRegion: Array<[string, LastResult]> = [];
		let last: LastResult | null = null;
		for (const [regionId, regionalStats] of byRegion) {
			for (const window of WINDOWS_LONGEST_FIRST) {
				stats[window].total_count += regionalStats[window].total_count;
				stats[window].success_count += regionalStats[window].success_count;
			}
			const results = latest.all(check.id, check.provider, regionId, starts['30d']);
			if (results.length === 0) continue;
			// A historical import may contain several rows at the same timestamp.
			lastByRegion.push([regionId, results.at(-1)!]);
			const first = results[0];
			if (!last || first.ts > last.ts) last = first;
		}
		for (const window of WINDOWS_LONGEST_FIRST) stats[window] = availability(stats[window]);
		const lastStatus: 'success' | 'failure' | null = last ? (last.success === 1 ? 'success' : 'failure') : null;
		return {
			id: check.id,
			type: check.type,
			target: check.target,
			model: check.model,
			enabled: check.enabled === 1,
			provider: check.provider,
			interval_seconds: check.interval_seconds,
			last_checked_at: last?.ts ?? null,
			last_status: lastStatus,
			stats,
			stats_by_region: Object.fromEntries(byRegion),
			last_by_region: Object.fromEntries(lastByRegion),
		};
	});
	return { generated_at: now, checks: summaries };
}

export function getSummaryCheckSettings({ checks }: ReturnType<typeof getSummary>) {
	return JSON.stringify(checks.map(({ id, type, target, model, enabled, provider, interval_seconds }) => [
		id, type, target, model, enabled, provider, interval_seconds,
	]));
}
