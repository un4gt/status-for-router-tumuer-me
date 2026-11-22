import { Worker } from 'node:worker_threads';
import type { Services } from './db';
import type { getOverview, OverviewResponse } from './overview';
import type { WindowKey } from './summary';

export const HISTORICAL_WINDOWS = ['7d', '30d'] as const satisfies readonly WindowKey[];
export type LongWindow = (typeof HISTORICAL_WINDOWS)[number];
type HistoricalOverview = { overview: OverviewResponse; checkSettings: string };
type WorkerReply = HistoricalOverview | { error: string };
type Pending = { resolve: (result: HistoricalOverview) => void; reject: (error: Error) => void };

export function createLongOverview(services: Services) {
	let worker: Worker | undefined;
	let pending: Pending | undefined;
	let queue: Promise<unknown> = Promise.resolve();
	let closed = false;

	function startWorker() {
		const { monitoringMode, regions, globeTarget, globalping, cloudProbe } = services.config;
		const config: Parameters<typeof getOverview>[0]['config'] = {
			monitoringMode,
			regions,
			globeTarget,
			globalping: {
				intervalSeconds: globalping.intervalSeconds,
				healthPath: globalping.healthPath,
				modelsPath: globalping.modelsPath,
			},
			cloudProbe: { intervalSeconds: cloudProbe.intervalSeconds, configured: cloudProbe.configured },
		};
		const current = new Worker(new URL('./longOverviewWorker.ts', import.meta.url), {
			workerData: { path: services.db.filename, config },
			env: {},
		});
		function failed(error: Error) {
			if (worker !== current) return;
			worker = undefined;
			pending?.reject(error);
			pending = undefined;
			void current.terminate().catch(() => {});
		}
		current.on('error', failed);
		current.on('exit', (code) => failed(new Error(`Overview worker exited with code ${code}`)));
		current.on('message', (reply: WorkerReply) => {
			if (worker !== current) return;
			if ('overview' in reply) pending?.resolve(reply);
			else pending?.reject(new Error(reply.error));
			pending = undefined;
		});
		current.unref();
		return current;
	}

	return {
		load(window: LongWindow, now: number) {
			// A single reader keeps historical requests from competing with each other.
			const next = queue.then(
				() =>
					new Promise<HistoricalOverview>((resolve, reject) => {
						if (closed) throw new Error('Overview worker is closed');
						const current = (worker ??= startWorker());
						pending = { resolve, reject };
						try {
							current.postMessage({ window, now });
						} catch (error) {
							pending = undefined;
							throw error;
						}
					}),
			);
			queue = next.catch(() => undefined);
			return next;
		},
		async close() {
			closed = true;
			const current = worker;
			worker = undefined;
			pending?.reject(new Error('Overview worker is closed'));
			pending = undefined;
			if (current) await current.terminate();
		},
	};
}
