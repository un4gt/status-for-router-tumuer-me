import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { loadConfig, parseIntervalSeconds, PROJECT_ROOT } from '../src/config';
import {
	deleteCheck,
	getCheckById,
	initializeChecks,
	insertResult,
	listChecks,
	openDatabase,
	saveSelection,
	updateCheckSettings,
} from '../src/db';
import { getSummary } from '../src/summary';
import { getBucketMs, getTimeseries } from '../src/timeseries';
import { createPublicStatusCache } from '../src/publicStatusCache';
import { fixture, temporaryDirectory } from './helpers';

describe('configuration and SQLite', () => {
	test('requires configured credentials and preserves supported interval formats', () => {
		expect(() => loadConfig({})).toThrow('ADMIN_USERNAME');
		expect(() => loadConfig({ ADMIN_USERNAME: 'operator' })).toThrow('ADMIN_PASSWORD');
		expect(() => loadConfig({ ADMIN_USERNAME: 'operator', ADMIN_PASSWORD: 'password' })).toThrow('SESSION_SECRET');
		for (const value of ['3600', '3600s', '60m', '1h', '60*60s']) expect(parseIntervalSeconds(value)).toBe(3600);
		for (const value of ['', '0', '-1', 'broken']) expect(parseIntervalSeconds(value)).toBeNull();
	});
	test('initializes network checks, persists selections and history, and reopens without reseeding', () => {
		const path = join(temporaryDirectory(), 'status.sqlite');
		const services = fixture({ databasePath: path });
		expect(listChecks(services).map((check) => check.id)).toEqual(['net:health', 'net:models', 'net:root']);
		saveSelection(services, [{ model: 'custom', type: 'rerank' }]);
		expect(getCheckById(services, 'rerank:custom')?.interval_seconds).toBeNull();
		updateCheckSettings(services, 'rerank:custom', { interval_seconds: 300 });
		insertResult(services, { check_id: 'rerank:custom', ts: 123, success: 1 });
		saveSelection(services, []);
		services.db.close();
		services.db = openDatabase(path);
		initializeChecks(services);
		expect(getCheckById(services, 'rerank:custom')?.enabled).toBe(0);
		expect(getCheckById(services, 'rerank:custom')?.interval_seconds).toBe(300);
		expect(services.db.query('SELECT * FROM results').all()).toHaveLength(1);
		expect(services.db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
		expect(services.db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
		expect(services.db.query('PRAGMA user_version').get()).toEqual({ user_version: 5 });
	});
	test('selection is atomic, repeatable, preserves history, and leaves network checks enabled', () => {
		const services = fixture();
		saveSelection(services, [{ model: 'first', type: 'model' }]);
		insertResult(services, { check_id: 'model:first', ts: 1, success: 1 });
		services.db.exec(
			"CREATE TRIGGER reject_model BEFORE INSERT ON checks WHEN NEW.model='bad' BEGIN SELECT RAISE(ABORT, 'rejected'); END;",
		);
		expect(() =>
			saveSelection(services, [
				{ model: 'second', type: 'rerank' },
				{ model: 'bad', type: 'model' },
			]),
		).toThrow();
		expect(getCheckById(services, 'model:first')?.enabled).toBe(1);
		expect(getCheckById(services, 'rerank:second')).toBeNull();
		for (let i = 0; i < 2; i++) saveSelection(services, [{ model: 'second', type: 'rerank' }]);
		expect(listChecks(services).filter((check) => check.type !== 'head')).toHaveLength(2);
		expect(getCheckById(services, 'model:first')?.enabled).toBe(0);
		expect(getCheckById(services, 'net:root')?.enabled).toBe(1);
		expect(services.db.query('SELECT * FROM results').all()).toHaveLength(1);
		deleteCheck(services, 'model:first');
		insertResult(services, { check_id: 'model:first', ts: 2, success: 1 });
		expect(services.db.query('SELECT * FROM results').all()).toHaveLength(0);
	});
	test('preserves four availability windows, empty statistics, and time buckets', () => {
		const services = fixture();
		const now = Date.UTC(2026, 8, 1);
		const hour = 3600_000;
		for (const [hoursAgo, success, latency] of [
			[1, 1, 100],
			[12, 0, 300],
			[72, 1, 200],
			[240, 1, 500],
			[960, 0, 900],
		]) {
			insertResult(services, { check_id: 'net:root', ts: now - hoursAgo * hour, success, latency_ms: latency });
		}
		saveSelection(services, [{ model: 'empty', type: 'model' }]);
		const summary = getSummary(services, now);
		const head = summary.checks.find((check) => check.id === 'net:root')!;
		for (const [window, total, successes] of [
			['5h', 1, 1],
			['24h', 2, 1],
			['7d', 3, 2],
			['30d', 4, 3],
		] as const) {
			expect(head.stats[window]).toEqual({ total_count: total, success_count: successes, availability: successes / total });
		}
		expect(summary.checks.find((check) => check.id === 'model:empty')!.stats['30d'].availability).toBeNull();
		const series = getTimeseries(services, 'net:root', '24h', now);
		expect(series.series.map((bucket) => [bucket.total_count, bucket.success_count, bucket.avg_latency_ms])).toEqual([
			[1, 0, 300],
			[1, 1, 100],
		]);
		expect(getBucketMs('5h', { minBucketMs: hour })).toBe(hour);
	});
	test('backfills hourly counts and preserves exact windows through result edits and deletes', () => {
		const path = join(temporaryDirectory(), 'version-3.sqlite');
		const now = Date.UTC(2026, 10, 23, 0, 10);
		const start = now - 5 * 3600_000;
		const legacy = new Database(path);
		try {
			for (const migration of ['0001_init.sql', '0002_monitoring_sources.sql', '0003_check_intervals.sql']) {
				legacy.exec(readFileSync(join(PROJECT_ROOT, 'db/migrations', migration), 'utf8'));
			}
			legacy.exec('PRAGMA user_version=3');
			legacy.query(
				"INSERT INTO checks (id,type,target,model,created_at,provider) VALUES ('model:legacy','model','test','legacy',0,'cloudprobe')",
			).run();
			const insert = legacy.query(
				"INSERT INTO results (check_id,ts,success,region_id,source) VALUES ('model:legacy',?,?, 'unlisted',?)",
			);
			insert.run(start - 1, 1, 'cloudprobe');
			insert.run(start, 0, 'cloudprobe');
			insert.run(now - 1000, 1, 'cloudprobe');
			insert.run(now, 1, 'local');
		} finally {
			legacy.close();
		}

		const services = fixture({ databasePath: path, monitoringMode: 'live' });
		const read = () => getSummary(services, now).checks.find((check) => check.id === 'model:legacy')!;
		let model = read();
		expect(model.stats['5h']).toEqual({ total_count: 2, success_count: 1, availability: 0.5 });
		expect(model.stats['30d'].total_count).toBe(3);
		expect(model.last_by_region.unlisted.ts).toBe(now - 1000);

		services.db.query('UPDATE results SET ts=?, success=?, region_id=? WHERE ts=?').run(now, 0, 'tokyo', now - 1000);
		model = read();
		expect(model.stats['5h']).toEqual({ total_count: 2, success_count: 0, availability: 0 });
		expect(model.last_by_region.tokyo.ts).toBe(now);
		expect(model.stats_by_region.unlisted['5h'].total_count).toBe(1);
		services.db.query('DELETE FROM results WHERE check_id=? AND source=?').run('model:legacy', 'cloudprobe');
		expect(read().stats['30d'].total_count).toBe(0);
		expect(read().last_by_region).toEqual({});
		expect(services.db.query('SELECT source,total_count FROM result_hourly_counts').all()).toEqual([
			{ source: 'local', total_count: 1 },
		]);
	});
	test('refreshes cached rolling windows at the scheduled boundary or after another connection commits', () => {
		const path = join(temporaryDirectory(), 'status.sqlite');
		const services = fixture({ databasePath: path, monitoringMode: 'live', schedulerTickSeconds: 300 });
		let now = Date.UTC(2026, 10, 23, 0, 4);
		const fiveHours = 5 * 3600_000;
		const latestWithoutWrite = now - fiveHours;
		const row = { check_id: 'net:root', ts: latestWithoutWrite, success: 1, region_id: 'tokyo', source: 'globalping' };
		insertResult(services, row);
		const cache = createPublicStatusCache(services, () => now);
		const root = () => cache.summary().checks.find((check) => check.id === 'net:root')!;
		const initial = root();
		expect(initial.stats['5h'].total_count).toBe(1);
		now += 59_000;
		expect(root()).toBe(initial);
		now += 1000;
		expect(root().stats['5h'].total_count).toBe(0);
		expect(root().last_checked_at).toBe(latestWithoutWrite);

		const other = openDatabase(path);
		try {
			insertResult({ ...services, db: other }, { ...row, ts: now, success: 0 });
			expect(root()).toMatchObject({ last_checked_at: now, last_status: 'failure', stats: { '5h': { total_count: 1 } } });
		} finally {
			other.close();
		}
	});
	test('reuses both historical windows while refreshing them and drops responses with obsolete settings', async () => {
		const services = fixture({ databasePath: join(temporaryDirectory(), 'status.sqlite'), monitoringMode: 'live' });
		saveSelection(services, [{ model: 'historical', type: 'model' }]);
		const id = 'model:historical';
		let now = Date.UTC(2026, 10, 23, 0, 1);
		const sample = { check_id: id, ts: now, success: 1, region_id: 'tokyo', source: 'cloudprobe' };
		insertResult(services, sample);
		const cache = createPublicStatusCache(services, () => now);
		try {
			const before = await Promise.all([cache.overview('7d'), cache.overview('30d')]);
			expect(before.map((overview) => overview.models[0].total_count)).toEqual([1, 1]);
			now += 1000;
			insertResult(services, { ...sample, ts: now });
			const refresh = cache.refreshHistorical();
			const during = await cache.overview('30d');
			expect(during).toBe(before[1]);
			await refresh;
			const after = await Promise.all([cache.overview('7d'), cache.overview('30d')]);
			expect(after.map((overview) => overview.models[0].total_count)).toEqual([2, 2]);
			expect(await cache.overview('30d')).toBe(after[1]);

			updateCheckSettings(services, id, { interval_seconds: 600 });
			expect((await cache.overview('30d')).models[0].probe_interval_ms).toBe(600_000);
		} finally {
			await cache.close();
		}
	});
	test('only prefetches recently requested historical windows and lets them go idle', async () => {
		const services = fixture({ databasePath: join(temporaryDirectory(), 'status.sqlite'), monitoringMode: 'live' });
		let now = Date.UTC(2026, 11, 16);
		const cache = createPublicStatusCache(services, () => now);
		try {
			await cache.overview('5h');
			expect(cache.refreshHistorical()).toBeUndefined();
			await cache.overview('7d');
			now += 60_000;
			await cache.refreshHistorical();
			now += 60_000;
			expect(cache.refreshHistorical()).toBeUndefined();
			// A background refresh of 7d must not populate 30d with an older snapshot.
			expect((await cache.overview('30d')).generated_at).toBe(now);
		} finally {
			await cache.close();
		}
	});
	test('online backup includes committed WAL data and opens independently', () => {
		const directory = temporaryDirectory();
		const source = join(directory, 'live.sqlite');
		const target = join(directory, 'backup.sqlite');
		const services = fixture({ databasePath: source });
		insertResult(services, { check_id: 'net:root', ts: 42, success: 1 });
		const result = Bun.spawnSync([process.execPath, 'apps/server/src/backup.ts', target], {
			cwd: PROJECT_ROOT,
			env: { ...process.env, DATABASE_PATH: source },
		});
		expect(result.exitCode).toBe(0);
		const backup = openDatabase(target);
		try {
			expect(backup.query('SELECT ts FROM results').all()).toEqual([{ ts: 42 }]);
		} finally {
			backup.close();
		}
	});
});
