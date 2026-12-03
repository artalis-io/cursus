import {withPlanningEvidence} from '../planning-evidence.js';
import {windowContains} from '../time-windows.js';
import {captureFleet,type FleetSource} from './fleet-snapshot.js';
import {captureCosting} from '../cost-review.js';
import {loadingSnapshot} from '../loading.js';
import { createHash } from 'node:crypto';
import type {
  Plan, PlanStop, PlanTrip, PlanVehicle, PlanUnassigned, PlanCost, PlanVehicleCost,
  SurgeRequest, SurgeSolution, SurgeTask, SurgeRequestDef, UnassignedReason,
} from '../types.js';
import type { LoadedDay, OrderInfo, VehicleInfo } from '../data/dataset.js';
import { vehicleInfoFor } from '../data/dataset.js';
import { colorForIndex } from '../colors.js';
import { metersToKm } from '../units.js';
import { makeLeg, waitSec, replayTrip } from './schedule.js';
import { loadTariff, vehicleCostFor, tripCost,reconcileTripCosts, type Tariff } from '../cost.js';
import { grossTonnage, hasTailLift } from './access.js';

export interface FleetLimits { maxKg: number; maxPallets: number; anyTailLift: boolean; minTonnage: number }

/* Best-effort reason an order went unassigned, inferred from the request + fleet
 * (Surge gives none). Priority: a pin/sequence lock that failed, then a hard
 * fleet mismatch (tail lift / capacity / access tonnage), else a generic
 * constraint (time window / routing). The first three are actionable; the last
 * tells the dispatcher to relax a window or add capacity. */
export function classifyUnassigned(
  reqDef: Pick<SurgeRequestDef, 'allowed_vehicles'> | undefined,
  task: Pick<SurgeTask, 'demand'> | undefined,
  info: { requiresTailLift?: boolean|null; maxTonnage?: number | null } | null,
  fleet: FleetLimits,
): UnassignedReason {
  if (reqDef?.allowed_vehicles && reqDef.allowed_vehicles.length > 0) return 'PINNED_INFEASIBLE';
  if (info?.requiresTailLift && !fleet.anyTailLift) return 'NEEDS_TAIL_LIFT';
  const kg = task?.demand?.[0] ?? 0, plt = task?.demand?.[1] ?? 0;
  if (kg > fleet.maxKg || plt > fleet.maxPallets) return 'OVER_CAPACITY';
  if (info?.maxTonnage != null && fleet.minTonnage > info.maxTonnage + 0.01) return 'OVERSIZE';
  return 'CONSTRAINED';
}

/** Seconds of disagreement tolerated between Surge's times and the replay
 * (both sum the same matrix entries; only float rounding may differ). */
export const TIMING_TOL_SEC = 1e-3;

