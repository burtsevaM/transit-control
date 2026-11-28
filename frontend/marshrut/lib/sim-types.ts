export type AtmospherePreset = "day" | "dusk" | "night";
export type SimDatasetId = "surgut-showcase" | "surgut-100" | "local";

export type SimStop = {
  stop_id: string;
  name: string;
  position: [number, number];
  planned_at?: string;
};

export type SimRouteGeometry = {
  route_id: string;
  label: string;
  color: string;
  coordinates: [number, number][];
  stops: SimStop[];
};

export type SimMathDeviation = {
  start_s: number;
  end_s: number;
  max_distance_m: number;
  track: [number, number][];
};

export type SimMathStop = {
  stop_id: string;
  name: string;
  position: [number, number];
  planned_at: string;
  actual_at: string | null;
  status: "visited" | "missed" | "unknown";
};

export type SimBusTrip = {
  vehicle_id: string;
  trip_id: string;
  route_id: string;
  route_label: string;
  rx: number[];
  mx: number[];
  lon: number[];
  lat: number[];
  spd: number[];
  hdg: number[];
  acc: number[];
  flg: number[];
  math?: {
    verdict: "pass" | "fail";
    stop_coverage: number;
    reasons: string[];
    deviations: SimMathDeviation[];
    stops: SimMathStop[];
  };
  qa_truth?: {
    t: number[];
    lon: number[];
    lat: number[];
    events: { kind: string; start_s: number; end_s: number }[];
  };
};

export type SimBundle = {
  schema: "marshrut-sim-v1";
  id: "surgut-showcase" | "surgut-100";
  title: string;
  meta: {
    city_id: string;
    vehicles: number;
    trips: number;
    deliveries: number;
    start_at: string;
    duration_s: number;
    peak_at_s: number;
    first_event_s: number;
    sample_interval_s: number;
    seed: number;
    synthetic: boolean;
  };
  center: [number, number];
  routes: SimRouteGeometry[];
  jam_corridor: {
    coordinates: [number, number][][];
    windows: [number, number][];
  };
  buses: SimBusTrip[];
};

export type SimCartography = {
  revision: string;
  center: [number, number];
  roads: [number, number][][];
  buildings: { height_m: number; outline: [number, number][] }[];
};
