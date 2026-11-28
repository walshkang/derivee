package raptor

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"observer/internal/gtfs"
)

func TestWriteStopsAndRoutesJSONLockstep(t *testing.T) {
	dir := t.TempDir()
	tt := &CompiledTimetable{
		IndexToStopID: []string{"101N", "A32S"},
	}
	stops := map[string]gtfs.Stop{
		"101N": {StopID: "101N", StopName: "Times Sq - 42 St", StopLat: 40.7552904, StopLon: -73.9874951},
		"A32S": {StopID: "A32S", StopName: "W 4 St", StopLat: 40.732338, StopLon: -74.000495},
	}
	routes := map[string]gtfs.Route{
		" A ": {RouteID: "A", RouteShortName: "A", RouteColor: "#0039a6", RouteTextColor: ""},
		"G":   {RouteID: "G", RouteShortName: "", RouteColor: "", RouteTextColor: "111111"},
	}

	stopsPath := filepath.Join(dir, "stops.json")
	routesPath := filepath.Join(dir, "routes.json")

	if err := WriteStopsJSON(tt, stops, stopsPath); err != nil {
		t.Fatalf("WriteStopsJSON failed: %v", err)
	}
	if err := WriteRoutesJSON(routes, routesPath); err != nil {
		t.Fatalf("WriteRoutesJSON failed: %v", err)
	}

	rawStops, err := os.ReadFile(stopsPath)
	if err != nil {
		t.Fatalf("read stops.json: %v", err)
	}
	var parsedStops []PWAStopJSON
	if err := json.Unmarshal(rawStops, &parsedStops); err != nil {
		t.Fatalf("unmarshal stops.json: %v", err)
	}
	if len(parsedStops) != 2 || parsedStops[0].ID != 0 || parsedStops[0].GtfsID != "101N" {
		t.Fatalf("unexpected stops[0]: %+v", parsedStops)
	}
	if parsedStops[1].ID != 1 || parsedStops[1].Name != "W 4 St" {
		t.Fatalf("unexpected stops[1]: %+v", parsedStops)
	}

	rawRoutes, err := os.ReadFile(routesPath)
	if err != nil {
		t.Fatalf("read routes.json: %v", err)
	}
	var parsedRoutes map[string]PWARouteMetaJSON
	if err := json.Unmarshal(rawRoutes, &parsedRoutes); err != nil {
		t.Fatalf("unmarshal routes.json: %v", err)
	}
	if parsedRoutes["A"].Color != "0039A6" || parsedRoutes["A"].TextColor != "FFFFFF" {
		t.Fatalf("unexpected route A meta: %+v", parsedRoutes["A"])
	}
	if parsedRoutes["G"].ShortName != "G" || parsedRoutes["G"].Color != "7C858C" {
		t.Fatalf("unexpected route G meta: %+v", parsedRoutes["G"])
	}
}
