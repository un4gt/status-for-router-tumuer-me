import { createApp } from './app';
import { runCollection } from './collector';
import { loadConfig } from './config';
import { initializeChecks, openDatabase } from './db';
import { createPublicStatusCache } from './publicStatusCache';
import { createScheduler } from './scheduler';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const services = { db, config };
initializeChecks(services);
const publicStatus = createPublicStatusCache(services);
const scheduler = createScheduler(services, async (services, options) => {
	try {
		return await runCollection(services, options);
	} finally {
		void publicStatus.refreshHistorical();
	}
});
const addresses = new WeakMap<Request, string>();
const app = createApp(services, scheduler, { publicStatus, clientIp: (request) => addresses.get(request) || 'unknown' });
const server = Bun.serve({
	hostname: config.host,
	port: config.port,
	maxRequestBodySize: 1024 * 1024,
	fetch(request, server) {
		addresses.set(request, server.requestIP(request)?.address || 'unknown');
		if (new URL(request.url).pathname === '/api/admin/run') server.timeout(request, 0);
		return app.fetch(request);
	},
});
scheduler.start();
void publicStatus.refreshHistorical();
console.log(
	`Router status listening on ${server.url} (mode=${config.monitoringMode}, regions=${config.regions.map((region) => region.id).join(',')})`,
);

let shuttingDown = false;
async function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	const stopped = server.stop(false);
	await scheduler.stop();
	await publicStatus.close();
	await stopped;
	db.close();
	process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
