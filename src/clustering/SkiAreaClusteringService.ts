import along from "@turf/along";
import centroid from "@turf/centroid";
import * as turf from "@turf/helpers";
import length from "@turf/length";
import nearestPoint from "@turf/nearest-point";
import { AssertionError } from "assert";
import { cpus } from "os";
import * as GeoJSON from "geojson";
import {
  computeViewportHint,
  FeatureType,
  getRunDifficultyConvention,
  LiftFeature,
  RunFeature,
  RunGrooming,
  RunUse,
  SkiAreaActivity,
  SkiAreaFeature,
  SourceType,
  SpotFeature,
  SpotType,
  Status,
} from "openskidata-format";
import { Writable } from "stream";
import { pipeline } from "stream/promises";
import { generatedSkiAreaID } from "../utils/generatedSkiAreaID.js";
import {
  ElevationServerConfig,
  GeocodingServerConfig,
  PostgresConfig,
  SnowCoverConfig,
} from "../Config.js";
import { readGeoJSONFeatures } from "../io/GeoJSONReader.js";
import { skiAreaStatistics } from "../statistics/SkiAreaStatistics.js";
import { createElevationProcessor } from "../transforms/Elevation.js";
import Geocoder from "../transforms/Geocoder.js";
import { getPoints, getPositions } from "../transforms/GeoTransforms.js";
import { sortPlaces, uniquePlaces } from "../transforms/PlaceUtils.js";
import { mapAsync } from "../transforms/StreamTransforms.js";
import { mapWithConcurrency } from "../utils/mapWithConcurrency.js";
import { isPlaceholderGeometry } from "../utils/PlaceholderSiteGeometry.js";
import { VIIRSPixelExtractor } from "../utils/VIIRSPixelExtractor.js";
import {
  ClusteringDatabase,
  SearchContext,
} from "./database/ClusteringDatabase.js";
import { performanceMonitor } from "./database/PerformanceMonitor.js";
import {
  exportLiftsGeoJSON,
  exportRunsGeoJSON,
  exportSkiAreasGeoJSON,
  exportSpotsGeoJSON,
} from "./FeatureExporter.js";
import {
  DraftLift,
  DraftMapObject,
  DraftRun,
  DraftSkiArea,
  DraftSpot,
  LiftObject,
  MapObject,
  RunObject,
  SkiAreaObject,
  SpotObject,
} from "./MapObject.js";
import mergeSkiAreaObjects from "./MergeSkiAreaObjects.js";

const maxDistanceInKilometers = 0.5;
const maxSkiAreaMergeDistanceInKilometers = 0.25;

/**
 * Pins every clustering concurrency limit to 1.
 *
 * Several passes read a ski area's properties, compute from them and write them back.
 * Running those concurrently means the interleaving decides which write wins, so the
 * output varies between runs of the same input even once query ordering is pinned. That
 * is tolerable in production, where the variation is between equally valid results, but
 * it makes the output useless as a reference to diff against.
 *
 * Set `FORCE_SEQUENTIAL=1` when capturing a baseline or comparing two implementations.
 */
const forceSequential = process.env.FORCE_SEQUENTIAL === "1";

function concurrencyLimit(preferred: number): number {
  return forceSequential ? 1 : preferred;
}

// Ski areas are loaded all at once when we may remove them during iteration, so the
// per-ski-area work has to be throttled explicitly. Matches the clustering pool size.
const maxConcurrentSkiAreas = concurrencyLimit(10);

// Features buffered before being written to the clustering database. Bounded so memory
// does not grow with the size of the input; see loadFeatures.
const LOAD_BATCH_SIZE = 500;

function objectLengthKm(obj: LiftObject | RunObject): number {
  const raw = length(turf.feature(obj.geometry));
  return obj.geometry.type === "Polygon" ? raw / 3 : raw;
}

function isOnlyInSkiAreaPolygonRun(object: MapObject): boolean {
  return (
    object.type === FeatureType.Run && object.onlyInSkiAreaPolygon === true
  );
}

function isNonOperatingLift(object: MapObject): boolean {
  return (
    object.type === FeatureType.Lift &&
    object.properties.status !== Status.Operating
  );
}

export const allSkiAreaActivities = new Set([
  SkiAreaActivity.Downhill,
  SkiAreaActivity.Nordic,
]);

export class SkiAreaClusteringService {
  constructor(private database: ClusteringDatabase) {}

  async clusterSkiAreas(
    skiAreasPath: string,
    liftsPath: string,
    runsPath: string,
    spotsPath: string,
    outputSkiAreasPath: string,
    outputLiftsPath: string,
    outputRunsPath: string,
    outputSpotsPath: string,
    geocoderConfig: GeocodingServerConfig | null,
    snowCoverConfig: SnowCoverConfig | null,
    postgresConfig: PostgresConfig,
    elevationServerConfig: ElevationServerConfig | null,
  ): Promise<void> {
    await performanceMonitor.withOperation(
      "Loading graph into database",
      async () => {
        await this.loadGraphData(
          skiAreasPath,
          liftsPath,
          runsPath,
          spotsPath,
          snowCoverConfig,
        );
      },
    );

    await this.performClustering(
      geocoderConfig,
      snowCoverConfig,
      postgresConfig,
      elevationServerConfig,
    );

    await performanceMonitor.withOperation("Exporting Runs", async () => {
      await exportRunsGeoJSON(
        outputRunsPath,
        this.database,
        snowCoverConfig,
        postgresConfig,
      );
    });

    await performanceMonitor.withOperation("Exporting Lifts", async () => {
      await exportLiftsGeoJSON(outputLiftsPath, this.database);
    });

    await performanceMonitor.withOperation("Exporting Spots", async () => {
      await exportSpotsGeoJSON(outputSpotsPath, this.database);
    });

    await performanceMonitor.withOperation("Exporting Ski Areas", async () => {
      await exportSkiAreasGeoJSON(outputSkiAreasPath, this.database);
    });
  }

