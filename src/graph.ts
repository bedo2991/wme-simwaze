import {
    AsyncWmeSDK,
    Node as WmeNode,
    PermanentHazard,
    RoadClosure,
    Segment,
    Street,
    Turn,
    TurnClosure,
} from "wme-sdk-typings";
import {
    computeCumulativeLengths,
    DEG_TO_RAD,
    distanceMeters,
    METERS_PER_DEG_LAT,
} from "./geo";
import {
    buildEdgeSpeedZones,
    buildHazardSpatialIndex,
    computeSegmentCurvatures,
} from "./graph/speedZones";
import { analyzeGraphTopology } from "./graph/topology";
import {
    buildNodeTransitions,
    computeTurnDeflectionDeg,
    turnKey,
} from "./graph/transitions";
import {
    computeEdgeCapacity,
    DRIVABLE_ROAD_TYPES,
    getRoadProfile,
    resolveEdgeLanes,
    WME_ROAD_TYPE,
} from "./roadProfiles";
import {
    evaluateSegmentDirectionRestriction,
    isClosureActiveAt,
    resolveEvalDateTime,
} from "./timeEval";
import {
    describeBugKind,
    DiagnosticTransition,
    DirectedEdge,
    GraphNode,
    RoadGraph,
} from "./types";

export { computeTurnDeflectionDeg, describeBugKind };

export interface NodeClosureInput {
    id?: string;
    segmentId: number;
    isForward: boolean;
    fromNodeClosed: boolean;
    toNodeClosed?: boolean;
    active?: boolean;
    status: RoadClosure["status"];
    startDate: string | null;
    endDate: string | null;
}

export interface RawGraphInput {
    segments: Segment[];
    nodes: WmeNode[];
    turns: Turn[];
    roadClosures: RoadClosure[];
    turnClosures: TurnClosure[];
    streets: Street[];
    isLeftHandTraffic: boolean;
    isImperial: boolean;
    fallbackTurnAllowed?: Map<string, boolean>;
    viewportBBox?: [number, number, number, number] | null;
    preCulled?: boolean;
    permanentHazards?: PermanentHazard[];
    evalTimestamp?: string | null;
    nowMs?: number;
    closuresLayerVisible?: boolean;
    roadClosuresFailed?: boolean;
    turnClosuresFailed?: boolean;
    nodeClosures?: NodeClosureInput[];
}

const MPH_TO_KMH = 1.609344;
const MAX_FALLBACK_TURN_CACHE_SIZE = 12_000;
const FALLBACK_TURN_CACHE = new Map<string, boolean>();

export function invalidateFallbackTurnCache(): void {
    FALLBACK_TURN_CACHE.clear();
}

export function computeGraphCullBBox(
    viewportBBox: readonly number[] | null | undefined
): [number, number, number, number] | null {
    if (!viewportBBox || viewportBBox.length < 4) return null;
    const [west, south, east, north] = viewportBBox;
    if (
        !Number.isFinite(west) ||
        !Number.isFinite(south) ||
        !Number.isFinite(east) ||
        !Number.isFinite(north)
    ) {
        return null;
    }
    const padLon = Math.max(0.022, (east - west) * 1.5);
    const padLat = Math.max(0.018, (north - south) * 1.5);
    return [west - padLon, south - padLat, east + padLon, north + padLat];
}

function segmentIntersectsCullBox(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number
): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    let t0 = 0;
    let t1 = 1;
    const checks: readonly [number, number][] = [
        [-dx, ax - minX],
        [dx, maxX - ax],
        [-dy, ay - minY],
        [dy, maxY - ay],
    ];
    for (const [p, q] of checks) {
        if (Math.abs(p) < 1e-12) {
            if (q < 0) return false;
        } else {
            const r = q / p;
            if (p < 0) {
                if (r > t1) return false;
                if (r > t0) t0 = r;
            } else {
                if (r < t0) return false;
                if (r < t1) t1 = r;
            }
        }
    }
    return t0 <= t1;
}

function coordsIntersectBBox(
    coords: readonly number[][],
    bbox: readonly [number, number, number, number]
): boolean {
    const [minX, minY, maxX, maxY] = bbox;
    for (let i = 0; i < coords.length; i++) {
        const pt = coords[i];
        const x = pt[0];
        const y = pt[1];
        if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
            return true;
        }
        if (i > 0) {
            const prev = coords[i - 1];
            if (segmentIntersectsCullBox(prev[0], prev[1], x, y, minX, minY, maxX, maxY)) {
                return true;
            }
        }
    }
    return false;
}

function hazardIntersectsBBox(
    h: PermanentHazard,
    bbox: readonly [number, number, number, number],
    hasKeptSegment: (segmentId: number) => boolean
): boolean {
    if (h.segmentId != null && hasKeptSegment(h.segmentId)) {
        return true;
    }
    const [minX, minY, maxX, maxY] = bbox;
    if (h.geometry.type === "Point") {
        const [lon, lat] = h.geometry.coordinates;
        return lon >= minX && lon <= maxX && lat >= minY && lat <= maxY;
    }
    if (h.geometry.type === "Polygon") {
        const ring = h.geometry.coordinates[0] ?? [];
        return ring.length > 0 && coordsIntersectBBox(ring, bbox);
    }
    return true;
}

export function getSegmentAllowedDirections(seg: Segment): {
    fwdAllowed: boolean;
    revAllowed: boolean;
    isDirectionless: boolean;
} {
    if (seg.isTwoWay || (seg.isAtoB && seg.isBtoA)) {
        return { fwdAllowed: true, revAllowed: true, isDirectionless: false };
    }
    if (seg.isAtoB) {
        return { fwdAllowed: true, revAllowed: false, isDirectionless: false };
    }
    if (seg.isBtoA) {
        return { fwdAllowed: false, revAllowed: true, isDirectionless: false };
    }
    const noDir = Boolean(seg.allowNoDirection);
    return { fwdAllowed: noDir, revAllowed: noDir, isDirectionless: true };
}

