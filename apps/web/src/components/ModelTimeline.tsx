import { memo, useMemo, useState, type CSSProperties, type PointerEvent } from 'react';
import type { Series } from '../api';
import { bucketize, describeTimeline, formatBucketTooltip, toneOf } from './UptimeStrip';
import './model-timeline.css';

type Bucket = ReturnType<typeof bucketize>[number];
type Tone = ReturnType<typeof toneOf>;

function timeSpan(start: number, length: number, total: number): CSSProperties {
	return { left: `${(start / total) * 100}%`, width: `${(length / total) * 100}%` };
}

function coverageRuns(buckets: Bucket[]) {
	const runs: { tone: Tone; start: number; length: number }[] = [];
	for (const [index, bucket] of buckets.entries()) {
		const tone = bucket.total > 0 ? 'ok' : toneOf(bucket);
		const previous = runs.at(-1);
		if (previous?.tone === tone) previous.length++;
		else runs.push({ tone, start: index, length: 1 });
	}
	return runs;
}

const EventMarks = memo(function EventMarks({ buckets, active }: { buckets: Bucket[]; active: Bucket | undefined }) {
	const coverage = useMemo(() => coverageRuns(buckets), [buckets]);
	return (
		<div className="model-timeline-events" aria-hidden="true">
			{[25, 50, 75].map((left) => <i key={left} className="model-timeline-guide" style={{ left: `${left}%` }} />)}
			{coverage.map(({ tone, start, length }) => (
				<span key={start} className="model-timeline-baseline" data-tone={tone} style={timeSpan(start, length, buckets.length)} />
			))}
			{buckets.map((bucket, index) => {
				const tone = toneOf(bucket);
				if (tone !== 'warn' && tone !== 'crit') return null;
				return (
					<span
						key={bucket.ts}
						className="model-timeline-event"
						data-tone={tone}
						data-active={bucket === active || undefined}
						style={timeSpan(index, 1, buckets.length)}
					>
						<i />
					</span>
				);
			})}
		</div>
	);
});

export function ModelTimeline({ series, label }: { series: Series; label: string }) {
	const buckets = useMemo(() => bucketize(series), [series]);
	const summary = useMemo(() => describeTimeline(buckets, label), [buckets, label]);
	const [point, setPoint] = useState<number | null>(null);
	const active = point === null ? undefined : buckets[point];
	const activeTone = active && toneOf(active);
	const tooltip = active && formatBucketTooltip(active, series.bucket_ms);
	const center = active && point !== null ? `${((point + 0.5) / buckets.length) * 100}%` : undefined;

	function selectPoint(event: PointerEvent<HTMLDivElement>) {
		const { left, width } = event.currentTarget.getBoundingClientRect();
		if (buckets.length === 0 || width <= 0) return;
		const index = Math.floor(((event.clientX - left) / width) * buckets.length);
		setPoint(Math.max(0, Math.min(buckets.length - 1, index)));
	}

	return (
		<div
			className="model-timeline-track"
			role="group"
			aria-label={summary}
			style={{ '--point-center': center, '--bucket-width': `${100 / Math.max(1, buckets.length)}%` } as CSSProperties}
			onPointerEnter={selectPoint}
			onPointerMove={selectPoint}
			onPointerLeave={() => setPoint(null)}
			onPointerCancel={() => setPoint(null)}
		>
			{active && <span className="model-timeline-cursor" aria-hidden="true" />}
			<EventMarks buckets={buckets} active={activeTone === 'warn' || activeTone === 'crit' ? active : undefined} />
			{active && tooltip && (
				<>
					<span key={active.ts} className="model-timeline-lift" aria-hidden="true" data-tone={activeTone}>
						<i className="model-timeline-marker" />
					</span>
					<div className="model-timeline-tooltip" role="tooltip">
						<div className="model-timeline-time">{tooltip.time}</div>
						<div>{tooltip.detail}</div>
					</div>
				</>
			)}
		</div>
	);
}