  private async loadGraphData(
    skiAreasPath: string,
    liftsPath: string,
    runsPath: string,
    spotsPath: string,
    snowCoverConfig: SnowCoverConfig | null,
  ): Promise<void> {
    const viirsExtractor = new VIIRSPixelExtractor();

    await performanceMonitor.withOperation("Loading Graph Data", async () => {
      await Promise.all([
        this.loadFeatures(skiAreasPath, (feature) =>
          this.prepareSkiArea(feature),
        ),
        this.loadFeatures(liftsPath, (feature) => this.prepareLift(feature)),
        this.loadFeatures(runsPath, (feature) =>
          this.prepareRun(feature, viirsExtractor, snowCoverConfig),
        ),
        this.loadFeatures(spotsPath, (feature) => this.prepareSpot(feature)),
      ]);
    });

    // Create indices after loading all features for better insert performance
    await performanceMonitor.withOperation("Creating indexes", async () => {
      await this.database.createIndexes();
    });
  }

  private async loadFeatures(
    path: string,
    prepare: (feature: any) => DraftMapObject,
  ): Promise<void> {
    // Accumulated and written in batches rather than one statement per feature. The
    // previous shape cost a round trip per object; batching turns the load into a handful
    // of statements per thousand objects. The buffer is bounded, so memory does not grow
    // with the size of the input.
    const database = this.database;
    let buffer: MapObject[] = [];

    const flush = async () => {
      if (buffer.length === 0) {
        return;
      }
      const batch = buffer;
      buffer = [];
      try {
        await database.saveObjects(batch);
      } catch (e) {
        // A failed batch would previously have been a single failed object, so fall back
        // to writing the batch one at a time. That isolates the offending feature instead
        // of discarding the whole batch, and keeps the "log it and carry on" behaviour
        // that the load pass has always had for malformed input.
        console.log(
          `Failed saving a batch of ${batch.length} features, retrying individually`,
          e,
        );
        for (const object of batch) {
          try {
            await database.saveObject(object);
          } catch (individualError) {
            console.log(
              "Failed loading feature " + JSON.stringify(object._key),
              individualError,
            );
          }
        }
      }
    };

    await pipeline(
      readGeoJSONFeatures(path),
      mapAsync(async (feature: any) => {
        try {
          buffer.push(prepare(feature) as MapObject);
        } catch (e) {
          console.log("Failed loading feature " + JSON.stringify(feature), e);
          return;
        }
        if (buffer.length >= LOAD_BATCH_SIZE) {
          await flush();
        }
      }, 1),
      new Writable({
        objectMode: true,
        write(chunk, encoding, callback) {
          callback();
        },
      }),
    );

    await flush();
  }

  private prepareSkiArea(feature: SkiAreaFeature): DraftSkiArea {
    const sources = feature.properties.sources;

    if (sources.length !== 1) {
      throw new AssertionError({
        message:
          "Only ski areas with a single source are supported for clustering.",
      });
    }

    const properties = feature.properties;
    return {
      _key: properties.id,
      id: properties.id,
      source: sources[0].type,
      isPolygon:
        feature.geometry.type === "Polygon" ||
        feature.geometry.type === "MultiPolygon",
      type: FeatureType.SkiArea,
      geometry: feature.geometry,
      skiAreas: [],
      activities: properties.activities,
      properties: properties,
    };
  }

  private prepareLift(feature: LiftFeature): DraftLift {
    const properties = feature.properties;
    return {
      _key: properties.id,
      type: FeatureType.Lift,
      geometry: feature.geometry,
      // NOTE: lift activities drive object<->ski-area association during
      // clustering (they are the search key), not the ski area's classification.
      // Ski-area activities are derived from runs only (see getActivitiesBasedOnRuns),
      // so a lift never grants "downhill" to its ski area.
      activities: [SkiAreaActivity.Downhill],
      skiAreas: feature.properties.skiAreas.map(
        (skiArea) => skiArea.properties.id,
      ),
      isInSkiAreaPolygon: false,
      isInSkiAreaSite: feature.properties.skiAreas.length > 0,
      siteSkiAreas: feature.properties.skiAreas.map(
        (skiArea) => skiArea.properties.id,
      ),
      liftType: properties.liftType,
      stationIds: [],
      properties: {
        ...feature.properties,
        skiAreas: [],
        stations: [],
        places: [],
      },
    };
  }

  private prepareRun(
    feature: RunFeature,
    viirsExtractor: VIIRSPixelExtractor,
    snowCoverConfig: SnowCoverConfig | null,
  ): DraftRun {
    const properties = feature.properties;
    const isInSkiAreaSite = feature.properties.skiAreas.length > 0;
    const isUnpatrolledBackcountry =
      !isInSkiAreaSite &&
      properties.grooming === RunGrooming.Backcountry &&
      properties.patrolled !== true;
    // A backcountry run with no patrolled tag joins a ski area only when the ski
    // area's polygon fully contains it. One tagged patrolled=no never joins one.
    const onlyInSkiAreaPolygon =
      isUnpatrolledBackcountry && properties.patrolled !== false;

    const activities = (() => {
      if (isUnpatrolledBackcountry && !onlyInSkiAreaPolygon) {
        return [];
      }

      return properties.uses.flatMap((use) => {
        switch (use) {
          case RunUse.Downhill:
          case RunUse.SnowPark:
            return [SkiAreaActivity.Downhill];
          case RunUse.Nordic:
            return [SkiAreaActivity.Nordic];
          case RunUse.Skitour:
            return [];
          default:
            return [];
        }
      });
    })();

    // TODO: optimize
    const viirsPixels =
      snowCoverConfig !== null
        ? viirsExtractor.getGeometryPixelCoordinates(feature.geometry)
        : [];

    return {
      _key: properties.id,
      type: FeatureType.Run,
      geometry: feature.geometry,
      isBasisForNewSkiArea:
        (properties.uses.includes(RunUse.Downhill) ||
          properties.uses.includes(RunUse.Nordic)) &&
        activities.some((activity) => allSkiAreaActivities.has(activity)) &&
        feature.properties.skiAreas.length === 0 &&
        !onlyInSkiAreaPolygon,
      skiAreas: feature.properties.skiAreas.map(
        (skiArea) => skiArea.properties.id,
      ),
      isInSkiAreaPolygon: false,
      isInSkiAreaSite: isInSkiAreaSite,
      onlyInSkiAreaPolygon: onlyInSkiAreaPolygon,
      siteSkiAreas: feature.properties.skiAreas.map(
        (skiArea) => skiArea.properties.id,
      ),
      activities: activities,
      difficulty: feature.properties.difficulty,
      snowmaking: properties.snowmaking,
      snowfarming: properties.snowfarming,
      viirsPixels: viirsPixels,
      properties: {
        ...feature.properties,
        skiAreas: [],
        places: [],
        snowCoverHistory: undefined,
      },
    };
  }