function computeUnrestrictedFreewaySpeedKmh(segId: number, isForward: boolean): number {
    const hash =
        (Math.imul(Math.abs(segId) + 1, 2654435761) ^ (isForward ? 0x9e3779b9 : 0x517cc1b7)) >>> 0;
    return 130 + (hash % 61); // 130..190 km/h
}

async function safeSdkArrayWithStatus<T>(
    fn: () => Promise<T[]> | T[],
    label: string
): Promise<{ items: T[]; failed: boolean }> {
    try {
        const res = await fn();
        return { items: Array.isArray(res) ? res : [], failed: false };
    } catch (err) {
        console.debug(`SimWaze: ${label} threw, falling back to []:`, err);
        return { items: [], failed: true };
    }
}

async function safeSdkArray<T>(fn: () => Promise<T[]> | T[], label: string): Promise<T[]> {
    return (await safeSdkArrayWithStatus(fn, label)).items;
}

async function safeSdkValue<T>(fn: () => Promise<T> | T, fallback: T, label: string): Promise<T> {
    try {
        return await fn();
    } catch (err) {
        console.debug(`SimWaze: ${label} threw, using fallback:`, err);
        return fallback;
    }
}

export function hasSdkNodeClosureProperty(roadClosures: readonly RoadClosure[]): boolean {
    for (const rc of roadClosures) {
        const rec = rc as unknown as Record<string, unknown> | null;
        if (!rec || typeof rec !== "object") continue;
        if (typeof rec.fromNodeClosed === "boolean" || typeof rec.toNodeClosed === "boolean") {
            return true;
        }
    }
    return false;
}

/**
 * Fallback reader for legacy `W.model.roadClosures` / `W.models.roadClosures` when the
 * WME SDK `RoadClosure` read model does not yet expose `fromNodeClosed`.
 * Fully guarded against missing/changed `W` globals so script execution cannot break.
 */
export function extractLegacyWNodeClosures(explicitW?: unknown): NodeClosureInput[] {
    try {
        const g = globalThis as Record<string, unknown>;
        const unsafeWin = g.unsafeWindow as Record<string, unknown> | undefined;
        const wObj = explicitW !== undefined ? explicitW : (g.W ?? unsafeWin?.W);
        if (!wObj || typeof wObj !== "object") return [];

        const wRec = wObj as Record<string, unknown>;
        const model = wRec.model as Record<string, unknown> | undefined;
        const models = wRec.models as Record<string, unknown> | undefined;
        const rcModel = (model?.roadClosures ?? models?.roadClosures) as
            | Record<string, unknown>
            | undefined;
        if (!rcModel || typeof rcModel !== "object") return [];

        let rawItems: unknown;
        if (typeof rcModel.getObjectArray === "function") {
            rawItems = (rcModel.getObjectArray as () => unknown)();
        } else if (rcModel.objects && typeof rcModel.objects === "object") {
            rawItems = Object.values(rcModel.objects as Record<string, unknown>);
        }
        if (!Array.isArray(rawItems)) return [];

        const out: NodeClosureInput[] = [];
        for (const item of rawItems) {
            try {
                if (!item || typeof item !== "object") continue;
                const itemRec = item as Record<string, unknown>;
                if (itemRec.state === "Delete" || itemRec.isDeleted === true) continue;
                const attrs = (
                    typeof itemRec.attributes === "object" && itemRec.attributes !== null
                        ? itemRec.attributes
                        : itemRec
                ) as Record<string, unknown>;

                if (typeof attrs.closureType === "string" && attrs.closureType !== "SEGMENT") {
                    continue;
                }
                if (
                    (Number(attrs.fromSegID) > 0 && Number(attrs.toSegID) > 0) ||
                    Number(attrs.nodeConnID) > 0
                ) {
                    continue;
                }
                const fromNodeClosed = attrs.fromNodeClosed === true;
                const toNodeClosed = attrs.toNodeClosed === true;
                if (!fromNodeClosed && !toNodeClosed) continue;

                const segmentId = Number(attrs.segID ?? attrs.segmentId);
                if (!Number.isFinite(segmentId) || segmentId <= 0) continue;

                const isForward =
                    typeof attrs.forward === "boolean"
                        ? attrs.forward
                        : typeof attrs.isForward === "boolean"
                          ? attrs.isForward
                          : null;
                if (isForward === null) continue;

                const active =
                    typeof attrs.active === "boolean"
                        ? attrs.active
                        : typeof itemRec.active === "boolean"
                          ? itemRec.active
                          : undefined;

                const id = attrs.id != null ? String(attrs.id) : undefined;
                const status = (
                    typeof attrs.closureStatus === "string" && attrs.closureStatus
                        ? attrs.closureStatus
                        : typeof attrs.status === "string" && attrs.status
                          ? attrs.status
                          : active === true
                            ? "ACTIVE"
                            : active === false
                              ? "NOT_STARTED"
                              : "UNKNOWN"
                ) as RoadClosure["status"];
                const startDate = typeof attrs.startDate === "string" ? attrs.startDate : null;
                const endDate = typeof attrs.endDate === "string" ? attrs.endDate : null;

                out.push({
                    id,
                    segmentId,
                    isForward,
                    fromNodeClosed,
                    toNodeClosed,
                    ...(active !== undefined ? { active } : {}),
                    status,
                    startDate,
                    endDate,
                });
            } catch {
                // Skip malformed or partially-removed closure model entry
            }
        }
        return out;
    } catch {
        return [];
    }
}

