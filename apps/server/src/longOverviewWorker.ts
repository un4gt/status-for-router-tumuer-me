import { Database } from 'bun:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { getOverview } from './overview';
import type { OverviewHistory } from './overviewSamples';
import { getSummary, getSummaryCheckSettings } from './summary';

type OverviewConfig = Parameters<typeof getOverview>[0]['config'];
const { path, config } = workerData as { path: string; config: OverviewConfig };
const db = new Database(path, { readonly: true, strict: true });
const services = { db, config };
const history: OverviewHistory = new Map();
db.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON');

parentPort!.on('message', ({ window, now }: { window: '7d' | '30d'; now: number }) => {
	try {
		const result = db.transaction(() => {
			const summary = getSummary(services, now);
			return { overview: getOverview(services, window, now, summary, history), checkSettings: getSummaryCheckSettings(summary) };
		})();
		parentPort!.postMessage(result);
	} catch (error) {
		parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) });
	}
});