  private prepareSpot(feature: SpotFeature): DraftSpot {
    const properties = feature.properties;

    return {
      _key: properties.id,
      type: FeatureType.Spot,
      geometry: feature.geometry,
      // NOTE: like lifts, spot activities are the association/search key during
      // clustering, not ski-area classification. Ski-area activities come from
      // runs only, so a spot never grants "downhill" to its ski area.
      activities: this.getSpotActivities(properties.spotType),
      skiAreas: feature.properties.skiAreas.map(
        (skiArea) => skiArea.properties.id,
      ),
      isInSkiAreaPolygon: false,
      isInSkiAreaSite: feature.properties.skiAreas.length > 0,
      siteSkiAreas: feature.properties.skiAreas.map(
        (skiArea) => skiArea.properties.id,
      ),
      properties: feature.properties,
    };
  }

  private getSpotActivities(spotType: SpotType): SkiAreaActivity[] {
    switch (spotType) {
      case SpotType.LiftStation:
      case SpotType.Halfpipe:
        return [SkiAreaActivity.Downhill];
      case SpotType.Crossing:
      case SpotType.AvalancheTransceiverTraining:
      case SpotType.AvalancheTransceiverCheckpoint:
        return [SkiAreaActivity.Downhill, SkiAreaActivity.Nordic];
      default:
        return [];
    }
  }

  private async performClustering(
    geocoderConfig: GeocodingServerConfig | null,
    snowCoverConfig: SnowCoverConfig | null,
    postgresConfig: PostgresConfig,
    elevationServerConfig: ElevationServerConfig | null,
  ): Promise<void> {
    await performanceMonitor.withOperation(
      "Assign ski area activities and geometry based on member objects",
      async () => {
        await this.assignSkiAreaActivitiesAndGeometryBasedOnMemberObjects();
      },
    );

    await performanceMonitor.withOperation(
      "Assign objects in OSM polygon ski areas",
      async () => {
        await this.assignObjectsToSkiAreas({
          skiArea: {
            onlySource: SourceType.OPENSTREETMAP,
            removeIfNoObjectsFound: true,
            removeIfSubstantialNumberOfObjectsInSkiAreaSite: true,
          },
          objects: { onlyInPolygon: true },
        });
      },
    );

    await performanceMonitor.withOperation(
      "Assign unclaimed lifts and runs by partial ski area overlap",
      async () => {
        await this.database.assignObjectsByPartialSkiAreaOverlap();
      },
    );

    await performanceMonitor.withOperation(
      "Assign nearby objects to OSM ski areas",
      async () => {
        await this.assignObjectsToSkiAreas({
          skiArea: { onlySource: SourceType.OPENSTREETMAP },
          objects: { onlyIfNotAlreadyAssigned: true },
        });
      },
    );

    await performanceMonitor.withOperation(
      "Merge skimap.org and OpenStreetMap ski areas",
      async () => {
        await this.mergeSkimapOrgWithOpenStreetMapSkiAreas();
      },
    );

    await performanceMonitor.withOperation(
      "Assign nearby objects to Skimap.org ski areas",
      async () => {
        await this.assignObjectsToSkiAreas({
          skiArea: { onlySource: SourceType.SKIMAP_ORG },
          objects: { onlyIfNotAlreadyAssigned: true },
        });
      },
    );

    await performanceMonitor.withOperation(
      "Generate ski areas for unassigned objects",
      async () => {
        await this.generateSkiAreasForUnassignedObjects();
      },
    );

    await performanceMonitor.withOperation("Geocode objects", async () => {
      await this.geocodeAllObjects(geocoderConfig, postgresConfig);
    });

    await performanceMonitor.withOperation(
      "Associate lift stations with lifts",
      async () => {
        const { LiftStationAssociator } =
          await import("./LiftStationAssociator.js");

        // Create elevation processor if elevation server is configured
        const elevationProcessor = elevationServerConfig
          ? await createElevationProcessor(
              elevationServerConfig,
              postgresConfig,
            )
          : undefined;

        try {
          const associator = new LiftStationAssociator(
            this.database,
            elevationProcessor,
          );
          await associator.associateStationsWithLifts();
        } finally {
          if (elevationProcessor) {
            await elevationProcessor.close();
          }
        }
      },
    );

    await performanceMonitor.withOperation(
      "Augment ski areas based on assigned lifts and runs",
      async () => {
        await this.augmentSkiAreasBasedOnAssignedLiftsAndRuns(
          geocoderConfig,
          snowCoverConfig,
          postgresConfig,
        );
      },
    );

    await performanceMonitor.withOperation(
      "Remove ski areas without a geometry",
      async () => {
        await this.removeSkiAreasWithoutGeometry();
      },
    );
  }

  private async assignSkiAreaActivitiesAndGeometryBasedOnMemberObjects(): Promise<void> {
    const skiAreasCursor = await this.database.getSkiAreas({
      useBatching: true,
    });

    // Process multiple batches concurrently for better performance
    const concurrentBatches = concurrencyLimit(Math.min(4, cpus().length));
    const activeBatches = new Set<Promise<void>>();

    let skiAreas: SkiAreaObject[] | null;
    while ((skiAreas = await skiAreasCursor.nextBatch())) {
      const batchPromise = this.processBatchForActivitiesAndGeometry(skiAreas);
      activeBatches.add(batchPromise);

      // Clean up completed batches
      batchPromise.finally(() => activeBatches.delete(batchPromise));

      // Limit concurrent batches to prevent overwhelming the system
      if (activeBatches.size >= concurrentBatches) {
        await Promise.race(activeBatches);
      }
    }

    // Wait for all remaining batches to complete
    await Promise.all(activeBatches);
  }

