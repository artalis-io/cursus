import type { SurgeTravel } from '../types.js';
import { planningWindows, serviceWindowStart, windowLateSeconds, type ServiceWindow, type WindowFields } from '../time-windows.js';

/* Shared per-trip schedule primitives. The mapper (reading Surge's solved
 * times) and the evaluate preview (forward-simulating them) must derive the
 * SAME downstream numbers — leg travel/distance, idle wait, lateness — or the
 * reorder preview can silently disagree with the Replan result. The
 * arrival/service/departure SOURCE differs by design; these formulas do not. */

export interface Leg {
  durSec(a: number, b: number): number; // travel seconds from location a to b
  distM(a: number, b: number): number;   // travel metres from location a to b
}

/** Row-major travel-matrix accessors (missing cells read as 0). */
export function makeLeg(travel: SurgeTravel): Leg {
  const N = travel.location_count, dur = travel.durations, dist = travel.distances;
  return {
    durSec: (a, b) => dur[a * N + b] ?? 0,
    distM: (a, b) => dist[a * N + b] ?? 0,
  };
}

/** Idle time spent waiting for a stop's window to open. */
export const waitSec = (arrival: number, serviceStart: number): number => Math.max(0, serviceStart - arrival);

/* ---- One schedule rule, shared by the plan checker, the reorder preview and
 * the manual evaluator ----
 *
 * Windows come from time-windows.ts (planningWindows): they bound the START of
 * unloading, the truck may arrive early and wait, and unloading may run past
 * the window's end. With several windows the first one still open on arrival
 * is used, as in Surge.
 *
 * Shared drop: consecutive stops of one trip whose tasks carry the same
 * nonzero service_group (same delivery address on the same day) are one drop.
 * The next member is reached when the previous one starts unloading, and the
 * drop's unloading time is paid once, after its last member. Each member keeps
 * its own window. A reload (new trip) always ends a drop. Surge refuses groups
 * whose members differ in location or service time; the same condition here
 * makes such a pair two separate stops, which can only overstate time. */

export interface ScheduleTask extends WindowFields {
  location_id: number;
  service_seconds: number;
  service_group?: number;
}

export function sameDrop(prev: ScheduleTask | undefined, cur: ScheduleTask | undefined): boolean {
  return !!prev && !!cur && (prev.service_group ?? 0) !== 0 && prev.service_group === cur.service_group &&
    prev.location_id === cur.location_id && prev.service_seconds === cur.service_seconds;
}

export interface ReplayedStop {
  arrival: number;
  serviceStart: number;
  departure: number;
  travelToSec: number;
  meters: number;           // travel distance into this stop
  windows: ServiceWindow[]; // planningWindows(task)
  lateBySec: number;        // windowLateSeconds: > 0 only when every window had closed
  sharedDrop: boolean;      // member of a drop with at least two stops
}

/** Forward pass over one trip from its depot departure. */
export function replayTrip(leg: Leg, depotLoc: number, startSec: number, tasks: ScheduleTask[]):
  { stops: ReplayedStop[]; endSec: number; meters: number } {
  const stops: ReplayedStop[] = [];
  let prevLoc = depotLoc, t = startSec, meters = 0;
  tasks.forEach((task, i) => {
    const prev = tasks[i - 1];
    const drop = sameDrop(prev, task);
    if (drop) {
      const p = stops[i - 1]!;
      p.departure = p.serviceStart; // the drop is unloaded once, after its last member
      p.sharedDrop = true;
      t = p.departure;
    }
    const travelToSec = leg.durSec(prevLoc, task.location_id);
    const m = leg.distM(prevLoc, task.location_id);
    const arrival = t + travelToSec;
    const windows = planningWindows(task);
    const serviceStart = serviceWindowStart(arrival, windows);
    const departure = serviceStart + task.service_seconds;
    stops.push({ arrival, serviceStart, departure, travelToSec, meters: m, windows,
      lateBySec: windowLateSeconds(serviceStart, windows), sharedDrop: drop });
    meters += m; prevLoc = task.location_id; t = departure;
  });
  const back = prevLoc !== depotLoc ? leg.durSec(prevLoc, depotLoc) : 0;
  meters += prevLoc !== depotLoc ? leg.distM(prevLoc, depotLoc) : 0;
  return { stops, endSec: tasks.length ? t + back : startSec, meters };
}
