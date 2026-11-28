package storage

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
	"time"
)

// PWARouteReliability holds sample-weighted empirical route metrics for browser consumption.
type PWARouteReliability struct {
	OnTimePct      float64 `json:"on_time_pct"`
	MedianDelaySec int     `json:"median_delay_sec"`
	P90DelaySec    int     `json:"p90_delay_sec"`
	EWTSeconds     float64 `json:"ewt_seconds"`
	SampleCount    int     `json:"sample_count"`
}

// PWAReliabilitySummary mirrors DeriveeWeb's DeltaReliabilitySummary contract (<50 KB raw JSON).
type PWAReliabilitySummary struct {
	City        string                         `json:"city"`
	GeneratedAt int64                          `json:"generated_at"`
	WindowDays  int                            `json:"window_days"`
	Routes      map[string]PWARouteReliability `json:"routes"`
}

// ExportPWAReliabilitySummary aggregates stop_reliability_hourly per route into compact JSON for /api/delta.
func (d *Database) ExportPWAReliabilitySummary(city, jsonOutPath string) error {
	rows, err := d.db.Query(`
		SELECT
			route_id,
			SUM(on_time_pct * sample_count) / NULLIF(SUM(sample_count), 0) AS weighted_otp,
			SUM(median_delay_sec * sample_count) / NULLIF(SUM(sample_count), 0) AS weighted_median,
			SUM(p90_delay_sec * sample_count) / NULLIF(SUM(sample_count), 0) AS weighted_p90,
			SUM(ewt_seconds * sample_count) / NULLIF(SUM(sample_count), 0) AS weighted_ewt,
			SUM(sample_count) AS total_samples
		FROM stop_reliability_hourly
		WHERE sample_count > 0
		GROUP BY route_id
	`)
	if err != nil {
		return fmt.Errorf("query stop_reliability_hourly failed: %w", err)
	}
	defer rows.Close()

	routes := make(map[string]PWARouteReliability)
	for rows.Next() {
		var routeID string
		var otp, median, p90, ewt float64
		var samples int
		if err := rows.Scan(&routeID, &otp, &median, &p90, &ewt, &samples); err != nil {
			continue
		}
		cleanID := strings.TrimSpace(routeID)
		if cleanID == "" || samples <= 0 {
			continue
		}
		routes[cleanID] = PWARouteReliability{
			OnTimePct:      math.Round(otp*10) / 10,
			MedianDelaySec: int(math.Round(median)),
			P90DelaySec:    int(math.Round(p90)),
			EWTSeconds:     math.Round(ewt*10) / 10,
			SampleCount:    samples,
		}
	}

	summary := PWAReliabilitySummary{
		City:        city,
		GeneratedAt: time.Now().Unix(),
		WindowDays:  30,
		Routes:      routes,
	}

	data, err := json.Marshal(summary)
	if err != nil {
		return fmt.Errorf("marshal pwa reliability summary: %w", err)
	}
	return os.WriteFile(jsonOutPath, data, 0644)
}

// ShouldRunPeriodicTask checks an on-disk unix timestamp stamp file to avoid redundant R2 uploads.
func ShouldRunPeriodicTask(stampPath string, now time.Time, interval time.Duration) bool {
	raw, err := os.ReadFile(stampPath)
	if err != nil {
		return true
	}
	ts, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil {
		return true
	}
	return now.Sub(time.Unix(ts, 0)) >= interval
}

// MarkPeriodicTaskRun persists the current unix timestamp after a successful periodic export.
func MarkPeriodicTaskRun(stampPath string, now time.Time) {
	_ = os.WriteFile(stampPath, []byte(strconv.FormatInt(now.Unix(), 10)), 0644)
}
