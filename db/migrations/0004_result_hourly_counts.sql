CREATE TABLE result_hourly_counts (
	hour INTEGER NOT NULL,
	check_id TEXT NOT NULL,
	source TEXT NOT NULL,
	region_id TEXT NOT NULL,
	total_count INTEGER NOT NULL,
	success_count INTEGER NOT NULL,
	PRIMARY KEY (hour, check_id, source, region_id)
) WITHOUT ROWID;

INSERT INTO result_hourly_counts (hour, check_id, source, region_id, total_count, success_count)
SELECT ts / 3600000 - (ts % 3600000 < 0), check_id, source, region_id, COUNT(*), SUM(success)
FROM results NOT INDEXED
GROUP BY 1, check_id, source, region_id;

CREATE INDEX idx_results_overview ON results(ts, check_id, source, region_id, latency_ms, success);

CREATE TRIGGER results_hourly_counts_insert
AFTER INSERT ON results
BEGIN
	INSERT INTO result_hourly_counts (hour, check_id, source, region_id, total_count, success_count)
	VALUES (NEW.ts / 3600000 - (NEW.ts % 3600000 < 0), NEW.check_id, NEW.source, NEW.region_id, 1, NEW.success)
	ON CONFLICT (hour, check_id, source, region_id) DO UPDATE SET
		total_count = total_count + 1,
		success_count = success_count + excluded.success_count;
END;

CREATE TRIGGER results_hourly_counts_delete
AFTER DELETE ON results
BEGIN
	UPDATE result_hourly_counts SET total_count = total_count - 1, success_count = success_count - OLD.success
	WHERE hour = OLD.ts / 3600000 - (OLD.ts % 3600000 < 0)
		AND check_id = OLD.check_id AND source = OLD.source AND region_id = OLD.region_id;

	DELETE FROM result_hourly_counts
	WHERE hour = OLD.ts / 3600000 - (OLD.ts % 3600000 < 0)
		AND check_id = OLD.check_id AND source = OLD.source AND region_id = OLD.region_id AND total_count = 0;
END;

CREATE TRIGGER results_hourly_counts_update
AFTER UPDATE OF ts, check_id, source, region_id, success ON results
WHEN OLD.ts != NEW.ts OR OLD.check_id != NEW.check_id OR OLD.source != NEW.source
	OR OLD.region_id != NEW.region_id OR OLD.success != NEW.success
BEGIN
	UPDATE result_hourly_counts SET total_count = total_count - 1, success_count = success_count - OLD.success
	WHERE hour = OLD.ts / 3600000 - (OLD.ts % 3600000 < 0)
		AND check_id = OLD.check_id AND source = OLD.source AND region_id = OLD.region_id;

	DELETE FROM result_hourly_counts
	WHERE hour = OLD.ts / 3600000 - (OLD.ts % 3600000 < 0)
		AND check_id = OLD.check_id AND source = OLD.source AND region_id = OLD.region_id AND total_count = 0;

	INSERT INTO result_hourly_counts (hour, check_id, source, region_id, total_count, success_count)
	VALUES (NEW.ts / 3600000 - (NEW.ts % 3600000 < 0), NEW.check_id, NEW.source, NEW.region_id, 1, NEW.success)
	ON CONFLICT (hour, check_id, source, region_id) DO UPDATE SET
		total_count = total_count + 1,
		success_count = success_count + excluded.success_count;
END;
