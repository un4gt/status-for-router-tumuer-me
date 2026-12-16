-- Readers can follow ordinary appends by id, including late samples. Rebuild
-- their in-memory aggregates if an already observed row may have changed.
INSERT INTO meta (key, value) VALUES ('results:history_revision', '0');

CREATE TRIGGER results_history_update
AFTER UPDATE OF id, check_id, source, region_id, ts, success, latency_ms ON results
BEGIN
	UPDATE meta SET value = value + 1 WHERE key = 'results:history_revision';
END;

CREATE TRIGGER results_history_delete
AFTER DELETE ON results
BEGIN
	UPDATE meta SET value = value + 1 WHERE key = 'results:history_revision';
END;

-- sqlite_sequence holds the previous high-water mark until the statement ends.
CREATE TRIGGER results_history_reinsert
AFTER INSERT ON results
WHEN NEW.id <= (SELECT seq FROM sqlite_sequence WHERE name = 'results')
BEGIN
	UPDATE meta SET value = value + 1 WHERE key = 'results:history_revision';
END;
