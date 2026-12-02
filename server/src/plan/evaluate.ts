import type { PlanStop, PlanTrip, SurgeRequest } from '../types.js';
import type { LoadedDay, VehicleInfo } from '../data/dataset.js';
import { vehicleInfoFor } from '../data/dataset.js';
import { metersToKm } from '../units.js';
import { makeLeg, waitSec, lateSec, replayTrip } from './schedule.js';
import { loadTariff, tripCost, type Tariff } from '../cost.js';

/* Re-evaluate one vehicle trip for a proposed stop order WITHOUT re-solving.
 *
 * The browser cannot do this: the all-pairs travel matrix (N^2) and the carrier
 * tariff live only on the server. But recomputing the schedule for a fixed order
 * is cheap and deterministic, it is the same forward pass the mapper runs on a
 * Surge solution (arrival = prev departure + leg; service_start = max(arrival,
 * tw_early); wait and lateness fall out), reusing the exact same matrix and cost
 * model. Anchoring the depot departure to the trip's original startSec means
 * evaluating the UNCHANGED order reproduces the plan's numbers, so a reorder
 * preview differs only by the reorder's own effect. Surge may still shift the
 * departure on the next Replan; this is an honest "same truck, same start, this
 * order" preview, not a re-optimization. */
export interface EvaluateTripInput {
  day: LoadedDay;
  request: SurgeRequest;
  vehicleId: number;
  tripIndex: number;
  startSec: number;          // depot departure to anchor the schedule to
  tripCountOnVehicle: number; // for per-vehicle fixed-cost amortization
  reloadSecAfter: number;    // carried through unchanged (depends on neighbor trips)
  orderNos: string[];        // the proposed visiting order
  vehicleInfo: Map<string, VehicleInfo>;
  tariff?: Tariff;
}

export function evaluateTrip(inp: EvaluateTripInput): PlanTrip {
  const { request, day } = inp;
  const leg = makeLeg(request.travel);
  const depotLoc = 0;
  const tariff = inp.tariff ?? loadTariff();

  const taskByRef = new Map(request.tasks.map((t) => [t.ref, t]));
  const veh = request.vehicles.find((v) => v.id === inp.vehicleId);
  const vinfo = vehicleInfoFor(veh?.ref ?? '', inp.vehicleInfo);

  // Same rule as the plan checker (plan/schedule.ts): windows bound the
  // unloading start and a shared drop is unloaded once. Unknown order numbers
  // stay in the list as zero-time placeholders, as before.
  const tasks = inp.orderNos.map((orderNo) => taskByRef.get(orderNo));
  const known = tasks.filter((t): t is NonNullable<typeof t> => t !== undefined);
  const replay = replayTrip(leg, depotLoc, inp.startSec, known);
  let k = 0, loadKg = 0, loadPallets = 0, lastDeparture = inp.startSec;
  const stops: PlanStop[] = inp.orderNos.map((orderNo, i) => {
    const task = tasks[i];
    const r = task ? replay.stops[k++] : undefined;
    const loc = task ? request.locations[task.location_id] : undefined;
    const info = day.enrichment.get(orderNo) ?? null;
    const weightKg = task?.demand[0] ?? 0;
    const pallets = task?.demand[1] ?? 0;
    loadKg += weightKg; loadPallets += pallets;
    const arrival = r?.arrival ?? lastDeparture;
    const serviceStart = r?.serviceStart ?? arrival;
    const departure = r?.departure ?? serviceStart;
    lastDeparture = departure;
    return {
      orderId: info?.id ?? null,
      orderNo,
      customer: info?.customer ?? null,
      city: info?.city ?? null,
      lon: loc?.x ?? 0, lat: loc?.y ?? 0, seq: i + 1,
      type: task?.type ?? 'delivery',
      arrivalSec: arrival,
      serviceStartSec: serviceStart,
      departureSec: departure,
      twStartSec: task?.tw_early ?? task?.time_windows?.[0]?.early ?? 0,
      twEndSec: r?.windowLate ?? task?.tw_late ?? 0,
      pallets, weightKg,
      serviceMin: Math.round((departure - serviceStart) / 60),
      waitSec: waitSec(arrival, serviceStart),
      travelToSec: r?.travelToSec ?? 0,
      lateBySec: r ? lateSec(serviceStart, r.windowLate) : 0, // a missed window starts at arrival, past its late bound
      requiresTailLift: Boolean(info?.requiresTailLift),
      maxTonnage: info?.maxTonnage ?? null,
      ...(r?.sharedDrop ? { sharedDrop: true } : {}),
    };
  });
  const meters = replay.meters;
  const endSec = replay.endSec;
  const distanceKm = metersToKm(meters);
  return {
    index: inp.tripIndex,
    startSec: inp.startSec,
    endSec,
    distanceKm,
    reloadSecAfter: Math.max(0, inp.reloadSecAfter),
    loadKg, loadPallets,
    costFt: tripCost(tariff, { vehicleClass: vinfo?.vehicleClass ?? null, isSubcontractor: Boolean(vinfo?.isSubcontractor) }, { distanceKm, drops: stops.length }, Math.max(1, inp.tripCountOnVehicle)),
    stops,
    geometry: null,
  };
}