  private async processBatchForActivitiesAndGeometry(
    skiAreas: SkiAreaObject[],
  ): Promise<void> {
    return performanceMonitor.measure(
      "Batch assign ski area activities and geometry based on member objects",
      async () => {
        await Promise.all(
          skiAreas.map(async (skiArea) => {
            if (skiArea.activities.length > 0) {
              return;
            }

            const memberObjects = await this.database.getObjectsForSkiArea(
              skiArea.id,
            );
            const activities = this.getActivitiesBasedOnRuns(memberObjects);

            if (memberObjects.length === 0) {
              return;
            }

            await this.database.updateObject(skiArea._key, {
              activities: [...activities],
              geometry: this.skiAreaGeometry(memberObjects),
              isPolygon: false,
              properties: {
                ...skiArea.properties,
                activities: [...activities],
              },
            });
          }),
        );
      },
    );
  }

  private async assignObjectsToSkiAreas(options: {
    skiArea: {
      onlySource: SourceType;
      removeIfNoObjectsFound?: boolean;
      removeIfSubstantialNumberOfObjectsInSkiAreaSite?: boolean;
    };
    objects: { onlyIfNotAlreadyAssigned?: boolean; onlyInPolygon?: boolean };
  }): Promise<void> {
    const skiAreasCursor = await this.database.getSkiAreas({
      onlyPolygons: options.objects.onlyInPolygon || false,
      onlySource: options.skiArea.onlySource,
      useBatching: false, // Unsafe to batch, we may remove ski areas during iteration
    });

    const skiAreas = await skiAreasCursor.all();
    // Process ski areas sequentially when onlyIfNotAlreadyAssigned is true
    // to prevent race conditions where multiple ski areas claim the same objects
    if (options.objects.onlyIfNotAlreadyAssigned) {
      for (const skiArea of skiAreas) {
        const memberObjects = await this.processSkiAreaForObjectAssignment(
          skiArea,
          options,
        );

        if (memberObjects === null) {
          continue;
        }

        await this.database.markObjectsAsPartOfSkiArea(
          skiArea.id,
          memberObjects.map((obj) => obj._key),
          options.objects.onlyInPolygon || false,
        );

        const hasKnownSkiAreaActivities = skiArea.activities.length > 0;
        if (!hasKnownSkiAreaActivities) {
          const activities = this.getActivitiesBasedOnRuns(memberObjects);
          await this.database.updateObject(skiArea._key, {
            activities: [...activities],
            properties: {
              ...skiArea.properties,
              activities: [...activities],
            },
          });
        }
      }
    } else {
      // Process concurrently in small batches to reduce database contention
      const chunkSize = concurrencyLimit(3);
      for (let i = 0; i < skiAreas.length; i += chunkSize) {
        const chunk = skiAreas.slice(i, i + chunkSize);

        await Promise.all(
          chunk.map(async (skiArea) => {
            const memberObjects = await this.processSkiAreaForObjectAssignment(
              skiArea,
              options,
            );

            if (memberObjects === null) {
              return;
            }

            await this.database.markObjectsAsPartOfSkiArea(
              skiArea.id,
              memberObjects.map((obj) => obj._key),
              options.objects.onlyInPolygon || false,
            );

            const hasKnownSkiAreaActivities = skiArea.activities.length > 0;
            if (!hasKnownSkiAreaActivities) {
              const activities = this.getActivitiesBasedOnRuns(memberObjects);
              await this.database.updateObject(skiArea._key, {
                activities: [...activities],
                properties: {
                  ...skiArea.properties,
                  activities: [...activities],
                },
              });
            }
          }),
        );
      }
    }
  }