export interface MapInputs {
  fleet?:FleetSource;
  day: LoadedDay;
  request: SurgeRequest;     // the exact request solved (may be scope-filtered)
  solution: SurgeSolution;
  enrichment: Map<string, OrderInfo>;
  vehicleInfo: Map<string, VehicleInfo>;
  tariff?: Tariff;           // cost tariff; defaults to the resolved tariff
  scenarioId: string;
  scenarioRevision: number;
  planId: string;
  source: 'saved' | 'live';
  createdAt: string;
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

export function mapSolutionToPlan(inp: MapInputs): Plan {
  const { request, solution } = inp;
  const leg = makeLeg(request.travel);

  const taskById = new Map<number, SurgeTask>(request.tasks.map((t) => [t.id, t]));
  const vehById = new Map(request.vehicles.map((v) => [v.id, v]));
  const reqById = new Map<number, number>(); // request_id -> delivery_task_id
  for (const r of request.requests) reqById.set(r.id, r.delivery_task_id);

  const depotLoc = 0;
  const violations: unknown[] = [];
  const tariff = inp.tariff ?? loadTariff();

  const vehicles: PlanVehicle[] = solution.routes.map((route, ri) => {
    const rv = vehById.get(route.vehicle_id);
    const capKg = rv?.capacity[0] ?? 0;
    const capPal = rv?.capacity[1] ?? 0;
    const ref = rv?.ref ?? `veh-${route.vehicle_id}`;
    const vinfo = vehicleInfoFor(ref, inp.vehicleInfo);
    const tonnage = rv ? grossTonnage(rv, inp.vehicleInfo) : null;

    // group stops by trip_index preserving visiting order
    const byTrip = new Map<number, typeof route.stops>();
    for (const s of route.stops) {
      const arr = byTrip.get(s.trip_index) ?? [];
      arr.push(s);
      byTrip.set(s.trip_index, arr);
    }
    const tripIdx = [...byTrip.keys()].sort((a, b) => a - b);

    const trips: PlanTrip[] = tripIdx.map((ti) => {
      const stopsRaw = byTrip.get(ti)!;
      // Independent replay of the trip from the matrix and the published rule
      // (windows bound the unloading start; a shared drop is unloaded once).
      // Surge's reported times must agree with it; any disagreement, missed
      // window, shift or duty overrun invalidates the plan below.
      const tasks = stopsRaw.map((s) => taskById.get(s.task_id));
      const known = tasks.every((t) => t !== undefined);
      const first0 = stopsRaw[0];
      const firstTask = tasks[0];
      const tripStart = first0 && firstTask ? first0.arrival - leg.durSec(depotLoc, firstTask.location_id) : 0;
      const replay = known ? replayTrip(leg, depotLoc, tripStart, tasks as SurgeTask[]) : null;
      if (!known) violations.push({ type: 'UNKNOWN_TASK', vehicle_id: route.vehicle_id, trip: ti });
      let loadKg = 0, loadPallets = 0;
      const stops: PlanStop[] = stopsRaw.map((s, i) => {
        const task = tasks[i];
        const r = replay?.stops[i];
        const loc = task ? request.locations[task.location_id] : undefined;
        const lon = loc?.x ?? 0, lat = loc?.y ?? 0;
        const orderNo = task?.ref ?? String(s.task_id);
        const info = inp.day.deliveryEnrichment?.get(s.request_id) ?? inp.enrichment.get(orderNo) ?? null;
        const weightKg = task?.demand[0] ?? 0;
        const pallets = task?.demand[1] ?? 0;
        loadKg += weightKg; loadPallets += pallets;
        const twLate = task?.tw_late ?? 0;
        const lateBySec = r?.lateBySec ?? 0;
        if (r) {
          const drift = Math.max(Math.abs(s.arrival - r.arrival), Math.abs(s.service_start - r.serviceStart), Math.abs(s.departure - r.departure));
          if (drift > TIMING_TOL_SEC) violations.push({ type: 'TIMING', vehicle_id: route.vehicle_id, request_id: s.request_id, orderNo, drift });
          // The replay starts unloading inside a window unless every window had closed.
          if (!windowContains(r.serviceStart, r.windows) && lateBySec > TIMING_TOL_SEC)
            violations.push({ type: 'HARD_TW', vehicle_id: route.vehicle_id, request_id: s.request_id, actual: r.serviceStart, limit: twLate });
        }
        if (info?.requiresTailLift && (!rv || !hasTailLift(rv, inp.vehicleInfo))) violations.push({ type: 'TAIL_LIFT', vehicle_id: route.vehicle_id, request_id: s.request_id, orderNo });
        if (info?.maxTonnage != null && (tonnage == null || tonnage > info.maxTonnage))
          violations.push({ type: 'VEHICLE_SIZE', vehicle_id: route.vehicle_id, request_id: s.request_id, orderNo, actual: tonnage, limit: info.maxTonnage });
        // Shown as Surge reported them; the replay above only verifies them.
        const arrivalSec = s.arrival, serviceStartSec = s.service_start, departureSec = s.departure;
        return {
          requestId: s.request_id,
          orderId: info?.id ?? null,
          orderNo,
          customer: info?.customer ?? null,
          city: info?.city ?? null,
          lon, lat, seq: i + 1,
          type: s.type,
          arrivalSec,
          serviceStartSec,
          departureSec,
          ...(task?.time_windows&&r?{timeWindows:r.windows}:{}),
          twStartSec: task?.tw_early ?? 0,
          twEndSec: twLate,
          pallets, weightKg,
          // Time actually spent unloading here: 0 for a drop member that is not last.
          serviceMin: Math.round((departureSec - serviceStartSec) / 60),
          waitSec: waitSec(arrivalSec, serviceStartSec),
          travelToSec: r?.travelToSec ?? 0,
          lateBySec,
          requiresTailLift: info?info.requiresTailLift:false,
          maxTonnage: info?.maxTonnage ?? null,
          ...(r?.sharedDrop ? { sharedDrop: true } : {}),
        };
      });
      const startSec = stopsRaw.length ? tripStart : 0;
      const endSec = replay?.endSec ?? startSec;
      if (loadKg > capKg + 1) violations.push({ type: 'CAPACITY', dimension: 'kg', vehicle_id: route.vehicle_id, trip: ti, actual: loadKg, limit: capKg });
      if (loadPallets > capPal + 1e-6) violations.push({ type: 'CAPACITY', dimension: 'pallets', vehicle_id: route.vehicle_id, trip: ti, actual: loadPallets, limit: capPal });
      const tripKm = metersToKm(replay?.meters ?? 0);
      return {
        index: ti, startSec, endSec,
        distanceKm: tripKm,
        reloadSecAfter: 0, // filled below once we know the next trip's start
        loadKg, loadPallets,
        costFt: tripCost(tariff, { vehicleClass: vinfo?.vehicleClass ?? null, isSubcontractor: Boolean(vinfo?.isSubcontractor) }, { distanceKm: tripKm, drops: stops.length }, tripIdx.length),
        stops,
        geometry: null,
      };
    });
    // Duty: the first trip leaves no earlier than the shift start, each later
    // trip after the previous return plus reload, the last return by shift end,
    // and the whole day within max_duration.
    if (rv && trips.length) {
      const reload = rv.trip_reload_seconds ?? 0;
      if (rv.shift_early != null && trips[0]!.startSec < rv.shift_early - TIMING_TOL_SEC)
        violations.push({ type: 'SHIFT', vehicle_id: route.vehicle_id, actual: trips[0]!.startSec, limit: rv.shift_early });
      for (let i = 1; i < trips.length; i++)
        if (trips[i]!.startSec < trips[i - 1]!.endSec + reload - TIMING_TOL_SEC)
          violations.push({ type: 'RELOAD', vehicle_id: route.vehicle_id, trip: trips[i]!.index, actual: trips[i]!.startSec - trips[i - 1]!.endSec, limit: reload });
      const end = trips[trips.length - 1]!.endSec;
      if (rv.shift_late != null && end > rv.shift_late + TIMING_TOL_SEC)
        violations.push({ type: 'SHIFT', vehicle_id: route.vehicle_id, actual: end, limit: rv.shift_late });
      if (rv.max_duration != null && rv.max_duration > 0 && end - trips[0]!.startSec > rv.max_duration + TIMING_TOL_SEC)
        violations.push({ type: 'DURATION', vehicle_id: route.vehicle_id, actual: end - trips[0]!.startSec, limit: rv.max_duration });
    }
    // reload dwell = gap between a trip's depot return and the next trip's departure
    for (let i = 0; i < trips.length - 1; i++) {
      trips[i]!.reloadSecAfter = Math.max(0, trips[i + 1]!.startSec - trips[i]!.endSec);
    }

    const peakKg = trips.reduce((m, t) => Math.max(m, t.loadKg), 0);
    const peakPallets = trips.reduce((m, t) => Math.max(m, t.loadPallets), 0);
    const finishTimeSec = trips.length ? trips[trips.length - 1]!.endSec : 0;

    return {
      id: route.vehicle_id,
      ref,
      vehicleClass: vinfo?.vehicleClass ?? null,
      isSubcontractor: Boolean(vinfo?.isSubcontractor),
      tonnage,
      hasTailLift: rv ? hasTailLift(rv, inp.vehicleInfo) : false,
      color: colorForIndex(ri),
      capacityKg: capKg,
      capacityPallets: capPal,
      tripCount: route.trip_count,
      finishTimeSec,
      peakKg, peakPallets,
      distanceKm: metersToKm(route.distance),
      trips,
    };
  });

  // Fleet aggregates for inferring why an order went unassigned (Surge emits no
  // reason). request.vehicles is the available fleet (removed vehicles already filtered).
  const fleet = {
    maxKg: Math.max(0, ...request.vehicles.map((v) => v.capacity[0] ?? 0)),
    maxPallets: Math.max(0, ...request.vehicles.map((v) => v.capacity[1] ?? 0)),
    anyTailLift: request.vehicles.some((v) => hasTailLift(v, inp.vehicleInfo)),
    minTonnage: Math.min(Infinity, ...request.vehicles.map((v) => grossTonnage(v, inp.vehicleInfo) ?? Infinity)),
  };
  const reqDefById = new Map(request.requests.map((r) => [r.id, r]));

  const unassigned: PlanUnassigned[] = solution.unassigned.map((rid) => {
    const taskId = reqById.get(rid);
    const task = taskId != null ? taskById.get(taskId) : undefined;
    const loc = task ? request.locations[task.location_id] : undefined;
    const orderNo = task?.ref ?? String(rid);
    const info = inp.day.deliveryEnrichment?.get(rid) ?? inp.enrichment.get(orderNo) ?? null;
    return {
      requestId: rid,
      orderId: info?.id ?? null,
      orderNo,
      customer: info?.customer ?? null,
      city: info?.city ?? null,
      lon: loc?.x ?? info?.lon ?? null,
      lat: loc?.y ?? info?.lat ?? null,
      reason: null, // Surge does not emit per-order reasons; left explicit
      reasonCode: classifyUnassigned(reqDefById.get(rid), task, info, fleet),
    };
  });

  const deliveryStops = vehicles.reduce((n, v) => n + v.trips.reduce((m, t) => m + t.stops.length, 0), 0);
  const status = solution.status;
  // Equipment, GVW access, time windows and capacity violations invalidate the
  // plan, including when mapping historical solutions.
  const hardViolations = violations.filter((v) => !(v as { soft?: boolean }).soft);
  const valid = (status === 'OK' || status === 'LIMIT') && hardViolations.length === 0;

  // Estimated operating cost under the tariff (only used vehicles are charged).
  const perVehicle: PlanVehicleCost[] = vehicles.map((v) => {
    const c = vehicleCostFor(tariff, {
      vehicleClass: v.vehicleClass, isSubcontractor: v.isSubcontractor, distanceKm: v.distanceKm,
      trips: v.trips.map((t) => ({ distanceKm: t.distanceKm, drops: t.stops.length })),
    });
    const allocation=reconcileTripCosts(c.total,v.trips.map(trip=>trip.costFt!));
    for(const [index,trip] of v.trips.entries())trip.costFt=allocation[index]!;
    return { vehicleId: v.id, ref: v.ref, vehicleClass: v.vehicleClass, distanceKm: v.distanceKm, fixedCost: c.fixed, variableCost: c.variable, totalCost: c.total };
  });
  const cost: PlanCost = {
    currency: tariff.currency,
    source: tariff.source,
    total: perVehicle.reduce((n, c) => n + c.totalCost, 0),
    fixed: perVehicle.reduce((n, c) => n + c.fixedCost, 0),
    variable: perVehicle.reduce((n, c) => n + c.variableCost, 0),
    perVehicle,
  };
  const objective: 'vehicles' | 'distance' = request.config.lexicographic_objective === false ? 'distance' : 'vehicles';
  const document=inp.day.shipmentDocument,ids=new Set(request.requests.map(r=>r.id));
  const deliveries=document?.deliveries.filter(d=>ids.has(d.requestId));
  const shipmentIds=new Set(deliveries?.map(d=>d.shipmentId));

  const plan:Plan = {
    ...(inp.day.physicalLoading&&inp.day.physicalLoadingSha256?{physicalLoading:loadingSnapshot(inp.day.physicalLoading,inp.day.physicalLoadingSha256,vehicles)}:{}),
    ...(document&&inp.day.shipmentSha256?{shipmentMetadata:{datasetSha256:document.datasetSha256,sourceSha256:inp.day.shipmentSha256,
      loadingFeasibility:'not_evaluated' as const,deliveries:structuredClone(deliveries!),shipments:structuredClone(document.shipments.filter(s=>shipmentIds.has(s.id)))}}:{}),
    id: inp.planId,
    scenarioId: inp.scenarioId,
    scenarioRevision: inp.scenarioRevision,
    day: inp.day.def.isoDate,
    createdAt: inp.createdAt,
    source: inp.source,
    objective,
    provenance: {
      ...(inp.day.shipmentSha256?{shipmentSha256:inp.day.shipmentSha256}:{}),
      ...(inp.day.planningProfiles?.length?{planningProfiles:structuredClone(inp.day.planningProfiles)}:{}),
      ...(inp.day.datasetRequestSha256 ? { datasetSha256: inp.day.datasetRequestSha256 } : {}),
      ...(inp.day.planningPolicy ? { planningPolicy: structuredClone(inp.day.planningPolicy) } : {}),
      inputSha256: sha256(JSON.stringify(request)),
      solverConfig: request.config,
      termination: status,
      validation: { valid, violations },
    },
    stats: {
      // The scoped task count and Surge's explicit unassigned list are the
      // authoritative partition. Display references and even solver stop IDs
      // need not be unique, so counting either can under-report served loads.
      servedOrders: Math.max(0, inp.day.scopeTaskIds.size - unassigned.length),
      totalOrders: inp.day.scopeTaskIds.size,
      deliveryStops,
      trips: solution.stats.trips ?? vehicles.reduce((n, v) => n + v.tripCount, 0),
      vehiclesUsed: solution.stats.vehicles_used ?? vehicles.length,
      totalDistanceKm: metersToKm(solution.stats.total_distance ?? 0),
      solveElapsedSeconds: solution.stats.elapsed_seconds ?? null,
    },
    cost,
    depot: inp.day.depot,
    vehicles,
    unassigned,
  };
  plan.provenance.costing=captureCosting(plan,tariff);
  plan.provenance.fleet=captureFleet(plan,inp.fleet??{vehicles:request.vehicles,complete:false});
  return withPlanningEvidence(plan,inp.day);
}
