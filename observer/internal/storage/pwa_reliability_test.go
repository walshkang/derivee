package storage

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestExportPWAReliabilitySummaryAndThrottle(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "delta.sqlite")
	db, err := InitDB(dbPath)
	if err != nil {
		t.Fatalf("InitDB failed: %v", err)
	}
	defer db.Close()

	_, err = db.db.Exec(`
		INSERT INTO stop_reliability_hourly (
			route_id, stop_id, direction_id, hour_of_day, day_of_week,
			median_delay_sec, p90_delay_sec, median_headway_sec, headway_stddev_sec,
			ewt_seconds, on_time_pct, sample_count
		) VALUES
		('L', 'L01N', 0, 8, 1, 20, 90, 240, 30, 12.0, 90.0, 100),
		('L', 'L06N', 0, 9, 1, 40, 150, 240, 40, 18.0, 70.0, 100),
		('B63', '305411', 1, 8, 1, 180, 420, 600, 250, 110.0, 52.0, 50)
	`)
	if err != nil {
		t.Fatalf("seed rows failed: %v", err)
	}

	outPath := filepath.Join(dir, "pwa-reliability-nyc.json")
	if err := db.ExportPWAReliabilitySummary("nyc", outPath); err != nil {
		t.Fatalf("ExportPWAReliabilitySummary failed: %v", err)
	}

	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read exported summary: %v", err)
	}
	if len(raw) >= 500*1024 {
		t.Fatalf("summary exceeded 500 KB budget: %d bytes", len(raw))
	}

	var parsed PWAReliabilitySummary
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal summary: %v", err)
	}
	if parsed.City != "nyc" || parsed.Routes["L"].SampleCount != 200 {
		t.Fatalf("unexpected L summary: %+v", parsed.Routes["L"])
	}
	if math.Abs(parsed.Routes["L"].OnTimePct-80.0) > 0.1 {
		t.Fatalf("expected weighted L on_time_pct 80.0, got %.2f", parsed.Routes["L"].OnTimePct)
	}
	if parsed.Routes["B63"].MedianDelaySec != 180 {
		t.Fatalf("expected B63 median delay 180, got %d", parsed.Routes["B63"].MedianDelaySec)
	}

	stamp := filepath.Join(dir, ".pwa_stamp")
	t0 := time.Unix(1700000000, 0)
	if !ShouldRunPeriodicTask(stamp, t0, time.Hour) {
		t.Fatalf("expected first run to execute")
	}
	MarkPeriodicTaskRun(stamp, t0)
	if ShouldRunPeriodicTask(stamp, t0.Add(30*time.Minute), time.Hour) {
		t.Fatalf("expected 30m check to be throttled")
	}
	if !ShouldRunPeriodicTask(stamp, t0.Add(65*time.Minute), time.Hour) {
		t.Fatalf("expected 65m check to execute")
	}
}