  private async processSkiAreaForObjectAssignment(
    skiArea: SkiAreaObject,
    options: {
      skiArea: {
        onlySource: SourceType;
        removeIfNoObjectsFound?: boolean;
        removeIfSubstantialNumberOfObjectsInSkiAreaSite?: boolean;
      };
      objects: { onlyIfNotAlreadyAssigned?: boolean; onlyInPolygon?: boolean };
    },
  ): Promise<MapObject[] | null> {
    const id = skiArea.properties.id;
    const hasKnownSkiAreaActivities = skiArea.activities.length > 0;
    const activitiesForClustering = hasKnownSkiAreaActivities
      ? skiArea.activities
      : Array.from(allSkiAreaActivities);

    let searchContext: SearchContext;

    if (options.objects.onlyInPolygon) {
      if (
        skiArea.geometry.type === "Polygon" ||
        skiArea.geometry.type === "MultiPolygon"
      ) {
        searchContext = {
          id,
          activities: activitiesForClustering,
          searchType: "contains",
          searchPolygon: skiArea.geometry,
          isFixedSearchArea: true,
          alreadyVisited: [skiArea._key],
          excludeObjectsAlreadyInSkiArea:
            options.objects.onlyIfNotAlreadyAssigned || false,
        };
      } else {
        throw new AssertionError({
          message: "Ski area geometry must be a polygon.",
        });
      }
    } else {
      searchContext = {
        id,
        activities: activitiesForClustering,
        searchType: "intersects",
        isFixedSearchArea: false,
        alreadyVisited: [skiArea._key],
        excludeObjectsAlreadyInSkiArea:
          options.objects.onlyIfNotAlreadyAssigned || false,
      };
    }

    const memberObjects = await this.visitObject(searchContext, skiArea);

    // Runs that only join a containing polygon never decide whether it is kept.
    const objectsDecidingRemoval = memberObjects.filter(
      (object) => !isOnlyInSkiAreaPolygonRun(object),
    );

    const removeDueToNoObjects =
      options.skiArea.removeIfNoObjectsFound &&
      !objectsDecidingRemoval.some(
        (object) => object.type !== FeatureType.SkiArea,
      );

    if (removeDueToNoObjects) {
      const nearbySkimapSkiAreas = await this.database.findNearbySkiAreas(
        skiArea.geometry,
        SourceType.SKIMAP_ORG,
        maxSkiAreaMergeDistanceInKilometers,
      );

      if (nearbySkimapSkiAreas.length === 0) {
        console.log(
          `Removing ski area (${JSON.stringify(
            skiArea.properties.sources,
          )}) as no objects or nearby Skimap.org ski areas were found.`,
        );
        await this.database.removeObject(skiArea._key);
        return null;
      }
    }

    const liftsAndRuns = objectsDecidingRemoval.filter(
      (object): object is LiftObject | RunObject =>
        object.type === FeatureType.Lift || object.type === FeatureType.Run,
    );
    const totalLength = liftsAndRuns.reduce(
      (sum, obj) => sum + objectLengthKm(obj),
      0,
    );

    // Coverage is measured against each site=piste relation individually, not against
    // all of them combined. A landuse polygon that duplicates a single site relation
    // should give way to that relation, but an umbrella polygon spanning several
    // sub-areas that each have their own site relation is not a duplicate of any of
    // them and must be kept (e.g. OSM relation 7772597, Kleinwalsertal-Oberstdorf).
    const lengthBySiteSkiArea = new Map<string, number>();
    for (const object of liftsAndRuns) {
      const objectLength = objectLengthKm(object);
      for (const siteSkiAreaID of object.siteSkiAreas) {
        lengthBySiteSkiArea.set(
          siteSkiAreaID,
          (lengthBySiteSkiArea.get(siteSkiAreaID) ?? 0) + objectLength,
        );
      }
    }

    let largestSiteRelationLength = 0;
    for (const siteRelationLength of lengthBySiteSkiArea.values()) {
      largestSiteRelationLength = Math.max(
        largestSiteRelationLength,
        siteRelationLength,
      );
    }

    const removeDueToSignificantObjectsInSiteRelation =
      options.skiArea.removeIfSubstantialNumberOfObjectsInSkiAreaSite &&
      totalLength > 0 &&
      largestSiteRelationLength / totalLength > 0.5;

    if (removeDueToSignificantObjectsInSiteRelation) {
      console.log(
        `Removing ski area (${JSON.stringify(
          skiArea.properties.sources,
        )}) as a substantial length of objects were in a single site=piste relation (${largestSiteRelationLength.toFixed(
          2,
        )}km / ${totalLength.toFixed(2)}km).`,
      );
      await this.database.removeObject(skiArea._key);
      return null;
    }

    return memberObjects;
  }

  private async visitObject(
    context: SearchContext,
    object: MapObject,
  ): Promise<MapObject[]> {
    let foundObjects: MapObject[] = [object];

    const filteredActivities = context.activities.filter((activity) =>
      object.activities.includes(activity),
    );

    const objectContext: SearchContext = {
      ...context,
      searchPolygon: context.isFixedSearchArea ? context.searchPolygon : null,
      activities:
        filteredActivities.length > 0 ? filteredActivities : context.activities,
    };

    // Use database buffering instead of client-side buffering
    if (context.searchPolygon) {
      // Use existing polygon search
      const searchArea = context.searchPolygon;
      return foundObjects.concat(
        await this.visitPolygonGeometry(objectContext, searchArea),
      );
    } else {
      // Use database ST_Buffer for nearby object search
      const bufferedContext: SearchContext = {
        ...objectContext,
        bufferDistanceKm: maxDistanceInKilometers,
        excludePartialSkiAreaMatches: true,
      };

      let geometryForSearch: GeoJSON.Geometry = object.geometry;

      // For ski areas, use union of member objects geometries instead of ski area geometry
      if (object.type === FeatureType.SkiArea) {
        geometryForSearch = await this.database.getObjectDerivedSkiAreaGeometry(
          object.id,
        );
      }

      const nearbyObjects = await this.database.findNearbyObjects(
        geometryForSearch,
        bufferedContext,
      );
      return foundObjects.concat(
        await this.processFoundObjects(objectContext, nearbyObjects),
      );
    }
  }

  private async visitPolygonGeometry(
    context: SearchContext,
    searchArea: GeoJSON.Polygon | GeoJSON.MultiPolygon,
  ): Promise<MapObject[]> {
    const objects = await this.database.findNearbyObjects(searchArea, context);
    return await this.processFoundObjects(context, objects);
  }

  private async processFoundObjects(
    context: SearchContext,
    objects: MapObject[],
  ): Promise<MapObject[]> {
    // Skip further traversal if we are searching a fixed polygon.
    if (context.isFixedSearchArea) {
      return objects;
    } else {
      let foundObjects: MapObject[] = [];
      for (let i = 0; i < objects.length; i++) {
        // Non-operating lifts join the ski area, but the search doesn't continue from
        // them. Otherwise e.g. a proposed interconnect lift would pull a neighbouring
        // ski area's objects into this one.
        if (isNonOperatingLift(objects[i])) {
          foundObjects.push(objects[i]);
          continue;
        }

        foundObjects = foundObjects.concat(
          await this.visitObject(context, objects[i]),
        );
      }
      return foundObjects;
    }
  }

  private async mergeSkimapOrgWithOpenStreetMapSkiAreas(): Promise<void> {
    const skiAreasCursor = await this.database.getSkiAreas({
      onlySource: SourceType.SKIMAP_ORG,
      useBatching: false, // Load all upfront since we call removeObject during iteration
    });

    const processedSkimapOrgIds = new Set<string>();
    const skiAreas = await skiAreasCursor.all();

    for (const skiArea of skiAreas) {
      // Skip if this Skimap.org ski area has already been processed (merged)
      if (processedSkimapOrgIds.has(skiArea.id)) {
        continue;
      }

      const hasKnownSkiAreaActivities = skiArea.activities.length > 0;
      const activitiesForClustering = hasKnownSkiAreaActivities
        ? skiArea.activities
        : Array.from(allSkiAreaActivities);

      const skiAreasToMerge = await this.getSkiAreasToMergeInto({
        ...skiArea,
        activities: activitiesForClustering,
      });

      if (skiAreasToMerge.length > 0) {
        // Before merging, check if any of the target ski areas already contain
        // sources from other Skimap.org ski areas. If so, we need to merge
        // all related Skimap.org areas together.
        const allRelatedSkimapOrgIds = await this.findAllRelatedSkimapOrgIds(
          skiArea,
          skiAreasToMerge,
        );

        // Mark all related Skimap.org IDs as processed
        allRelatedSkimapOrgIds.forEach((id) => processedSkimapOrgIds.add(id));

        await this.mergeIntoSkiAreas(skiArea, skiAreasToMerge);
      }
    }
  }

