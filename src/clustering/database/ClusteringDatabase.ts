import { FeatureType, SkiAreaActivity, SourceType } from "openskidata-format";
import { SnowCoverConfig } from "../../Config.js";
import Geocoder from "../../transforms/Geocoder.js";
import {
  LiftObject,
  MapObject,
  RunObject,
  SkiAreaObject,
  SpotObject,
} from "../MapObject.js";

export type FeatureTypeObjectMap = {
  [FeatureType.Run]: RunObject;
  [FeatureType.Lift]: LiftObject;
  [FeatureType.Spot]: SpotObject;
  [FeatureType.SkiArea]: SkiAreaObject;
};

export interface ClusteringDatabase {
  /**
   * Initialize the database connection and create necessary collections/tables
   */
  initialize(): Promise<void>;

  /**
   * Clean up and close database connection
   */
  close(): Promise<void>;

  /**
   * Save a map object to the database
   */
  saveObject(object: MapObject): Promise<void>;

  /**
   * Save multiple map objects in batch
   */
  saveObjects(objects: MapObject[]): Promise<void>;

  /**
   * Create necessary indexes for efficient querying
   */
  createIndexes(): Promise<void>;

  /**
   * Update an object in the database
   */
  updateObject(key: string, updates: Partial<MapObject>): Promise<void>;

  /**
   * Update multiple objects in batch
   */
  updateObjects(
    updates: Array<{ key: string; updates: Partial<MapObject> }>,
  ): Promise<void>;

  /**
   * Remove an object from the database
   */
  removeObject(key: string): Promise<void>;

  /**
   * Get ski areas based on filtering criteria
   */
  getSkiAreas(options: GetSkiAreasOptions): Promise<Cursor<SkiAreaObject>>;

  /**
   * Get ski areas by their IDs
   * @param ids - Array of ski area IDs to retrieve
   * @param useBatching - When false, loads all results into memory upfront. When true, streams in batches.
   */
  getSkiAreasByIds(
    ids: string[],
    useBatching: boolean,
  ): Promise<Cursor<SkiAreaObject>>;

  /**
   * Get all runs in the database
   * @param useBatching - When false, loads all results into memory upfront. When true, streams in batches.
   */
  getAllRuns(useBatching: boolean): Promise<Cursor<RunObject>>;

  /**
   * Get all lifts in the database
   * @param useBatching - When false, loads all results into memory upfront. When true, streams in batches.
   */
  getAllLifts(useBatching: boolean): Promise<Cursor<LiftObject>>;

  /**
   * Get all spots in the database
   * @param useBatching - When false, loads all results into memory upfront. When true, streams in batches.
   */
  getAllSpots(useBatching: boolean): Promise<Cursor<SpotObject>>;

  /**
   * Get all lift stations (spots of type LiftStation)
   * @param useBatching - When false, loads all results into memory upfront. When true, streams in batches.
   */
  getAllLiftStations(useBatching: boolean): Promise<Cursor<SpotObject>>;

  /**
   * Find objects near a given geometry
   * @param geometry - Source geometry to search around
   * @param context - Search context with filtering options (including optional bufferDistanceKm)
   */
  findNearbyObjects(
    geometry: GeoJSON.Geometry,
    context: SearchContext,
  ): Promise<MapObject[]>;

  /**
   * Find ski areas from a given source that cover or are near a geometry.
   */
  findNearbySkiAreas(
    geometry: GeoJSON.Geometry,
    source: SourceType,
    bufferDistanceKm: number,
  ): Promise<SkiAreaObject[]>;

  /**
   * Get all objects associated with a ski area
   */
  getObjectsForSkiArea(skiAreaId: string): Promise<MapObject[]>;

  /**
   * Mark objects as belonging to a ski area
   */
  markObjectsAsPartOfSkiArea(
    skiAreaId: string,
    objectKeys: string[],
    isInSkiAreaPolygon: boolean,
  ): Promise<void>;

  /** Assign unclaimed lifts and runs to their best partial polygon match. */
  assignObjectsByPartialSkiAreaOverlap(): Promise<void>;

  /**
   * Find the next unassigned run that can be used to generate a new ski area
   */
  getNextUnassignedRun(): Promise<MapObject | null>;

  /**
   * Stream all objects of a given type for export, in batches to limit memory usage.
   */
  streamObjects<T extends FeatureType>(
    type: T,
  ): AsyncIterable<FeatureTypeObjectMap[T]>;

  /**
   * Get a map object by ID
   */
  getObjectById(objectId: string): Promise<MapObject | null>;

  /**
   * Get the derived geometry for a ski area based on its member objects
   * Returns the union of all member object geometries, or the ski area's own geometry if no members
   */
  getObjectDerivedSkiAreaGeometry(skiAreaId: string): Promise<GeoJSON.Geometry>;
}

export interface GetSkiAreasOptions {
  onlySource?: SourceType;
  onlyPolygons?: boolean;
  onlyInPolygon?: GeoJSON.Polygon | GeoJSON.MultiPolygon;
  /**
   * When false, loads all results into memory upfront for safe iteration when modifying the database.
   * When true, streams results in batches for memory efficiency.
   * Set to false if you plan to modify the database during cursor iteration.
   */
  useBatching: boolean;
}

export interface SearchContext {
  id: string;
  activities: SkiAreaActivity[];
  excludeObjectsAlreadyInSkiArea?: boolean;
  excludePartialSkiAreaMatches?: boolean;
  searchPolygon?: GeoJSON.Polygon | GeoJSON.MultiPolygon | null;
  searchType: "contains" | "intersects";
  isFixedSearchArea: boolean;
  alreadyVisited: string[];
  bufferDistanceKm?: number;
}

export interface Cursor<T> {
  nextBatch(): Promise<T[] | null>;
  all(): Promise<T[]>;
}

export interface ClusteringBusinessLogic {
  /**
   * Main clustering function that orchestrates the entire process
   */
  clusterSkiAreas(
    skiAreasPath: string,
    liftsPath: string,
    runsPath: string,
    outputSkiAreasPath: string,
    outputLiftsPath: string,
    outputRunsPath: string,
    geocoder: Geocoder | null,
    snowCoverConfig: SnowCoverConfig | null,
  ): Promise<void>;
}