export async function fetchRawGraphData(
    wmeSDK: AsyncWmeSDK,
    evalTimestamp: string | null = null,
    legacyW?: unknown
): Promise<RawGraphInput> {
    const [
        rawSegments,
        rawNodes,
        turns,
        roadClosuresRes,
        turnClosuresRes,
        streets,
        topCountry,
        userSettings,
        mapExtent,
        rawHazards,
        closuresLayerVisible,
    ] = await Promise.all([
        wmeSDK.DataModel.Segments.getAll(),
        wmeSDK.DataModel.Nodes.getAll(),
        safeSdkArray(() => wmeSDK.DataModel.Turns.getAll(), "Turns.getAll"),
        safeSdkArrayWithStatus(() => wmeSDK.DataModel.RoadClosures.getAll(), "RoadClosures.getAll"),
        safeSdkArrayWithStatus(() => wmeSDK.DataModel.TurnClosures.getAll(), "TurnClosures.getAll"),
        safeSdkArray(() => wmeSDK.DataModel.Streets.getAll(), "Streets.getAll"),
        safeSdkValue(() => wmeSDK.DataModel.Countries.getTopCountry(), null, "Countries.getTopCountry"),
        safeSdkValue(() => wmeSDK.Settings.getUserSettings(), null, "Settings.getUserSettings"),
        safeSdkValue(() => wmeSDK.Map.getMapExtent(), null, "Map.getMapExtent"),
        safeSdkArray(() => wmeSDK.DataModel.PermanentHazards.getAll(), "PermanentHazards.getAll"),
        safeSdkValue(
            () => wmeSDK.LayerSwitcher.getWMELayerVisibility({ layerName: "closures" }),
            true,
            "LayerSwitcher.getWMELayerVisibility(closures)"
        ),
    ]);
    const roadClosures = roadClosuresRes.items;
    const turnClosures = turnClosuresRes.items;
    const sdkProvidesNodeClosures = hasSdkNodeClosureProperty(roadClosures);
    const nodeClosures = sdkProvidesNodeClosures ? [] : extractLegacyWNodeClosures(legacyW);

    const viewportBBox: [number, number, number, number] | null =
        mapExtent && mapExtent.length >= 4
            ? [mapExtent[0], mapExtent[1], mapExtent[2], mapExtent[3]]
            : null;
    const cullBBox = computeGraphCullBBox(viewportBBox);

    const segments: Segment[] = cullBBox
        ? rawSegments.filter(
              (s: Segment) =>
                  s.geometry?.coordinates && coordsIntersectBBox(s.geometry.coordinates, cullBBox)
          )
        : rawSegments;

    const segById = new Map<number, Segment>();
    for (const seg of segments) {
        segById.set(seg.id, seg);
    }

    const nodes: WmeNode[] = cullBBox
        ? rawNodes.filter((n: WmeNode) => {
              const c = n.geometry?.coordinates;
              if (
                  c &&
                  c[0] >= cullBBox[0] &&
                  c[0] <= cullBBox[2] &&
                  c[1] >= cullBBox[1] &&
                  c[1] <= cullBBox[3]
              ) {
                  return true;
              }
              return n.connectedSegmentIds.some((id: number) => segById.has(id));
          })
        : rawNodes;

    const permanentHazards: PermanentHazard[] = cullBBox
        ? rawHazards.filter((h: PermanentHazard) =>
              hazardIntersectsBBox(h, cullBBox, (id) => segById.has(id))
          )
        : rawHazards;

    const turnLookup = new Set<string>();
    const directedEdgesWithTurnRecords = new Set<string>();
    for (const t of turns) {
        if (!t.isPathTurn && !t.isJunctionBoxTurn && t.segmentPath.length === 0) {
            turnLookup.add(turnKey(t.fromSegmentId, t.fromSegmentFwd, t.toSegmentId, t.toSegmentFwd));
            directedEdgesWithTurnRecords.add(`${t.fromSegmentId}:${t.fromSegmentFwd ? 1 : 0}`);
        }
    }

    if (FALLBACK_TURN_CACHE.size > MAX_FALLBACK_TURN_CACHE_SIZE) {
        FALLBACK_TURN_CACHE.clear();
    }

    const fallbackTurnAllowed = new Map<string, boolean>();
    const missingChecks: Array<{
        key: string;
        cacheKey: string;
        fromSegmentId: number;
        nodeId: number;
        toSegmentId: number;
    }> = [];

    for (const node of nodes) {
        const segIds = node.connectedSegmentIds;
        if (segIds.length < 2) continue;

        const isRoundaboutNode = segIds.some((id: number) => segById.get(id)?.junctionId != null);
        if (isRoundaboutNode) continue;

        const allConnectedLoaded = segIds.every((id: number) => segById.has(id));

        for (const fromId of segIds) {
            const fromSeg = segById.get(fromId);
            if (!fromSeg || !DRIVABLE_ROAD_TYPES.has(fromSeg.roadType)) continue;
            if (fromSeg.fromNodeId === fromSeg.toNodeId) continue;
            const fromDirs = getSegmentAllowedDirections(fromSeg);
            const arriveDirs: boolean[] = [];
            if (fromSeg.toNodeId === node.id && fromDirs.fwdAllowed) arriveDirs.push(true);
            if (fromSeg.fromNodeId === node.id && fromDirs.revAllowed) arriveDirs.push(false);
            if (arriveDirs.length === 0) continue;

            for (const toId of segIds) {
                if (fromId === toId) continue;
                const toSeg = segById.get(toId);
                if (!toSeg || !DRIVABLE_ROAD_TYPES.has(toSeg.roadType)) continue;
                if (toSeg.fromNodeId === toSeg.toNodeId) continue;
                const toDirs = getSegmentAllowedDirections(toSeg);
                const departDirs: boolean[] = [];
                if (toSeg.fromNodeId === node.id && toDirs.fwdAllowed) departDirs.push(true);
                if (toSeg.toNodeId === node.id && toDirs.revAllowed) departDirs.push(false);
                if (departDirs.length === 0) continue;

                for (const fromFwd of arriveDirs) {
                    const fromEdgeHasTurns =
                        allConnectedLoaded &&
                        directedEdgesWithTurnRecords.has(`${fromId}:${fromFwd ? 1 : 0}`);
                    for (const toFwd of departDirs) {
                        const k = turnKey(fromId, fromFwd, toId, toFwd);
                        if (turnLookup.has(k)) continue;
                        if (fromEdgeHasTurns) {
                            fallbackTurnAllowed.set(k, false);
                            continue;
                        }
                        const ck = `${node.id}|${k}`;
                        const cached = FALLBACK_TURN_CACHE.get(ck);
                        if (cached !== undefined) {
                            fallbackTurnAllowed.set(k, cached);
                        } else if (missingChecks.length < 800) {
                            missingChecks.push({
                                key: k,
                                cacheKey: ck,
                                fromSegmentId: fromId,
                                nodeId: node.id,
                                toSegmentId: toId,
                            });
                        }
                    }
                }
            }
        }
    }

    if (missingChecks.length > 0) {
        await Promise.all(
            missingChecks.map(async (chk) => {
                try {
                    const allowed = await wmeSDK.DataModel.Turns.isTurnAllowed({
                        fromSegmentId: chk.fromSegmentId,
                        nodeId: chk.nodeId,
                        toSegmentId: chk.toSegmentId,
                    });
                    FALLBACK_TURN_CACHE.set(chk.cacheKey, allowed);
                    fallbackTurnAllowed.set(chk.key, allowed);
                } catch {
                    // Ignore unloaded/virtual node check errors
                }
            })
        );
    }

    return {
        segments,
        nodes,
        turns,
        roadClosures,
        turnClosures,
        streets,
        isLeftHandTraffic: Boolean(topCountry?.isLeftHandTraffic),
        isImperial: Boolean(userSettings?.isImperial),
        fallbackTurnAllowed,
        viewportBBox,
        preCulled: Boolean(cullBBox),
        permanentHazards,
        evalTimestamp,
        closuresLayerVisible,
        roadClosuresFailed: roadClosuresRes.failed,
        turnClosuresFailed: turnClosuresRes.failed,
        nodeClosures,
    };
}