  private async getSkiAreasToMergeInto(
    skiArea: SkiAreaObject,
  ): Promise<SkiAreaObject[]> {
    const context: SearchContext = {
      id: skiArea.id,
      activities: skiArea.activities,
      alreadyVisited: [],
      searchType: "intersects",
      isFixedSearchArea: true,
    };

    // Use database ST_Buffer for nearby object search
    const bufferedContext: SearchContext = {
      ...context,
      bufferDistanceKm: maxSkiAreaMergeDistanceInKilometers,
      excludePartialSkiAreaMatches: true,
    };
    const nearbyObjects = await this.database.findNearbyObjects(
      skiArea.geometry,
      bufferedContext,
    );
    const otherSkiAreaIDs = new Set(
      nearbyObjects.flatMap((object) => object.skiAreas),
    );

    const [nearbySkiAreasCursor, directGeometryMatches] = await Promise.all([
      this.database.getSkiAreasByIds(
        Array.from(otherSkiAreaIDs),
        true, // Batching enabled - read-only operation
      ),
      skiArea.geometry.type === "Point"
        ? this.database.findNearbySkiAreas(
            skiArea.geometry,
            SourceType.OPENSTREETMAP,
            maxSkiAreaMergeDistanceInKilometers,
          )
        : Promise.resolve([]),
    ]);
    const nearbySkiAreas = await nearbySkiAreasCursor.all();

    const candidatesByKey = new Map<string, SkiAreaObject>();
    [...nearbySkiAreas, ...directGeometryMatches].forEach((otherSkiArea) => {
      if (otherSkiArea.source !== skiArea.source) {
        candidatesByKey.set(otherSkiArea._key, otherSkiArea);
      }
    });

    return Array.from(candidatesByKey.values()).sort((a, b) =>
      a._key.localeCompare(b._key),
    );
  }

  private async findAllRelatedSkimapOrgIds(
    currentSkimapOrgSkiArea: SkiAreaObject,
    targetSkiAreas: SkiAreaObject[],
  ): Promise<string[]> {
    const relatedIds = new Set<string>([currentSkimapOrgSkiArea.id]);

    // Check if any target ski areas already have sources from other Skimap.org ski areas
    for (const targetSkiArea of targetSkiAreas) {
      const skimapOrgSources = targetSkiArea.properties.sources.filter(
        (source) => source.type === SourceType.SKIMAP_ORG,
      );

      for (const source of skimapOrgSources) {
        relatedIds.add(source.id.toString());
      }
    }

    return Array.from(relatedIds);
  }

  private async mergeIntoSkiAreas(
    skimapOrgSkiArea: SkiAreaObject,
    skiAreas: SkiAreaObject[],
  ): Promise<void> {
    console.log(
      `Merging ${JSON.stringify(skimapOrgSkiArea.properties)} into: ${skiAreas
        .map((object) => JSON.stringify(object.properties))
        .join(", ")}`,
    );

    const updates = skiAreas.map((skiArea) => ({
      key: skiArea._key,
      updates: mergeSkiAreaObjects(skiArea, [skimapOrgSkiArea]),
    }));

    await Promise.all([
      this.database.updateObjects(updates),
      this.database.removeObject(skimapOrgSkiArea._key),
    ]);
  }

  private lastProcessedRunKey: string | null = null;

  private async generateSkiAreasForUnassignedObjects(): Promise<void> {
    let unassignedRun: MapObject | null;
    while ((unassignedRun = await this.database.getNextUnassignedRun())) {
      // Detect repeated processing attempts
      if (this.lastProcessedRunKey === unassignedRun._key) {
        console.log(
          `WARNING: Run ${unassignedRun._key} selected again - marking as processed to prevent infinite loop`,
        );
        try {
          await this.database.updateObject(unassignedRun._key, {
            isBasisForNewSkiArea: false,
          });
        } catch (updateException) {
          console.log(
            "Failed to mark repeated run as processed:",
            updateException,
          );
        }
        continue;
      }

      this.lastProcessedRunKey = unassignedRun._key;

      try {
        await this.generateSkiAreaForRun(unassignedRun as RunObject);
      } catch (exception) {
        console.log("Processing unassigned run failed.", exception);
        // Mark run as processed to prevent infinite loop
        try {
          await this.database.updateObject(unassignedRun._key, {
            isBasisForNewSkiArea: false,
          });
        } catch (updateException) {
          console.log(
            "Failed to mark run as processed after error:",
            updateException,
          );
        }
      }
    }
  }

  private async generateSkiAreaForRun(unassignedRun: RunObject): Promise<void> {
    // The real ID is derived from the member set once the traversal has found it, so this
    // is only a placeholder for the search context. It is never persisted: the context ID
    // is used solely to exclude objects already in this ski area, and nothing can be in
    // one that does not exist yet. Derived from the seed key rather than random so that
    // nothing about the run depends on an unpredictable value.
    const provisionalSkiAreaID = `provisional:${unassignedRun._key}`;
    let activities = unassignedRun.activities.filter((activity) =>
      allSkiAreaActivities.has(activity),
    );

    const context: SearchContext = {
      id: provisionalSkiAreaID,
      activities,
      alreadyVisited: [unassignedRun._key],
      searchType: "intersects",
      isFixedSearchArea: false,
    };

    let memberObjects = await this.visitObject(context, unassignedRun);

    if (
      activities.includes(SkiAreaActivity.Downhill) &&
      !memberObjects.some(
        (object) =>
          object.type === FeatureType.Lift && !isNonOperatingLift(object),
      )
    ) {
      activities = activities.filter(
        (activity) => activity !== SkiAreaActivity.Downhill,
      );
      memberObjects = memberObjects.filter((object) => {
        const hasAnotherSkiAreaActivity = object.activities.some(
          (activity) =>
            activity !== SkiAreaActivity.Downhill &&
            allSkiAreaActivities.has(activity),
        );
        return hasAnotherSkiAreaActivity;
      });
    }

    if (activities.length === 0 || memberObjects.length === 0) {
      await this.database.updateObject(unassignedRun._key, {
        isBasisForNewSkiArea: false,
      });
      return;
    }

    await this.createGeneratedSkiArea(activities, memberObjects);
  }

