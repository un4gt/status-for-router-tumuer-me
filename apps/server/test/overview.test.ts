import { describe, expect, test } from 'bun:test';
import { insertResult, saveSelection, updateCheckSettings } from '../src/db';
import { getOverview } from '../src/overview';
import type { OverviewHistory } from '../src/overviewSamples';
import { fixture } from './helpers';

const NOW = Date.parse('2026-11-04T00:00:00.000Z');
const HOUR = 3600_000;

function seedNetwork(services: ReturnType<typeof fixture>, checkId: string, region: string, latencies: number[], successes: number[]) {
	latencies.forEach((latency, index) => {
		insertResult(services, {
			check_id: checkId,
			ts: NOW - (index + 1) * HOUR,
			success: successes[index] as 0 | 1,
			status_code: successes[index] ? 200 : 503,
			latency_ms: latency,
			region_id: region,
			source: 'globalping',
		});
	});
}

describe('overview aggregation', () => {
	test('rolling aggregates match a fresh scan after expiry, late data and historical changes', () => {
		const services = fixture({ monitoringMode: 'live' });
		const history: OverviewHistory = new Map();
		const start = NOW - 7 * 24 * HOUR;
		const sample = { check_id: 'net:root', region_id: 'tokyo', source: 'globalping', success: 1 } as const;
		const compare = (now: number) => {
			const incremental = getOverview(services, '7d', now, undefined, history);
			expect(incremental).toEqual(getOverview(services, '7d', now));
			return history.get('7d')!.samples;
		};
		insertResult(services, { ...sample, ts: start, latency_ms: 900 });
		insertResult(services, { ...sample, ts: start + 1000, latency_ms: 10 });
		insertResult(services, { ...sample, ts: NOW, latency_ms: null });
		insertResult(services, { ...sample, ts: NOW + 1000, latency_ms: 20 });
		const initial = compare(NOW);
		insertResult(services, { ...sample, ts: NOW - HOUR, latency_ms: 10 });
		insertResult(services, { ...sample, ts: start + 1, latency_ms: 700 });
		insertResult(services, { ...sample, ts: NOW + 500, latency_ms: 30 });
		expect(compare(NOW + 1000)).toBe(initial);
		services.db.query('UPDATE results SET latency_ms=500 WHERE ts=?').run(NOW);
		expect(compare(NOW + 1000)).not.toBe(initial);
		const removed = services.db.query<{ id: number }, [number]>('SELECT id FROM results WHERE ts=?').get(NOW)!;
		services.db.query('DELETE FROM results WHERE ts=?').run(NOW);
		compare(NOW + 1000);
		services.db.query(
			"INSERT INTO results(id,check_id,ts,source,region_id,success,latency_ms) VALUES(?,'net:root',?,'globalping','tokyo',1,600)",
		).run(removed.id, NOW);
		compare(NOW + 1000);
		compare(NOW);
	});
	test('aggregates unified and per-region model health with p95 and worst-region status', () => {
		const services = fixture({ monitoringMode: 'live' });
		saveSelection(services, [{ model: 'embed', type: 'model' }]);
		updateCheckSettings(services, 'model:embed', { interval_seconds: 900 });
		const modelId = 'model:embed';
		for (const [region, latencies, successes] of [
			['shanghai', [100, 200, 300], [1, 1, 1]],
			['tokyo', [110, 210, 310], [1, 0, 0]],
			['siliconvalley', [120, 220, 320], [1, 1, 1]],
		] as const) {
			latencies.forEach((latency, index) => {
				insertResult(services, {
					check_id: modelId,
					ts: NOW - (index + 1) * HOUR,
					success: successes[index],
					status_code: 200,
					latency_ms: latency,
					region_id: region,
					source: 'cloudprobe',
				});
			});
		}
		// Old direct-probe data must not leak into the live overview.
		insertResult(services, {
			check_id: modelId,
			ts: NOW - HOUR,
			success: 1,
			status_code: 200,
			latency_ms: 1,
			region_id: 'shanghai',
			source: 'local',
		});

		const overview = getOverview(services, '5h', NOW);
		const model = overview.models.find((item) => item.id === modelId)!;
		expect(model.availability).toBeCloseTo(7 / 9, 6);
		expect(model.regions.shanghai.availability).toBe(1);
		expect(model.regions.tokyo.availability).toBeCloseTo(1 / 3, 6);
		expect(model.regions.tokyo.status).toBe('outage');
		expect(model.status).toBe('outage');
		expect(model.p95_ms).toBe(320);
		expect(model.regions.shanghai.p95_ms).toBe(300);
		expect(model.probe_interval_ms).toBe(900_000);
		expect(model.series.series.length).toBeGreaterThan(0);
		expect(overview.gateway.endpoints[0].probe_interval_ms).toBe(300_000);
	});

	test('separates no-data regions from failures and computes gateway region p95', () => {
		const services = fixture({ monitoringMode: 'live' });
		seedNetwork(services, 'net:root', 'shanghai', [68, 70, 72], [1, 1, 0]);
		seedNetwork(services, 'net:root', 'tokyo', [32, 34, 36], [1, 1, 1]);
		// Beijing intentionally has no samples in this window.
		const overview = getOverview(services, '5h', NOW);
		const shanghai = overview.gateway.regions.find((region) => region.id === 'shanghai')!;
		const tokyo = overview.gateway.regions.find((region) => region.id === 'tokyo')!;
		const beijing = overview.gateway.regions.find((region) => region.id === 'beijing')!;
		expect(shanghai.availability).toBeCloseTo(2 / 3, 6);
		expect(shanghai.status).toBe('outage');
		expect(tokyo.status).toBe('operational');
		expect(tokyo.p95_ms).toBe(36);
		expect(beijing.availability).toBeNull();
		expect(beijing.status).toBe('unknown');
		expect(overview.gateway.availability).toBeCloseTo(5 / 6, 6);
		expect(overview.gateway.status).toBe('outage');
	});

	test('returns an empty but well-shaped overview when no results exist', () => {
		const services = fixture({ monitoringMode: 'live' });
		const overview = getOverview(services, '24h', NOW);
		expect(overview.gateway.status).toBe('unknown');
		expect(overview.gateway.availability).toBeNull();
		expect(overview.gateway.endpoints.map((endpoint) => endpoint.id)).toEqual(['net:health', 'net:models', 'net:root']);
		expect(overview.models).toEqual([]);
		expect(overview.sources.cloudprobe.configured).toBe(false);
	});

	test('computes global and regional p95 with the original frequency of repeated latencies', () => {
		const services = fixture({ monitoringMode: 'live' });
		seedNetwork(services, 'net:root', 'tokyo', new Array(19).fill(100), new Array(19).fill(1));
		seedNetwork(services, 'net:health', 'tokyo', [1000], [0]);
		saveSelection(services, [{ model: 'repeat', type: 'model' }]);
		for (let index = 0; index < 20; index++) {
			insertResult(services, {
				check_id: 'model:repeat',
				ts: NOW - index * 1000,
				success: index < 19 ? 1 : 0,
				latency_ms: index < 19 ? 100 : 1200,
				source: 'cloudprobe',
				region_id: index < 19 ? 'tokyo' : 'beijing',
			});
		}
		const overview = getOverview(services, '24h', NOW);
		expect(overview.gateway.regions.find((region) => region.id === 'tokyo')!.p95_ms).toBe(100);
		expect(overview.gateway.endpoints.find((endpoint) => endpoint.id === 'net:health')!.regions.tokyo.p95_ms).toBe(1000);
		expect(overview.models[0]).toMatchObject({
			p95_ms: 100,
			regions: { tokyo: { p95_ms: 100 }, beijing: { p95_ms: 1200 } },
		});
	});
});