export async function buildRoadGraphFromSDK(
    wmeSDK: AsyncWmeSDK,
    evalTimestamp: string | null = null,
    legacyW?: unknown
): Promise<RoadGraph> {
    const raw = await fetchRawGraphData(wmeSDK, evalTimestamp, legacyW);
    return buildRoadGraphFromRawData(raw);
}

export function buildRoadGraphFromRawData(raw: RawGraphInput): RoadGraph {
    const edges = new Map<string, DirectedEdge>();
    const edgeList: DirectedEdge[] = [];
    const nodes = new Map<number, GraphNode>();
    const outgoing = new Map<string, DiagnosticTransition[]>();

    const streetNameById = new Map<number, string>();
    for (const st of raw.streets) {
        if (st.name) {
            streetNameById.set(st.id, st.name);
        }
    }

    const evalDt = resolveEvalDateTime(raw.evalTimestamp, raw.nowMs);

    const closuresLayerOff =
        raw.closuresLayerVisible === false &&
        raw.roadClosures.length === 0 &&
        raw.turnClosures.length === 0;
    const missingRoadClosureRecords = Boolean(raw.roadClosuresFailed) || closuresLayerOff;
    const missingTurnClosureRecords = Boolean(raw.turnClosuresFailed) || closuresLayerOff;

    // Index active road closures by directed edge ID for the selected timestamp
    const closedEdges = new Set<string>();
    const segmentsWithClosureRecords = new Set<number>();
    const sdkClosureById = new Map<string, RoadClosure>();
    const pendingNodeClosures: Array<{
        segmentId: number;
        isForward: boolean;
        fromNodeClosed: boolean;
        toNodeClosed: boolean;
    }> = [];

    for (const rc of raw.roadClosures) {
        if (typeof rc.id === "string" && rc.id) {
            sdkClosureById.set(rc.id, rc);
        }
        const segId = Number(rc.segmentId);
        if (!Number.isFinite(segId)) continue;
        segmentsWithClosureRecords.add(segId);
        if (!isClosureActiveAt(rc, evalDt)) continue;
        closedEdges.add(`${segId}:${rc.isForward ? "F" : "R"}`);

        const rcRec = rc as unknown as Record<string, unknown>;
        const sdkFromClosed = rcRec.fromNodeClosed === true;
        const sdkToClosed = rcRec.toNodeClosed === true;
        if (sdkFromClosed || sdkToClosed) {
            pendingNodeClosures.push({
                segmentId: segId,
                isForward: Boolean(rc.isForward),
                fromNodeClosed: sdkFromClosed,
                toNodeClosed: sdkToClosed,
            });
        }
    }

    if (!hasSdkNodeClosureProperty(raw.roadClosures) && raw.nodeClosures) {
        for (const nc of raw.nodeClosures) {
            const segId = Number(nc.segmentId);
            if (!Number.isFinite(segId) || segId <= 0) continue;
            if (!evalDt.isCustom && nc.active === false) continue;

            const edgeDirKey = `${segId}:${nc.isForward ? "F" : "R"}`;
            if (!missingRoadClosureRecords) {
                if (nc.id && sdkClosureById.size > 0 && !sdkClosureById.has(nc.id)) {
                    continue;
                }
                const refClosure = (nc.id ? sdkClosureById.get(nc.id) : undefined) ?? nc;
                if (!isClosureActiveAt(refClosure, evalDt)) continue;
                if (!closedEdges.has(edgeDirKey)) continue;
            } else {
                segmentsWithClosureRecords.add(segId);
                if (!isClosureActiveAt(nc, evalDt)) continue;
                closedEdges.add(edgeDirKey);
            }

            pendingNodeClosures.push({
                segmentId: segId,
                isForward: Boolean(nc.isForward),
                fromNodeClosed: Boolean(nc.fromNodeClosed),
                toNodeClosed: Boolean(nc.toNodeClosed),
            });
        }
    }

    // Index active turn closures by "fromSegId->toSegId" for the selected timestamp
    const closedTurns = new Set<string>();
    for (const tc of raw.turnClosures) {
        const fromId = Number(tc.fromSegmentId);
        const toId = Number(tc.toSegmentId);
        if (!Number.isFinite(fromId) || !Number.isFinite(toId)) continue;
        segmentsWithClosureRecords.add(fromId);
        segmentsWithClosureRecords.add(toId);
        if (!isClosureActiveAt(tc, evalDt)) continue;
        closedTurns.add(`${fromId}->${toId}`);
    }

    const directTurnsByKey = new Map<string, Turn>();
    const pathTurns: Turn[] = [];
    for (const t of raw.turns) {
        if (!t.isPathTurn && !t.isJunctionBoxTurn && t.segmentPath.length === 0) {
            directTurnsByKey.set(
                turnKey(t.fromSegmentId, t.fromSegmentFwd, t.toSegmentId, t.toSegmentFwd),
                t
            );
        } else {
            pathTurns.push(t);
        }
    }

    const cullBBox = raw.preCulled ? null : computeGraphCullBBox(raw.viewportBBox);
    const inputSegments = cullBBox
        ? raw.segments.filter(
              (s) => s.geometry?.coordinates && coordsIntersectBBox(s.geometry.coordinates, cullBBox)
          )
        : raw.segments;

    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;

    const loadedSegIds = new Set<number>();
    const roundaboutNodeIds = new Set<number>();
    const segById = new Map<number, Segment>();

    for (const seg of inputSegments) {
        loadedSegIds.add(seg.id);
        segById.set(seg.id, seg);
        if (seg.junctionId != null) {
            if (seg.fromNodeId != null) roundaboutNodeIds.add(seg.fromNodeId);
            if (seg.toNodeId != null) roundaboutNodeIds.add(seg.toNodeId);
        }
        for (const pt of seg.geometry.coordinates) {
            if (pt[0] < minLon) minLon = pt[0];
            if (pt[1] < minLat) minLat = pt[1];
            if (pt[0] > maxLon) maxLon = pt[0];
            if (pt[1] > maxLat) maxLat = pt[1];
        }
    }

    const inputNodes = cullBBox
        ? raw.nodes.filter((n) => {
              const c = n.geometry?.coordinates;
              if (
                  c &&
                  c[0] >= cullBBox[0] &&
                  c[0] <= cullBBox[2] &&
                  c[1] >= cullBBox[1] &&
                  c[1] <= cullBBox[3]
              ) {
                  return true;
              }
              return n.connectedSegmentIds.some((id) => loadedSegIds.has(id));
          })
        : raw.nodes;

    const rawHazards = raw.permanentHazards ?? [];
    const inputHazards = cullBBox
        ? rawHazards.filter((h) => hazardIntersectsBBox(h, cullBBox, (id) => loadedSegIds.has(id)))
        : rawHazards;

    const bounds: [number, number, number, number] | null =
        Number.isFinite(minLon) && Number.isFinite(maxLon)
            ? [minLon, minLat, maxLon, maxLat]
            : null;

    const refLon = bounds ? (bounds[0] + bounds[2]) * 0.5 : 0;
    const refLat = bounds ? (bounds[1] + bounds[3]) * 0.5 : 0;
    const cosLat = Math.max(0.1, Math.cos(refLat * DEG_TO_RAD));
    const metersPerDegLon = METERS_PER_DEG_LAT * cosLat;


    for (const n of inputNodes) {
        let totalLanes = 0;
        for (const segId of n.connectedSegmentIds) {
            const s = segById.get(segId);
            if (!s) continue;
            const p = getRoadProfile(s.roadType);
            totalLanes += resolveEdgeLanes(s, true, p);
        }
        nodes.set(n.id, {
            id: n.id,
            lon: n.geometry.coordinates[0],
            lat: n.geometry.coordinates[1],
            connectedSegmentIds: n.connectedSegmentIds,
            lanesCapacity: Math.max(2, totalLanes),
        });
    }

    // If TurnClosure records are unavailable (e.g., Closures layer unchecked or SDK getAll threw),
    // infer roundabout turn closures when adjacent segments with hasClosures=true meet at a roundabout
    // node that also has at least one open arm, so segments themselves are not marked closed.
    if (!evalDt.isCustom && missingTurnClosureRecords) {
        for (const nodeId of roundaboutNodeIds) {
            const node = nodes.get(nodeId);
            if (!node) continue;

            let hasOpenArm = false;
            const inSegs: Segment[] = [];
            const outSegs: Segment[] = [];

            for (const segId of node.connectedSegmentIds) {
                const seg = segById.get(segId);
                if (!seg || !DRIVABLE_ROAD_TYPES.has(seg.roadType) || !seg.isDrivable) continue;
                if (!seg.hasClosures) {
                    hasOpenArm = true;
                    continue;
                }
                const dirs = getSegmentAllowedDirections(seg);
                if ((seg.toNodeId === nodeId && dirs.fwdAllowed) || (seg.fromNodeId === nodeId && dirs.revAllowed)) {
                    inSegs.push(seg);
                }
                if ((seg.fromNodeId === nodeId && dirs.fwdAllowed) || (seg.toNodeId === nodeId && dirs.revAllowed)) {
                    outSegs.push(seg);
                }
            }

            if (!hasOpenArm || inSegs.length === 0 || outSegs.length === 0) continue;

            for (const inSeg of inSegs) {
                for (const outSeg of outSegs) {
                    if (inSeg.id === outSeg.id) continue;
                    segmentsWithClosureRecords.add(inSeg.id);
                    segmentsWithClosureRecords.add(outSeg.id);
                    closedTurns.add(`${inSeg.id}->${outSeg.id}`);
                }
            }
        }
    }

    const lonSpan = bounds ? Math.max(1e-5, bounds[2] - bounds[0]) : 1;
    const latSpan = bounds ? Math.max(1e-5, bounds[3] - bounds[1]) : 1;
    const isBoundaryNode = (nodeId: number | null, fallbackPt: [number, number]): boolean => {
        if (nodeId === null) return true;
        const node = nodes.get(nodeId);
        if (node && node.connectedSegmentIds.length <= 1) return true;
        if (!bounds || !node) return false;
        const marginLon = lonSpan * 0.12;
        const marginLat = latSpan * 0.12;
        const ptLon = node ? node.lon : fallbackPt[0];
        const ptLat = node ? node.lat : fallbackPt[1];
        return (
            ptLon <= bounds[0] + marginLon ||
            ptLon >= bounds[2] - marginLon ||
            ptLat <= bounds[1] + marginLat ||
            ptLat >= bounds[3] - marginLat
        );
    };

    const borderLonMargin = 18 / metersPerDegLon;
    const borderLatMargin = 18 / METERS_PER_DEG_LAT;
    const isAtMapBorder = (nodeId: number | null, pt: [number, number]): boolean => {
        if (nodeId != null) {
            const node = nodes.get(nodeId);
            if (node && node.connectedSegmentIds.some((id) => !loadedSegIds.has(id))) {
                return true;
            }
        }
        if (raw.viewportBBox && raw.viewportBBox.length >= 4) {
            const [west, south, east, north] = raw.viewportBBox;
            if (
                pt[0] <= west + borderLonMargin ||
                pt[0] >= east - borderLonMargin ||
                pt[1] <= south + borderLatMargin ||
                pt[1] >= north - borderLatMargin
            ) {
                return true;
            }
        }
        return false;
    };

    // Pre-index Permanent Hazards once before constructing directed edges
    const hazardIndex = buildHazardSpatialIndex(inputHazards, cosLat);

    const edgesLeavingNode = new Map<number, DirectedEdge[]>();
    const edgesEnteringNode = new Map<number, DirectedEdge[]>();
    const drivableSegments: Segment[] = [];
    const normCoordsBySegId = new Map<number, [number, number][]>();

    for (const seg of inputSegments) {
        if (!DRIVABLE_ROAD_TYPES.has(seg.roadType) || !seg.isDrivable) continue;
        const rawCoords = seg.geometry.coordinates;
        if (!rawCoords || rawCoords.length < 2) continue;
        drivableSegments.push(seg);

        let segMinLon = Infinity;
        let segMinLat = Infinity;
        let segMaxLon = -Infinity;
        let segMaxLat = -Infinity;
        const coords: [number, number][] = new Array(rawCoords.length);
        for (let i = 0; i < rawCoords.length; i++) {
            const lon = rawCoords[i][0];
            const lat = rawCoords[i][1];
            coords[i] = [lon, lat];
            if (lon < segMinLon) segMinLon = lon;
            if (lat < segMinLat) segMinLat = lat;
            if (lon > segMaxLon) segMaxLon = lon;
            if (lat > segMaxLat) segMaxLat = lat;
        }
        const segBBox: [number, number, number, number] = [
            segMinLon,
            segMinLat,
            segMaxLon,
            segMaxLat,
        ];

        // Ensure A->B geometry physically starts at fromNodeId and ends at toNodeId
        if (seg.fromNodeId != null && seg.toNodeId != null && seg.fromNodeId !== seg.toNodeId) {
            const fromNode = nodes.get(seg.fromNodeId);
            const toNode = nodes.get(seg.toNodeId);
            if (fromNode && toNode) {
                const startPt = coords[0];
                const endPt = coords[coords.length - 1];
                const dStartFrom = distanceMeters(
                    startPt[0],
                    startPt[1],
                    fromNode.lon,
                    fromNode.lat,
                    cosLat
                );
                const dStartTo = distanceMeters(
                    startPt[0],
                    startPt[1],
                    toNode.lon,
                    toNode.lat,
                    cosLat
                );
                const dEndFrom = distanceMeters(
                    endPt[0],
                    endPt[1],
                    fromNode.lon,
                    fromNode.lat,
                    cosLat
                );
                const dEndTo = distanceMeters(
                    endPt[0],
                    endPt[1],
                    toNode.lon,
                    toNode.lat,
                    cosLat
                );
                if (dStartTo + 1 < dStartFrom && dEndFrom + 1 < dEndTo) {
                    coords.reverse();
                }
            }
        }
        normCoordsBySegId.set(seg.id, coords);

        const { cumLengths: fwdCumLengths, totalLength } = computeCumulativeLengths(coords, cosLat);
        const lengthMeters = totalLength > 0.1 ? totalLength : Math.max(seg.length || 1, 1);

        const { fwdAllowed, revAllowed, isDirectionless } = getSegmentAllowedDirections(seg);
        const isTwoWay = fwdAllowed && revAllowed;

        // Precompute curvature samples once per segment (shared between F and R)
        const curvatures =
            fwdAllowed || revAllowed
                ? computeSegmentCurvatures(seg, coords, fwdCumLengths, totalLength, cosLat)
                : [];

        const profile = getRoadProfile(seg.roadType);
        const streetName =
            (seg.primaryStreetId != null ? streetNameById.get(seg.primaryStreetId) : undefined) ??
            `${profile.label} #${seg.id}`;

        const createDirectedEdge = (isForward: boolean, canDrive: boolean): DirectedEdge | null => {
            if (!canDrive) return null;
            const id = `${seg.id}:${isForward ? "F" : "R"}`;

            let edgeCoords: [number, number][];
            let cumLengths: number[];
            if (isForward) {
                edgeCoords = coords;
                cumLengths = fwdCumLengths;
            } else {
                const n = coords.length;
                edgeCoords = new Array(n);
                cumLengths = new Array(n);
                for (let i = 0; i < n; i++) {
                    edgeCoords[i] = coords[n - 1 - i];
                    cumLengths[i] = Math.max(0, totalLength - fwdCumLengths[n - 1 - i]);
                }
            }

            const rawLimit = isForward ? seg.fwdSpeedLimit : seg.revSpeedLimit;
            const isFreeway =
                seg.roadType === WME_ROAD_TYPE.FREEWAY ||
                seg.routingRoadType === WME_ROAD_TYPE.FREEWAY;
            const hasExplicitLimit = rawLimit != null && rawLimit > 0 && rawLimit < 1000;
            const hasUnrestrictedSpeed = isFreeway && !hasExplicitLimit;
            let speedKmh = hasExplicitLimit
                ? raw.isImperial
                    ? rawLimit * MPH_TO_KMH
                    : rawLimit
                : hasUnrestrictedSpeed
                  ? computeUnrestrictedFreewaySpeedKmh(seg.id, isForward)
                  : profile.defaultSpeedKmh;
            speedKmh = Math.max(10, Math.min(220, speedKmh));
            const speedMps = speedKmh / 3.6;

            const lanes = resolveEdgeLanes(seg, isForward, profile);
            const maxCapacity = computeEdgeCapacity(lengthMeters, lanes, profile);

            const hasExplicitClosure =
                closedEdges.has(id) ||
                (!evalDt.isCustom &&
                    missingRoadClosureRecords &&
                    seg.hasClosures &&
                    !segmentsWithClosureRecords.has(seg.id));
            const restrictionEffect = evaluateSegmentDirectionRestriction(seg, isForward, evalDt);
            const isBlockedRestriction = restrictionEffect === "BLOCKED";
            const restrictionPenaltyFactor = restrictionEffect === "DISCOURAGED" ? 4.0 : 1.0;
            const isClosed = hasExplicitClosure || isBlockedRestriction;

            const fromNodeId = isForward ? seg.fromNodeId : seg.toNodeId;
            const toNodeId = isForward ? seg.toNodeId : seg.fromNodeId;

            const isRoundaboutRing = seg.junctionId != null;
            const isShortRoundaboutFlare =
                !seg.isTwoWay &&
                lengthMeters <= 85 &&
                ((fromNodeId != null && roundaboutNodeIds.has(fromNodeId)) ||
                    (toNodeId != null && roundaboutNodeIds.has(toNodeId)));

            let spawnWeight =
                isRoundaboutRing || isShortRoundaboutFlare || isDirectionless
                    ? 0
                    : profile.spawnWeight;
            if (
                spawnWeight > 0 &&
                (isAtMapBorder(fromNodeId, edgeCoords[0]) || isBoundaryNode(fromNodeId, edgeCoords[0]))
            ) {
                spawnWeight *= profile.isHighwaySpawn ? 2.5 : 1.6;
            }
            if (isClosed) {
                spawnWeight = 0;
            }

            const destWeight =
                isClosed || isRoundaboutRing || isShortRoundaboutFlare ? 0 : profile.destWeight;

            const { speedZones, bumpDists, tollDists } = buildEdgeSpeedZones(
                seg,
                isForward,
                edgeCoords,
                cumLengths,
                totalLength,
                lengthMeters,
                speedMps,
                raw.isImperial,
                curvatures,
                segBBox,
                hazardIndex,
                cosLat
            );

            const firstPt = edgeCoords[0];
            const lastPt = edgeCoords[edgeCoords.length - 1];
            const index = edgeList.length;

            const edge: DirectedEdge = {
                index,
                id,
                segmentId: seg.id,
                isForward,
                isTwoWay,
                fromNodeId,
                toNodeId,
                junctionId: seg.junctionId ?? null,
                roadType: seg.roadType,
                routingRoadType: seg.routingRoadType,
                streetId: seg.primaryStreetId,
                streetName,
                coords: edgeCoords,
                cumLengths,
                lengthMeters,
                startXMeters: (firstPt[0] - refLon) * metersPerDegLon,
                startYMeters: (firstPt[1] - refLat) * METERS_PER_DEG_LAT,
                endXMeters: (lastPt[0] - refLon) * metersPerDegLon,
                endYMeters: (lastPt[1] - refLat) * METERS_PER_DEG_LAT,
                speedKmh,
                speedMps,
                hasUnrestrictedSpeed,
                lanes,
                maxCapacity,
                spawnWeight,
                destWeight,
                isClosed,
                isDrivableDirection: true,
                isMapBorderExit: false,
                isDeadEnd: false,
                restrictionPenaltyFactor,
                speedZones,
                bumpDists,
                tollDists,
            };

            edgeList.push(edge);
            edges.set(id, edge);
            outgoing.set(id, []);
            if (fromNodeId != null) {
                let list = edgesLeavingNode.get(fromNodeId);
                if (!list) {
                    list = [];
                    edgesLeavingNode.set(fromNodeId, list);
                }
                list.push(edge);
            }
            if (toNodeId != null) {
                let list = edgesEnteringNode.get(toNodeId);
                if (!list) {
                    list = [];
                    edgesEnteringNode.set(toNodeId, list);
                }
                list.push(edge);
            }
            return edge;
        };

        createDirectedEdge(true, fwdAllowed);
        createDirectedEdge(false, revAllowed);
    }

    const closedNodeIds = new Set<number>();
    const closedNodeSourceSeg = new Map<number, number>();
    if (!evalDt.isCustom) {
        for (const n of raw.nodes) {
            if ((n as unknown as Record<string, unknown>).isClosed === true) {
                closedNodeIds.add(n.id);
            }
        }
    }
    for (const pnc of pendingNodeClosures) {
        const closedEdgeId = `${pnc.segmentId}:${pnc.isForward ? "F" : "R"}`;
        const closedEdge = edges.get(closedEdgeId);
        if (!closedEdge || !closedEdge.isDrivableDirection || !closedEdge.isClosed) {
            continue;
        }
        if (!closedEdges.has(closedEdgeId)) {
            continue;
        }
        if (pnc.fromNodeClosed && closedEdge.fromNodeId != null) {
            closedNodeIds.add(closedEdge.fromNodeId);
            if (!closedNodeSourceSeg.has(closedEdge.fromNodeId)) {
                closedNodeSourceSeg.set(closedEdge.fromNodeId, closedEdge.segmentId);
            }
        }
        if (pnc.toNodeClosed && closedEdge.toNodeId != null) {
            closedNodeIds.add(closedEdge.toNodeId);
            if (!closedNodeSourceSeg.has(closedEdge.toNodeId)) {
                closedNodeSourceSeg.set(closedEdge.toNodeId, closedEdge.segmentId);
            }
        }
    }
    if (closedNodeIds.size > 0) {
        for (const edge of edgeList) {
            if (edge.fromNodeId != null && closedNodeIds.has(edge.fromNodeId)) {
                edge.spawnWeight = 0;
            }
        }
    }

    // Build legal & diagnostic node transitions (including roundabout PathTurns)
    buildNodeTransitions({
        edges,
        nodes,
        outgoing,
        edgesEnteringNode,
        edgesLeavingNode,
        segById,
        roundaboutNodeIds,
        directTurnsByKey,
        pathTurns,
        closedTurns,
        closedNodes: closedNodeIds,
        fallbackTurnAllowed: raw.fallbackTurnAllowed,
        evalDt,
        cosLat,
    });

    // Analyze connected components, dead-end branches, phantom gaps, and reachability
    const topology = analyzeGraphTopology({
        edges,
        edgeList,
        outgoing,
        drivableSegments,
        segById,
        normCoordsBySegId,
        viewportBBox: raw.viewportBBox ?? null,
        isAtMapBorder,
        cosLat,
    });

    return {
        edges,
        edgeList,
        nodes,
        outgoing,
        spawnEdgeIds: topology.spawnEdgeIds,
        spawnCumulativeWeights: topology.spawnCumulativeWeights,
        destEdgeIds: topology.destEdgeIds,
        destCumulativeWeights: topology.destCumulativeWeights,
        legallyReachableDestIds: topology.legallyReachableDestIds,
        canExitCorridorIds: topology.canExitCorridorIds,
        deadEndBranchEdgeIds: topology.deadEndBranchEdgeIds,
        isLeftHandTraffic: raw.isLeftHandTraffic,
        isImperial: raw.isImperial,
        cosLat,
        bounds,
        viewportBBox: raw.viewportBBox ?? null,
        closedNodeIds,
        closedNodeSourceSeg,
    };
}

export function pickWeightedEdgeId(
    edgeIds: string[],
    cumWeights: number[],
    rng: () => number = Math.random
): string | null {
    if (edgeIds.length === 0 || cumWeights.length === 0) return null;
    const total = cumWeights[cumWeights.length - 1];
    if (total <= 0) {
        return edgeIds[Math.floor(rng() * edgeIds.length)] ?? null;
    }
    const target = rng() * total;
    let lo = 0;
    let hi = cumWeights.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cumWeights[mid] >= target) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    return edgeIds[lo] ?? null;
}

export function edgeEndCoord(edge: DirectedEdge): [number, number] {
    return edge.coords[edge.coords.length - 1] ?? [0, 0];
}

export function edgeStartCoord(edge: DirectedEdge): [number, number] {
    return edge.coords[0] ?? [0, 0];
}

export function edgeMidCoord(edge: DirectedEdge): [number, number] {
    if (edge.coords.length === 0) return [0, 0];
    const mid = edge.coords[Math.floor(edge.coords.length / 2)];
    return mid ?? edge.coords[0];
}

export function edgeDistanceMeters(a: DirectedEdge, b: DirectedEdge): number {
    return Math.hypot(a.startXMeters - b.startXMeters, a.startYMeters - b.startYMeters);
}