  private async createGeneratedSkiArea(
    activities: SkiAreaActivity[],
    memberObjects: MapObject[],
  ): Promise<void> {
    // Sorted before anything derives from the member list. Both the ID and the geometry
    // depend on the order: skiAreaGeometry sums coordinates through centroid(), and
    // nearestPoint() returns the first of any equidistant candidates.
    const sortedMembers = [...memberObjects].sort((left, right) =>
      left._key < right._key ? -1 : left._key > right._key ? 1 : 0,
    );
    const id = generatedSkiAreaID(sortedMembers.map((object) => object._key));
    const geometry = this.skiAreaGeometry(sortedMembers);

    const draftSkiArea: DraftSkiArea = {
      _key: id,
      id: id,
      type: FeatureType.SkiArea,
      skiAreas: [id],
      activities: activities,
      geometry: geometry,
      isPolygon: false,
      source: SourceType.OPENSTREETMAP,
      properties: {
        type: FeatureType.SkiArea,
        id: id,
        name: null,
        activities: activities,
        status: Status.Operating,
        sources: [],
        runConvention: getRunDifficultyConvention(geometry),
        websites: [],
        wikidataID: null,
        places: [],
        // 2D placeholder; overwritten with member-geometry hint in augmentSkiAreaBasedOnAssignedLiftsAndRuns.
        viewportHint: computeViewportHint([geometry]),
      },
    };

    try {
      await this.database.saveObject(draftSkiArea as MapObject);
    } catch (exception) {
      console.log("Failed saving ski area", exception);
      throw exception;
    }

    await this.database.markObjectsAsPartOfSkiArea(
      id,
      sortedMembers.map((obj) => obj._key),
      false,
    );
  }

  private async geocodeAllObjects(
    geocoderConfig: GeocodingServerConfig | null,
    postgresConfig: PostgresConfig,
  ): Promise<void> {
    if (!geocoderConfig) {
      console.log(
        "Skipping run/lift/spot geocoding - no geocoder config provided",
      );
      return;
    }

    const geocoder = new Geocoder(geocoderConfig, postgresConfig);
    await geocoder.initialize();

    try {
      // Geocode runs
      await performanceMonitor.measure("Geocode all runs", async () => {
        const runsCursor = await this.database.getAllRuns(true);
        let runs: RunObject[] | null;
        while ((runs = await runsCursor.nextBatch())) {
          await this.geocodeObjects(runs, geocoder);
        }
      });

      // Geocode lifts
      await performanceMonitor.measure("Geocode all lifts", async () => {
        const liftsCursor = await this.database.getAllLifts(true);
        let lifts: LiftObject[] | null;
        while ((lifts = await liftsCursor.nextBatch())) {
          await this.geocodeObjects(lifts, geocoder);
        }
      });

      // Geocode spots
      await performanceMonitor.measure("Geocode all spots", async () => {
        const spotsCursor = await this.database.getAllSpots(true);
        let spots: SpotObject[] | null;
        while ((spots = await spotsCursor.nextBatch())) {
          await this.geocodeObjects(spots, geocoder);
        }
      });
    } finally {
      await geocoder.close();
    }
  }

  private async geocodeObjects(
    objects: (RunObject | LiftObject | SpotObject)[],
    geocoder: Geocoder,
  ): Promise<void> {
    await Promise.all(
      objects.map(async (object) => {
        try {
          const places = await geocoder.geocodeGeometry(object.geometry);
          await this.database.updateObject(object._key, {
            properties: {
              ...object.properties,
              places,
            },
          } as Partial<MapObject>);
        } catch (error) {
          console.log(
            `Failed geocoding ${object.type} ${object._key}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
  }

  private async augmentSkiAreasBasedOnAssignedLiftsAndRuns(
    geocoderConfig: GeocodingServerConfig | null,
    snowCoverConfig: SnowCoverConfig | null,
    postgresConfig: PostgresConfig,
  ): Promise<void> {
    let geocoder: Geocoder | null = null;

    // Initialize geocoder once for all geocoding operations
    if (geocoderConfig) {
      geocoder = new Geocoder(geocoderConfig, postgresConfig);
      await geocoder.initialize();
    }

    try {
      const skiAreasCursor = await this.database.getSkiAreas({
        useBatching: false, // Load all upfront since we call removeObject during iteration
      });

      // Process multiple batches concurrently for better performance
      const concurrentBatches = concurrencyLimit(Math.min(3, cpus().length));
      const activeBatches = new Set<Promise<void>>();

      let skiAreas: SkiAreaObject[] | null;
      while ((skiAreas = await skiAreasCursor.nextBatch())) {
        const batchPromise = this.processBatchForAugmentation(
          skiAreas,
          geocoder,
          snowCoverConfig,
          postgresConfig,
        );
        activeBatches.add(batchPromise);

        // Clean up completed batches
        batchPromise.finally(() => activeBatches.delete(batchPromise));

        // Limit concurrent batches to prevent overwhelming geocoder/database
        if (activeBatches.size >= concurrentBatches) {
          await Promise.race(activeBatches);
        }
      }

      // Wait for all remaining batches to complete
      await Promise.all(activeBatches);
    } finally {
      // Clean up geocoder
      if (geocoder) {
        await geocoder.close();
      }
    }
  }

  private async processBatchForAugmentation(
    skiAreas: SkiAreaObject[],
    geocoder: Geocoder | null,
    snowCoverConfig: SnowCoverConfig | null,
    postgresConfig: PostgresConfig,
  ): Promise<void> {
    return performanceMonitor.measure(
      "Augment batch of ski areas",
      async () => {
        await mapWithConcurrency(
          skiAreas,
          maxConcurrentSkiAreas,
          async (skiArea) => {
            const mapObjects = await this.database.getObjectsForSkiArea(
              skiArea.id,
            );
            await this.augmentSkiAreaBasedOnAssignedLiftsAndRuns(
              skiArea,
              mapObjects,
              geocoder,
              snowCoverConfig,
              postgresConfig,
            );
          },
        );
      },
    );
  }

  private async augmentSkiAreaBasedOnAssignedLiftsAndRuns(
    skiArea: SkiAreaObject,
    memberObjects: MapObject[],
    geocoder: Geocoder | null,
    snowCoverConfig: SnowCoverConfig | null,
    postgresConfig: PostgresConfig,
  ): Promise<void> {
    const noSkimapOrgSource = !skiArea.properties.sources.some(
      (source) => source.type === SourceType.SKIMAP_ORG,
    );

    if (memberObjects.length === 0 && noSkimapOrgSource) {
      console.log(
        "Removing OpenStreetMap ski area without associated runs/lifts.",
      );
      await this.database.removeObject(skiArea._key);
      return;
    }

    // Non-operating lifts (e.g. abandoned, proposed) only describe a ski area that is
    // itself non-operating.
    const isNonOperatingSkiArea =
      skiArea.properties.status !== null &&
      skiArea.properties.status !== Status.Operating;
    const describingObjects = isNonOperatingSkiArea
      ? memberObjects
      : memberObjects.filter((object) => !isNonOperatingLift(object));

    const statistics = await skiAreaStatistics(
      describingObjects,
      postgresConfig,
      snowCoverConfig,
    );

    // Evidence gate for activities: only runs grant an activity. Lifts and spots
    // never do (they are not activity evidence), and Skimap.org activities are a
    // fallback used only when the area's runs yield no downhill/nordic activity.
    // Skimap.org values live on `skiArea.properties.activities` via the merge step,
    // so keeping them here is what preserves them for run-less areas.
    const runActivities = this.getActivitiesBasedOnRuns(memberObjects);
    const activities =
      runActivities.length > 0 ? runActivities : skiArea.properties.activities;

    // Compute the viewport hint from member run/lift geometries (which have 3D coordinates
    // from elevation enhancement). Falls back to the ski area's own geometry when there
    // are no members (e.g. Skimap.org-only ski area with no associated runs/lifts yet).
    const memberGeometries = describingObjects.map((obj) => obj.geometry);
    const viewportHint = computeViewportHint(
      memberGeometries.length > 0 ? memberGeometries : [skiArea.geometry],
    )!;
    const updatedProperties = {
      ...skiArea.properties,
      activities,
      statistics,
      runConvention: getRunDifficultyConvention(skiArea.geometry),
      viewportHint,
    };

    // Collect places from member runs and lifts
    const memberPlaces = memberObjects.flatMap((obj) => obj.properties.places);

    if (memberPlaces.length > 0) {
      // Use places from member runs/lifts, deduplicated and sorted
      updatedProperties.places = sortPlaces(uniquePlaces(memberPlaces));
    } else if (geocoder) {
      // Fallback to centroid-based geocoding if no member places exist
      const coordinates = centroid(skiArea.geometry).geometry.coordinates;
      try {
        const place = await geocoder.geocode(coordinates);
        if (place) {
          updatedProperties.places = [place];
        }
      } catch (error) {
        console.log(`Failed geocoding ${JSON.stringify(coordinates)}`);
        console.log(error);
      }
    }

    await this.database.updateObject(skiArea._key, {
      activities,
      properties: updatedProperties,
    });
  }

  private async removeSkiAreasWithoutGeometry(): Promise<void> {
    const cursor = await this.database.getSkiAreas({
      onlySource: SourceType.OPENSTREETMAP,
      useBatching: false, // Load all upfront since we call removeObject during iteration
    });

    let skiAreas: SkiAreaObject[] | null;
    let removeCount = 0;
    let totalCount = 0;

    while ((skiAreas = await cursor.nextBatch())) {
      await mapWithConcurrency(
        skiAreas,
        maxConcurrentSkiAreas,
        async (skiArea) => {
          totalCount++;
          if (
            skiArea.geometry.type === "Point" &&
            isPlaceholderGeometry(skiArea.geometry)
          ) {
            console.log(
              "Removing OpenStreetMap ski area as it doesn't have a geometry.",
            );
            await this.database.removeObject(skiArea._key);
            removeCount++;
          }
        },
      );
    }
  }

  private skiAreaGeometry(memberObjects: MapObject[]): GeoJSON.Point {
    if (memberObjects.length === 0) {
      throw new Error("No member objects to compute geometry from");
    }

    const centroidPoint = centroid({
      type: "GeometryCollection",
      geometries: memberObjects.map((object) => object.geometry),
    }).geometry;

    const nearestPointToCentroid = nearestPoint(
      centroidPoint,
      getPoints(
        memberObjects.flatMap((object) => getPositions(object.geometry)),
      ),
    ).geometry;

    const line = turf.lineString([
      nearestPointToCentroid.coordinates,
      centroidPoint.coordinates,
    ]);

    if (length(line) > 0.1) {
      return along(line, 0.1).geometry;
    } else {
      return centroidPoint;
    }
  }

  private getActivitiesBasedOnRuns(mapObjects: MapObject[]): SkiAreaActivity[] {
    const foundActivities = new Set<SkiAreaActivity>();
    mapObjects
      .filter(
        (object) =>
          object.type === FeatureType.Run && !isOnlyInSkiAreaPolygonRun(object),
      )
      .forEach((run) => {
        run.activities.forEach((activity) => {
          if (allSkiAreaActivities.has(activity)) {
            foundActivities.add(activity);
          }
        });
      });
    // Ordered by allSkiAreaActivities so output is stable regardless of row order.
    return Array.from(allSkiAreaActivities).filter((activity) =>
      foundActivities.has(activity),
    );
  }
}
