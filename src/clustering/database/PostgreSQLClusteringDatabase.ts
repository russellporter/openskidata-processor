import { FeatureType, SourceType } from "openskidata-format";
import { Pool, PoolClient } from "pg";
import { PostgresConfig } from "../../Config.js";
import { getPostgresPoolConfig } from "../../utils/getPostgresPoolConfig.js";
import {
  LiftObject,
  MapObject,
  RunObject,
  SkiAreaObject,
  SpotObject,
} from "../MapObject.js";
import {
  ClusteringDatabase,
  Cursor,
  FeatureTypeObjectMap,
  GetSkiAreasOptions,
  SearchContext,
} from "./ClusteringDatabase.js";
import { performanceMonitor } from "./PerformanceMonitor.js";

/**
 * PostgreSQL implementation of ClusteringDatabase using PostGIS for spatial queries.
 *
 * This implementation provides better concurrency and more advanced spatial operations
 * compared to SQLite + SpatialLite.
 */
export class PostgreSQLClusteringDatabase implements ClusteringDatabase {
  private pool: Pool | null = null;
  private databaseName: string;
  private postgresConfig: PostgresConfig;

  constructor(postgresConfig: PostgresConfig) {
    this.postgresConfig = postgresConfig;
    // Generate unique database name for parallel operations
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const randomString = Math.random().toString(36).substring(2, 8);
    this.databaseName = `clustering-${timestamp}-${randomString}`;
  }

  // Optimized batch sizes for PostgreSQL
  private static readonly DEFAULT_BATCH_SIZE = 1000;
  private static readonly BULK_OPERATION_BATCH_SIZE = 5000;

  /**
   * Rows per multi-row INSERT.
   *
   * Each row binds 18 parameters and the wire protocol allows 65535 per statement, so the
   * hard ceiling is around 3600 rows. This stays well below it: planning time grows with
   * the statement size, and the round-trip saving is already almost entirely captured at
   * this batch size.
   */
  private static readonly INSERT_ROWS_PER_STATEMENT = 500;

  // SQL statements
  private static readonly OBJECT_COLUMNS = `
    (key, type, source, geometry, geom, is_polygon, activities, ski_areas,
     is_basis_for_new_ski_area, is_in_ski_area_polygon, is_in_ski_area_site,
     site_ski_areas, lift_type, station_ids, difficulty, viirs_pixels, spot_type,
     properties, only_in_ski_area_polygon)`;

  private static readonly OBJECT_UPSERT_CLAUSE = `
    ON CONFLICT (key) DO UPDATE SET
      type = EXCLUDED.type,
      source = EXCLUDED.source,
      geometry = EXCLUDED.geometry,
      geom = EXCLUDED.geom,
      is_polygon = EXCLUDED.is_polygon,
      activities = EXCLUDED.activities,
      ski_areas = EXCLUDED.ski_areas,
      is_basis_for_new_ski_area = EXCLUDED.is_basis_for_new_ski_area,
      is_in_ski_area_polygon = EXCLUDED.is_in_ski_area_polygon,
      is_in_ski_area_site = EXCLUDED.is_in_ski_area_site,
      site_ski_areas = EXCLUDED.site_ski_areas,
      lift_type = EXCLUDED.lift_type,
      station_ids = EXCLUDED.station_ids,
      difficulty = EXCLUDED.difficulty,
      viirs_pixels = EXCLUDED.viirs_pixels,
      spot_type = EXCLUDED.spot_type,
      properties = EXCLUDED.properties,
      only_in_ski_area_polygon = EXCLUDED.only_in_ski_area_polygon
  `;

  /** The single-row upsert, used by saveObject. */
  private static readonly INSERT_OBJECT_SQL = `
    INSERT INTO objects ${PostgreSQLClusteringDatabase.OBJECT_COLUMNS}
    VALUES ($1, $2, $3, $4, ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($5)), 'method=structure'), $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
    ${PostgreSQLClusteringDatabase.OBJECT_UPSERT_CLAUSE}`;

  /**
   * The multi-row upsert, used by saveObjects. Shares its column list and conflict
   * clause with the single-row statement above so the two cannot drift apart.
   */
  private static insertObjectsSQL(rowClauses: string[]): string {
    return `
    INSERT INTO objects ${PostgreSQLClusteringDatabase.OBJECT_COLUMNS}
    VALUES ${rowClauses.join(",\n           ")}
    ${PostgreSQLClusteringDatabase.OBJECT_UPSERT_CLAUSE}`;
  }

  async initialize(): Promise<void> {
    // First connect to postgres database to create our temporary database
    const adminPoolConfig = getPostgresPoolConfig(
      "postgres",
      this.postgresConfig,
    );
    adminPoolConfig.connectionTimeoutMillis = 2000;

    const adminPool = new Pool(adminPoolConfig);

    try {
      const adminClient = await adminPool.connect();
      try {
        // Created from a template that already has PostGIS where one is available.
        // CREATE EXTENSION postgis registers several thousand catalog entries and is by
        // far the slowest part of standing up this database; copying a template that
        // already contains them turns that into a file copy. Falls back to a plain
        // database (and a CREATE EXTENSION below) when the template does not exist, so
        // no deployment has to be changed for this to work.
        const template = await this.findPostgisTemplate(adminClient);
        await adminClient.query(
          template
            ? `CREATE DATABASE "${this.databaseName}" TEMPLATE "${template}"`
            : `CREATE DATABASE "${this.databaseName}"`,
        );
        console.log(
          `✅ Created temporary database: ${this.databaseName}` +
            (template ? ` (from template ${template})` : ""),
        );
      } finally {
        adminClient.release();
      }
    } catch (error) {
      throw new Error(
        `Failed to create temporary database ${this.databaseName}: ${error}`,
      );
    } finally {
      await adminPool.end();
    }

    // Now create connection pool to our temporary database
    const poolConfig = getPostgresPoolConfig(
      this.databaseName,
      this.postgresConfig,
    );
    poolConfig.max = 10;
    poolConfig.idleTimeoutMillis = 120000;
    poolConfig.connectionTimeoutMillis = 60000;

    this.pool = new Pool(poolConfig);

    // Test connection
    try {
      const client = await this.pool.connect();
      await client.query("SELECT 1");
      client.release();
      console.log(
        `✅ PostgreSQL connection established to ${this.databaseName}`,
      );
    } catch (error) {
      throw new Error(
        `Failed to connect to PostgreSQL database ${this.databaseName}: ${error}`,
      );
    }

    // Enable PostGIS extension
    await this.enablePostGIS();

    // Create tables and indexes
    await this.createTables();
    await this.createIndexes();

    console.log(
      `✅ PostgreSQL clustering database initialized: ${this.databaseName}`,
    );
  }

  async close(): Promise<void> {
    // Gracefully close the main connection pool
    if (this.pool) {
      try {
        // Wait a bit for any pending operations to complete
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Check if there are any active connections
        const activeConnections = this.pool.totalCount - this.pool.idleCount;
        if (activeConnections > 0) {
          console.warn(
            `Warning: ${activeConnections} active connections during close, waiting for completion...`,
          );
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }

        await this.pool.end();
        this.pool = null;
      } catch (error) {
        console.warn(`Warning during pool cleanup: ${error}`);
        this.pool = null;
      }
    }

    // Wait a bit more to ensure all connections are properly closed
    await new Promise((resolve) => setTimeout(resolve, 200));

    console.log(
      `✅ Closed connections to clustering database: ${this.databaseName}`,
    );

    await this.dropDatabase();
  }

  /**
   * Drops the per-run clustering database.
   *
   * This used to be left behind, relying on the janitor in scripts/init-postgres.sh to
   * remove databases older than a day. That janitor only runs when the container starts,
   * so a long-lived container accumulated one copy of the working set per run
   * indefinitely — each carrying the full object table, two geometry representations and
   * ten indexes.
   *
   * Set KEEP_CLUSTERING_DATABASE=1 to retain it for debugging a run's clustering state.
   * Failure to drop is logged and otherwise ignored: the run's real work is already
   * finished by this point, and the janitor remains as a backstop.
   */
  private async dropDatabase(): Promise<void> {
    if (process.env.KEEP_CLUSTERING_DATABASE === "1") {
      console.log(
        `   Retaining ${this.databaseName} (KEEP_CLUSTERING_DATABASE=1)`,
      );
      return;
    }

    const adminPoolConfig = getPostgresPoolConfig(
      "postgres",
      this.postgresConfig,
    );
    adminPoolConfig.connectionTimeoutMillis = 10000;
    const adminPool = new Pool(adminPoolConfig);

    try {
      // WITH (FORCE) terminates any connection that outlived the pool shutdown above,
      // so a stray client cannot keep the database alive. Supported since PostgreSQL 13.
      await adminPool.query(
        `DROP DATABASE IF EXISTS "${this.databaseName}" WITH (FORCE)`,
      );
      console.log(`✅ Dropped clustering database: ${this.databaseName}`);
    } catch (error) {
      console.warn(
        `Warning: failed to drop clustering database ${this.databaseName}: ${error}`,
      );
    } finally {
      await adminPool.end().catch(() => {});
    }
  }

  private ensureInitialized(): Pool {
    if (!this.pool) {
      throw new Error("Database not initialized");
    }
    return this.pool;
  }

  private async executeQuery<T>(query: string, params: any[] = []): Promise<T> {
    const pool = this.ensureInitialized();

    const client = await pool.connect();
    try {
      const result = await client.query(query, params);
      return result.rows as T;
    } catch (error) {
      console.error(`Query failed:`);
      console.error(`Query: ${query}`);
      console.error(`Parameters: ${JSON.stringify(params, null, 2)}`);
      console.error(`Error:`, error);
      throw error;
    } finally {
      client.release();
    }
  }

  private async executeTransaction<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const maxRetries = 5;
    let attempt = 0;

    while (attempt < maxRetries) {
      const pool = this.ensureInitialized();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await operation(client);
        await client.query("COMMIT");
        return result;
      } catch (error: any) {
        await client.query("ROLLBACK");

        // Check if this is a deadlock error
        if (error.code === "40P01" && attempt < maxRetries - 1) {
          attempt++;
          console.warn(
            `Deadlock detected, retrying (attempt ${attempt}/${maxRetries})`,
          );
          // Wait a random amount of time before retrying to reduce collision probability
          await new Promise((resolve) =>
            setTimeout(resolve, Math.random() * 100 + 50),
          );
          continue;
        }

        throw error;
      } finally {
        client.release();
      }
    }

    throw new Error("Transaction failed after maximum retries");
  }

  private async processBatches<T>(
    items: T[],
    batchSize: number,
    processor: (batch: T[], client: PoolClient) => Promise<void>,
  ): Promise<void> {
    await this.executeTransaction(async (client) => {
      for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, i + batchSize);
        await processor(batch, client);
      }
    });
  }

  /**
   * Converts a MapObject to SQL parameters for insertion/update
   */
  private mapObjectToSQLParams(object: MapObject): any[] {
    const geometryGeoJSON = JSON.stringify(object.geometry);
    const spotType = (object as any).properties?.spotType || null;

    return [
      object._key,
      object.type,
      (object as any).source || "unknown",
      JSON.stringify(object.geometry),
      geometryGeoJSON,
      (object as any).isPolygon ? true : false,
      JSON.stringify(object.activities || []),
      JSON.stringify(object.skiAreas || []),
      (object as any).isBasisForNewSkiArea ? true : false,
      (object as any).isInSkiAreaPolygon ? true : false,
      (object as any).isInSkiAreaSite ? true : false,
      JSON.stringify((object as any).siteSkiAreas || []),
      (object as any).liftType || null,
      JSON.stringify((object as any).stationIds || []),
      (object as any).difficulty || null,
      JSON.stringify((object as any).viirsPixels || []),
      spotType,
      JSON.stringify((object as any).properties || {}),
      (object as any).onlyInSkiAreaPolygon ? true : false,
    ];
  }

  /**
   * Builds update SQL clauses for object field updates
   */
  private buildUpdateClauses(updates: Partial<MapObject>): {
    setParts: string[];
    values: any[];
  } {
    const setParts: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    Object.entries(updates).forEach(([field, value]) => {
      switch (field) {
        case "geometry":
          const geometryGeoJSON = JSON.stringify(value);
          setParts.push(
            `geometry = $${paramIndex++}`,
            `geom = ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($${paramIndex++})), 'method=structure')`,
          );
          values.push(JSON.stringify(value), geometryGeoJSON);
          break;
        case "skiAreas":
          setParts.push(`ski_areas = $${paramIndex++}`);
          values.push(JSON.stringify(value));
          break;
        case "isBasisForNewSkiArea":
          setParts.push(`is_basis_for_new_ski_area = $${paramIndex++}`);
          values.push(value ? true : false);
          break;
        case "isInSkiAreaPolygon":
          setParts.push(`is_in_ski_area_polygon = $${paramIndex++}`);
          values.push(value ? true : false);
          break;
        case "isPolygon":
          setParts.push(`is_polygon = $${paramIndex++}`);
          values.push(value ? true : false);
          break;
        case "activities":
          setParts.push(`activities = $${paramIndex++}`);
          values.push(JSON.stringify(value));
          break;
        case "stationIds":
          setParts.push(`station_ids = $${paramIndex++}`);
          values.push(JSON.stringify(value));
          break;
        case "properties":
          setParts.push(`properties = $${paramIndex++}`);
          values.push(JSON.stringify(value));
          break;
      }
    });

    return { setParts, values };
  }

  /**
   * Finds a template database that already has PostGIS installed.
   *
   * Returns null when there is none, in which case the caller creates a plain database
   * and enablePostGIS installs the extension the slow way.
   */
  private async findPostgisTemplate(
    client: PoolClient,
  ): Promise<string | null> {
    const candidates = [
      process.env.POSTGIS_TEMPLATE_DATABASE,
      "template_postgis",
      "postgis_template",
    ].filter((name): name is string => !!name);

    // Only the existence of the database is checked here. Whether it actually contains
    // PostGIS cannot be seen from this connection, because pg_extension is per-database
    // and this client is attached to `postgres`. That is fine: createTables still runs
    // CREATE EXTENSION IF NOT EXISTS when the template turns out not to have it, so a
    // misnamed template costs nothing beyond the work this was avoiding.
    for (const candidate of candidates) {
      const result = await client.query(
        "SELECT 1 FROM pg_database WHERE datname = $1",
        [candidate],
      );
      if (result.rows.length > 0) {
        return candidate;
      }
    }
    return null;
  }

  private async enablePostGIS(): Promise<void> {
    const pool = this.ensureInitialized();

    // Still unconditional: cheap when the template already supplied PostGIS (a catalog
    // lookup), and correct when it did not.
    await pool.query("CREATE EXTENSION IF NOT EXISTS postgis");
  }

  private async createTables(): Promise<void> {
    const pool = this.ensureInitialized();

    // Create main objects table
    await pool.query(`
      CREATE TABLE IF NOT EXISTS objects (
        key TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        geometry JSONB NOT NULL,
        is_polygon BOOLEAN NOT NULL,
        activities JSONB,
        ski_areas JSONB,
        is_basis_for_new_ski_area BOOLEAN DEFAULT FALSE,
        is_in_ski_area_polygon BOOLEAN DEFAULT FALSE,
        is_in_ski_area_site BOOLEAN DEFAULT FALSE,
        site_ski_areas JSONB,
        lift_type TEXT,
        station_ids JSONB,
        difficulty TEXT,
        viirs_pixels JSONB,
        spot_type TEXT,
        properties JSONB NOT NULL,
        only_in_ski_area_polygon BOOLEAN DEFAULT FALSE,
        is_partial_ski_area_match BOOLEAN NOT NULL DEFAULT FALSE,
        geom GEOMETRY(Geometry, 4326)
      )
    `);

    console.log("✅ Created objects table");
  }

  async createIndexes(): Promise<void> {
    const pool = this.ensureInitialized();

    // Create spatial index using GIST
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_objects_geom ON objects USING GIST (geom)
    `);
    console.log("✅ Created spatial index on geometry column");

    // Create functional index on geography cast for distance queries
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_objects_geog ON objects USING GIST (geography(geom))
    `);
    console.log("✅ Created spatial index on geography cast");

    // Create optimized composite indexes for common query patterns
    await pool.query(`
      -- Core filtering indexes
      CREATE INDEX IF NOT EXISTS idx_type_source ON objects(type, source);
      CREATE INDEX IF NOT EXISTS idx_type_polygon ON objects(type, is_polygon);

      -- Ski area assignment queries
      CREATE INDEX IF NOT EXISTS idx_ski_areas_gin ON objects USING GIN (ski_areas);
      CREATE INDEX IF NOT EXISTS idx_type_ski_areas ON objects(type) WHERE ski_areas = '[]'::jsonb;

      -- Unassigned object queries (critical for clustering performance)
      -- Indexed on key, not on (type, is_basis_for_new_ski_area): the partial predicate
      -- already fixes both of those columns to constants, so indexing them stores no
      -- information. Indexing key instead lets getNextUnassignedRun's
      -- "ORDER BY key LIMIT 1" stop at the first index entry. Without it, that query has
      -- to read every remaining unassigned run and sort them just to discard all but one,
      -- once per generated ski area, which is quadratic over the generation pass.
      CREATE INDEX IF NOT EXISTS idx_unassigned_runs ON objects(key)
        WHERE type = '${FeatureType.Run}' AND is_basis_for_new_ski_area = true;

      -- Source-specific queries with polygon filtering
      CREATE INDEX IF NOT EXISTS idx_source_polygon ON objects(source, is_polygon)
        WHERE is_polygon = true;
      CREATE INDEX IF NOT EXISTS idx_source_type_polygon ON objects(source, type, is_polygon);

      -- Activity-based filtering (using GIN for JSONB)
      CREATE INDEX IF NOT EXISTS idx_activities_gin ON objects USING GIN (activities);

      -- Polygon containment queries
      CREATE INDEX IF NOT EXISTS idx_polygon_filter ON objects(is_polygon, is_in_ski_area_polygon);

      -- Spot-specific queries
      CREATE INDEX IF NOT EXISTS idx_spots ON objects(type, spot_type)
        WHERE type = '${FeatureType.Spot}';
    `);
    console.log("✅ Created optimized composite indexes");
  }

  async saveObject(object: MapObject): Promise<void> {
    this.ensureInitialized();

    const params = this.mapObjectToSQLParams(object);

    await this.executeQuery(
      PostgreSQLClusteringDatabase.INSERT_OBJECT_SQL,
      params,
    );
  }

  async saveObjects(objects: MapObject[]): Promise<void> {
    this.ensureInitialized();

    if (objects.length === 0) {
      return;
    }

    // Collapsed by key, keeping the last occurrence. A multi-row upsert cannot touch the
    // same row twice in one statement ("ON CONFLICT DO UPDATE command cannot affect row a
    // second time"), and last-wins matches what sequential upserts did.
    const deduplicated = new Map<string, MapObject>();
    for (const object of objects) {
      deduplicated.set(object._key, object);
    }

    await this.processBatches(
      Array.from(deduplicated.values()),
      PostgreSQLClusteringDatabase.INSERT_ROWS_PER_STATEMENT,
      async (batch, client) => {
        // One statement per batch rather than one per object. Each row costs a network
        // round trip otherwise, which at planet scale is the dominant cost of loading the
        // clustering database.
        const params: any[] = [];
        const rowClauses: string[] = [];

        for (const object of batch) {
          const objectParams = this.mapObjectToSQLParams(object);
          const base = params.length;
          params.push(...objectParams);
          // Column 5 is the geometry, which has to go through the same validity repair
          // the single-row statement applies.
          const placeholders = objectParams.map((_, index) => {
            const position = base + index + 1;
            return index === 4
              ? `ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($${position})), 'method=structure')`
              : `$${position}`;
          });
          rowClauses.push(`(${placeholders.join(", ")})`);
        }

        await client.query(
          PostgreSQLClusteringDatabase.insertObjectsSQL(rowClauses),
          params,
        );
      },
    );
  }

  async updateObject(key: string, updates: Partial<MapObject>): Promise<void> {
    this.ensureInitialized();

    const { setParts, values } = this.buildUpdateClauses(updates);

    if (setParts.length > 0) {
      values.push(key);
      const query = `UPDATE objects SET ${setParts.join(", ")} WHERE key = $${values.length}`;
      await this.executeQuery(query, values);
    }
  }

  async updateObjects(
    updates: Array<{ key: string; updates: Partial<MapObject> }>,
  ): Promise<void> {
    this.ensureInitialized();

    // Process in optimized batches for very large update sets
    await this.processBatches(
      updates,
      PostgreSQLClusteringDatabase.BULK_OPERATION_BATCH_SIZE,
      async (batch, client) => {
        for (const { key, updates: objectUpdates } of batch) {
          const { setParts, values } = this.buildUpdateClauses(objectUpdates);

          if (setParts.length > 0) {
            values.push(key);
            const query = `UPDATE objects SET ${setParts.join(", ")} WHERE key = $${values.length}`;
            await client.query(query, values);
          }
        }
      },
    );
  }

  async removeObject(key: string): Promise<void> {
    this.ensureInitialized();

    // First check if this is a ski area that needs association cleanup
    const objectType = (await this.executeQuery<any[]>(
      "SELECT type FROM objects WHERE key = $1",
      [key],
    )) as { type: FeatureType }[];

    if (objectType.length > 0 && objectType[0].type === FeatureType.SkiArea) {
      // Clean up all associations to this ski area
      await this.cleanUpSkiAreaAssociations(key);
    }

    await this.executeQuery("DELETE FROM objects WHERE key = $1", [key]);
  }

  private async cleanUpSkiAreaAssociations(skiAreaId: string): Promise<void> {
    this.ensureInitialized();

    // Find all objects that reference this ski area using JSONB operators
    const query = `SELECT key, ski_areas FROM objects 
       WHERE ski_areas @> $1::jsonb`;
    const affectedObjects = await this.executeQuery<any[]>(query, [
      `["${skiAreaId}"]`,
    ]);

    await this.executeTransaction(async (client) => {
      for (const obj of affectedObjects) {
        try {
          const currentSkiAreas = obj.ski_areas || [];
          const updatedSkiAreas = currentSkiAreas.filter(
            (id: string) => id !== skiAreaId,
          );
          await client.query(
            "UPDATE objects SET ski_areas = $1 WHERE key = $2",
            [JSON.stringify(updatedSkiAreas), obj.key],
          );
        } catch (error) {
          console.warn(
            `Failed to clean up ski area association for object ${obj.key}:`,
            error,
          );
        }
      }
    });
  }

  async getSkiAreas(
    options: GetSkiAreasOptions,
  ): Promise<Cursor<SkiAreaObject>> {
    const pool = this.ensureInitialized();

    let query = `SELECT * FROM objects WHERE type = '${FeatureType.SkiArea}'`;
    const params: any[] = [];
    let paramIndex = 1;

    if (options.onlySource) {
      query += ` AND source = $${paramIndex++}`;
      params.push(options.onlySource);
    }

    if (options.onlyPolygons) {
      query += " AND is_polygon = true";
    }

    if (options.onlyInPolygon) {
      const polygonGeoJSON = JSON.stringify(options.onlyInPolygon);
      query += ` AND ST_CoveredBy(geom, ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($${paramIndex++})), 'method=structure'))`;
      params.push(polygonGeoJSON);
    }

    // Add ORDER BY for deterministic pagination
    query += " ORDER BY key";

    // Use large batch size for non-batching mode to load everything upfront
    const batchSize = options.useBatching
      ? PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE
      : Number.MAX_SAFE_INTEGER;

    return new PostgreSQLCursor<SkiAreaObject>(
      pool,
      query,
      params,
      (row) => this.rowToMapObject(row) as SkiAreaObject,
      batchSize,
    );
  }

  async getSkiAreasByIds(
    ids: string[],
    useBatching: boolean,
  ): Promise<Cursor<SkiAreaObject>> {
    const pool = this.ensureInitialized();

    if (ids.length === 0) {
      return new EmptyCursor<SkiAreaObject>();
    }

    const placeholders = ids
      .map((_: string, i: number) => `$${i + 1}`)
      .join(",");
    const query = `SELECT * FROM objects WHERE type = '${FeatureType.SkiArea}' AND key IN (${placeholders}) ORDER BY key`;

    const batchSize = useBatching
      ? PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE
      : Number.MAX_SAFE_INTEGER;

    return new PostgreSQLCursor<SkiAreaObject>(
      pool,
      query,
      ids,
      (row) => this.rowToMapObject(row) as SkiAreaObject,
      batchSize,
    );
  }

  async findNearbySkiAreas(
    geometry: GeoJSON.Geometry,
    source: SourceType,
    bufferDistanceKm: number,
  ): Promise<SkiAreaObject[]> {
    this.ensureInitialized();

    const query = `
      SELECT * FROM objects
      WHERE type = '${FeatureType.SkiArea}'
        AND source = $1
        AND NOT (
          CASE
            WHEN GeometryType(geom) = 'POINT' THEN
              ST_X(geom) = 360 AND ST_Y(geom) = 360
            ELSE FALSE
          END
        )
        AND (
          ST_Covers(geom, ST_Force2D(ST_GeomFromGeoJSON($2)))
          OR ST_Covers(ST_Force2D(ST_GeomFromGeoJSON($2)), geom)
          OR ST_DWithin(
            geography(geom),
            geography(ST_Force2D(ST_GeomFromGeoJSON($2))),
            $3
          )
        )
      ORDER BY key
    `;
    const rows = await this.executeQuery<any[]>(query, [
      source,
      JSON.stringify(geometry),
      bufferDistanceKm * 1000,
    ]);

    return rows.map((row) => this.rowToMapObject(row) as SkiAreaObject);
  }

  async getAllRuns(useBatching: boolean): Promise<Cursor<RunObject>> {
    const pool = this.ensureInitialized();

    const query = `SELECT * FROM objects WHERE type = '${FeatureType.Run}' ORDER BY key`;
    const batchSize = useBatching
      ? PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE
      : Number.MAX_SAFE_INTEGER;

    return new PostgreSQLCursor<RunObject>(
      pool,
      query,
      [],
      (row) => this.rowToMapObject(row) as RunObject,
      batchSize,
    );
  }

  async getAllLifts(useBatching: boolean): Promise<Cursor<LiftObject>> {
    const pool = this.ensureInitialized();

    const query = `SELECT * FROM objects WHERE type = '${FeatureType.Lift}' ORDER BY key`;
    const batchSize = useBatching
      ? PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE
      : Number.MAX_SAFE_INTEGER;

    return new PostgreSQLCursor<LiftObject>(
      pool,
      query,
      [],
      (row) => this.rowToMapObject(row) as LiftObject,
      batchSize,
    );
  }

  async getAllSpots(useBatching: boolean): Promise<Cursor<SpotObject>> {
    const pool = this.ensureInitialized();

    const query = `SELECT * FROM objects WHERE type = '${FeatureType.Spot}' ORDER BY key`;
    const batchSize = useBatching
      ? PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE
      : Number.MAX_SAFE_INTEGER;

    return new PostgreSQLCursor<SpotObject>(
      pool,
      query,
      [],
      (row) => this.rowToMapObject(row) as SpotObject,
      batchSize,
    );
  }

  async getAllLiftStations(useBatching: boolean): Promise<Cursor<SpotObject>> {
    const pool = this.ensureInitialized();

    const query = `SELECT * FROM objects WHERE type = '${FeatureType.Spot}' AND spot_type = 'lift_station' ORDER BY key`;
    const batchSize = useBatching
      ? PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE
      : Number.MAX_SAFE_INTEGER;

    return new PostgreSQLCursor<SpotObject>(
      pool,
      query,
      [],
      (row) => this.rowToMapObject(row) as SpotObject,
      batchSize,
    );
  }

  async findNearbyObjects(
    geometry: GeoJSON.Geometry,
    context: SearchContext,
  ): Promise<MapObject[]> {
    this.ensureInitialized();

    let query: string;
    let paramIndex = 1;
    let params: any[];

    const geometryGeoJSON = JSON.stringify(geometry);

    if (context.bufferDistanceKm !== undefined) {
      // Use geography functional index for optimal performance
      const bufferMeters = context.bufferDistanceKm * 1000; // Convert km to meters

      if (context.searchType === "contains") {
        query = `
          SELECT * FROM objects
          WHERE ST_CoveredBy(geom, ST_Buffer(geography(ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($${paramIndex++})), 'method=structure')), $${paramIndex++})::geometry)
            AND type != '${FeatureType.SkiArea}'
        `;
        params = [geometryGeoJSON, bufferMeters];
      } else {
        // For intersects, use ST_DWithin with geography index
        query = `
          SELECT * FROM objects
          WHERE ST_DWithin(geography(geom), geography(ST_Force2D(ST_GeomFromGeoJSON($${paramIndex++}))), $${paramIndex++})
            AND type != '${FeatureType.SkiArea}'
        `;
        params = [geometryGeoJSON, bufferMeters];
      }
      paramIndex = 3; // Reset to 3 since we used parameters 1-2
    } else {
      // Use direct geometry (no buffering)
      if (context.searchType === "contains") {
        query = `
          SELECT * FROM objects
          WHERE ST_CoveredBy(geom, ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($${paramIndex++})), 'method=structure'))
            AND type != '${FeatureType.SkiArea}'
        `;
      } else {
        query = `
          SELECT * FROM objects
          WHERE ST_Intersects(geom, ST_MakeValid(ST_Force2D(ST_GeomFromGeoJSON($${paramIndex++})), 'method=structure'))
            AND type != '${FeatureType.SkiArea}'
        `;
      }
      params = [geometryGeoJSON];
      paramIndex = 2; // Reset to 2 since we used parameter 1
    }

    if (context.activities.length > 0) {
      // Use JSONB operators for activity filtering
      const activityConditions = context.activities
        .map(() => `activities @> $${paramIndex++}::jsonb`)
        .join(" OR ");
      query += ` AND (${activityConditions})`;
      context.activities.forEach((activity) => {
        params.push(JSON.stringify([activity]));
      });
    }

    // Some runs may only join a ski area whose polygon fully contains them, so
    // only an unbuffered containment search can find them.
    if (
      context.searchType !== "contains" ||
      context.bufferDistanceKm !== undefined
    ) {
      query += " AND NOT only_in_ski_area_polygon";
    }

    // Filter out objects that already belong to this ski area
    query += ` AND NOT (ski_areas @> $${paramIndex++}::jsonb)`;
    params.push(JSON.stringify([context.id]));

    if (context.excludeObjectsAlreadyInSkiArea) {
      // Exclude objects that are already assigned to any ski area
      query += " AND (ski_areas = '[]'::jsonb OR ski_areas IS NULL)";
    }

    if (context.excludePartialSkiAreaMatches) {
      query += " AND NOT is_partial_ski_area_match";
    }

    if (context.alreadyVisited.length > 0) {
      const placeholders = context.alreadyVisited
        .map((_: string, i: number) => `$${paramIndex + i}`)
        .join(",");
      query += ` AND key NOT IN (${placeholders})`;
      params.push(...context.alreadyVisited);
      paramIndex += context.alreadyVisited.length;
    }

    // Row order here decides clustering membership, not just output ordering: it drives
    // the traversal order in SkiAreaClusteringService.processFoundObjects, which narrows
    // the activity set along each path, which determines which objects are reachable.
    // Without this the result depends on the query plan, so it moves with work_mem,
    // statistics and page layout.
    query += " ORDER BY key";

    return performanceMonitor.measure(
      "Find nearby objects",
      async () => {
        const rows = await this.executeQuery<any[]>(query, params);
        const allFound = rows.map(this.rowToMapObject);
        allFound.forEach((object) => context.alreadyVisited.push(object._key));
        return allFound;
      },
      () => ({
        poolStats: { idle: this.pool?.idleCount, total: this.pool?.totalCount },
      }),
    );
  }

  async getObjectsForSkiArea(skiAreaId: string): Promise<MapObject[]> {
    this.ensureInitialized();

    // Ordered because the member list feeds computeViewportHint and skiAreaStatistics,
    // both of which accumulate floating point sums whose result depends on summation
    // order, and the places flatMap, whose output order is visible.
    const query = `SELECT * FROM objects
       WHERE ski_areas @> $1::jsonb AND type != '${FeatureType.SkiArea}'
       ORDER BY key`;
    const rows = await this.executeQuery<any[]>(query, [
      JSON.stringify([skiAreaId]),
    ]);

    return rows.map(this.rowToMapObject);
  }

  async markObjectsAsPartOfSkiArea(
    skiAreaId: string,
    objectKeys: string[],
    isInSkiAreaPolygon: boolean,
  ): Promise<void> {
    this.ensureInitialized();

    if (objectKeys.length === 0) {
      return;
    }

    // Sort object keys to ensure consistent ordering and prevent deadlocks
    const sortedKeys = [...objectKeys].sort();

    await this.executeTransaction(async (client) => {
      // Atomic update using JSONB operators - adds ski area ID only if not already present
      const skiAreaIdJson = JSON.stringify([skiAreaId]);

      await client.query(
        `UPDATE objects 
         SET ski_areas = CASE 
           WHEN ski_areas @> $1::jsonb THEN ski_areas
           ELSE COALESCE(ski_areas, '[]'::jsonb) || $1::jsonb
         END,
         is_in_ski_area_polygon = is_in_ski_area_polygon OR $2,
         is_basis_for_new_ski_area = false
         WHERE key = ANY($3::text[])`,
        [skiAreaIdJson, isInSkiAreaPolygon, sortedKeys],
      );
    });
  }

  async assignObjectsByPartialSkiAreaOverlap(): Promise<void> {
    // Measure just the components of an intersection with the object's dimension.
    // A polygon intersection can contain both polygonal pieces and boundary touches.
    const query = `
      WITH polygon_matches AS MATERIALIZED (
        SELECT obj.key, area.key AS area_key,
          CASE ST_Dimension(obj.geom)
            WHEN 1 THEN
              ST_Length(ST_CollectionExtract(ST_Intersection(obj.geom, area.geom), 2)::geography)
              / NULLIF(ST_Length(ST_CollectionExtract(obj.geom, 2)::geography), 0)
            WHEN 2 THEN
              ST_Area(ST_CollectionExtract(ST_Intersection(obj.geom, area.geom), 3)::geography)
              / NULLIF(ST_Area(ST_CollectionExtract(obj.geom, 3)::geography), 0)
          END AS fraction
        FROM objects AS area
        JOIN objects AS obj ON ST_Intersects(obj.geom, area.geom)
        WHERE area.type = $1 AND area.source = $2 AND area.is_polygon
          AND obj.type IN ($3, $4)
          AND NOT obj.only_in_ski_area_polygon
          AND NOT obj.is_in_ski_area_site
          AND obj.ski_areas = '[]'::jsonb
          AND obj.activities != '[]'::jsonb
          AND (area.activities = '[]'::jsonb
            OR obj.activities ?| ARRAY(SELECT jsonb_array_elements_text(area.activities)))
          AND NOT ST_CoveredBy(obj.geom, area.geom)
      ), ranked AS (
        SELECT key, area_key, fraction, ROW_NUMBER() OVER by_overlap AS match_rank,
          LEAD(fraction) OVER by_overlap AS next_fraction
        FROM polygon_matches
        WHERE fraction >= 0.5
        WINDOW by_overlap AS (PARTITION BY key ORDER BY fraction DESC)
      )
      UPDATE objects AS obj
      SET ski_areas = jsonb_build_array(ranked.area_key),
          is_basis_for_new_ski_area = false,
          is_partial_ski_area_match = true
      FROM ranked
      WHERE obj.key = ranked.key
        AND obj.ski_areas = '[]'::jsonb
        AND ranked.match_rank = 1
        AND ranked.fraction IS DISTINCT FROM ranked.next_fraction
    `;

    await this.executeQuery(query, [
      FeatureType.SkiArea,
      SourceType.OPENSTREETMAP,
      FeatureType.Run,
      FeatureType.Lift,
    ]);
  }

  async getNextUnassignedRun(): Promise<MapObject | null> {
    this.ensureInitialized();

    // Ordered because this picks the seed for each generated ski area, and the seed
    // determines the root activity set, the shape of the resulting flood fill, and the
    // ski area's id. An unordered LIMIT 1 returns whatever the heap yields, which made
    // generated ski areas differ between runs of the same input.
    const query = `
      SELECT * FROM objects
      WHERE type = '${FeatureType.Run}'
        AND is_basis_for_new_ski_area = true
      ORDER BY key
      LIMIT 1
    `;

    const rows = await this.executeQuery<any[]>(query, []);
    const run = rows.length > 0 ? this.rowToMapObject(rows[0]) : null;

    if (run && run.activities.length === 0) {
      throw new Error("No activities for run");
    }
    return run;
  }

  streamObjects<T extends FeatureType>(
    type: T,
  ): AsyncIterable<FeatureTypeObjectMap[T]> {
    const pool = this.ensureInitialized();
    const batchSize = PostgreSQLClusteringDatabase.DEFAULT_BATCH_SIZE;
    const rowMapper = this.rowToMapObject;

    // Keyset pagination rather than LIMIT/OFFSET. OFFSET makes the server walk and
    // discard every row before the window, so exporting N rows in batches of B costs
    // O(N^2 / B) row visits; at planet scale the last batches dominate the whole export.
    // Seeking on the already-ordered key visits each row once.
    const firstPage = `SELECT * FROM objects WHERE type = $1 ORDER BY key LIMIT $2`;
    const nextPage = `SELECT * FROM objects WHERE type = $1 AND key > $3 ORDER BY key LIMIT $2`;

    return {
      async *[Symbol.asyncIterator]() {
        let lastKey: string | null = null;
        for (;;) {
          const client = await pool.connect();
          let rows: any[];
          try {
            const params: (string | number)[] =
              lastKey === null ? [type, batchSize] : [type, batchSize, lastKey];
            const result = await client.query<any>(
              lastKey === null ? firstPage : nextPage,
              params,
            );
            rows = result.rows;
          } finally {
            client.release();
          }

          for (const row of rows) {
            yield rowMapper(row) as FeatureTypeObjectMap[T];
          }

          if (rows.length < batchSize) {
            break;
          }
          lastKey = rows[rows.length - 1].key;
        }
      },
    };
  }

  async getObjectById(objectId: string): Promise<MapObject | null> {
    this.ensureInitialized();

    const query = "SELECT * FROM objects WHERE key = $1";
    const rows = await this.executeQuery<any[]>(query, [objectId]);

    return rows.length > 0 ? this.rowToMapObject(rows[0]) : null;
  }

  private rowToMapObject(row: any): MapObject {
    const baseObject: any = {
      _key: row.key,
      type: row.type as FeatureType,
      geometry: row.geometry,
      activities: row.activities || [],
      skiAreas: row.ski_areas || [],
      source: row.source,
      isPolygon: Boolean(row.is_polygon),
      isBasisForNewSkiArea: Boolean(row.is_basis_for_new_ski_area),
      isInSkiAreaPolygon: Boolean(row.is_in_ski_area_polygon),
      properties: row.properties || {},
    };

    // Add type-specific fields
    if (row.type === FeatureType.SkiArea) {
      baseObject.id = row.key;
    } else if (row.type === FeatureType.Lift) {
      baseObject.liftType = row.lift_type;
      baseObject.stationIds = row.station_ids || [];
      baseObject.isInSkiAreaSite = Boolean(row.is_in_ski_area_site);
      baseObject.siteSkiAreas = row.site_ski_areas || [];
      baseObject.properties = row.properties || { places: [] };
    } else if (row.type === FeatureType.Run) {
      baseObject.difficulty = row.difficulty;
      baseObject.snowmaking = row.properties?.snowmaking ?? null;
      baseObject.snowfarming = row.properties?.snowfarming ?? null;
      baseObject.viirsPixels = row.viirs_pixels || [];
      baseObject.isInSkiAreaSite = Boolean(row.is_in_ski_area_site);
      baseObject.onlyInSkiAreaPolygon = Boolean(row.only_in_ski_area_polygon);
      baseObject.siteSkiAreas = row.site_ski_areas || [];
      baseObject.properties = row.properties || { places: [] };
    } else if (row.type === FeatureType.Spot) {
      baseObject.isInSkiAreaSite = Boolean(row.is_in_ski_area_site);
      baseObject.siteSkiAreas = row.site_ski_areas || [];
      baseObject.properties = row.properties || { places: [] };
    }

    return baseObject as MapObject;
  }

  async getObjectDerivedSkiAreaGeometry(
    skiAreaId: string,
  ): Promise<GeoJSON.Geometry> {
    this.ensureInitialized();

    try {
      // Single query to get union of member geometries or fall back to ski area geometry
      const query = `
        WITH member_geometries AS (
          SELECT geom FROM objects 
          WHERE ski_areas @> $1::jsonb AND type != '${FeatureType.SkiArea}'
            AND NOT only_in_ski_area_polygon AND NOT is_partial_ski_area_match
        ),
        ski_area_geometry AS (
          SELECT geom FROM objects 
          WHERE key = $2 AND type = '${FeatureType.SkiArea}'
        ),
        union_result AS (
          SELECT
            CASE
              WHEN COUNT(*) > 0 THEN ST_AsGeoJSON(ST_Union(ST_MakeValid(geom, 'method=structure')))::jsonb
              ELSE NULL
            END as union_geometry
          FROM member_geometries
        )
        SELECT 
          COALESCE(
            union_result.union_geometry,
            ST_AsGeoJSON(ski_area_geometry.geom)::jsonb
          ) as geometry
        FROM union_result 
        CROSS JOIN ski_area_geometry
      `;

      const rows = await this.executeQuery<any[]>(query, [
        JSON.stringify([skiAreaId]),
        skiAreaId,
      ]);

      if (rows.length === 0 || !rows[0].geometry) {
        throw new Error(`No geometry found for ski area ${skiAreaId}`);
      }

      return rows[0].geometry as GeoJSON.Geometry;
    } catch (error) {
      console.warn(
        `Failed to get derived geometry for ski area ${skiAreaId}, querying ski area geometry directly:`,
        error,
      );

      // Fallback: just get the ski area's own geometry
      const fallbackQuery = `SELECT geometry FROM objects WHERE key = $1 AND type = '${FeatureType.SkiArea}'`;
      const rows = await this.executeQuery<any[]>(fallbackQuery, [skiAreaId]);

      if (rows.length === 0) {
        throw new Error(`Ski area ${skiAreaId} not found`);
      }

      return rows[0].geometry as GeoJSON.Geometry;
    }
  }
}

/**
 * Empty cursor that returns no results
 */
class EmptyCursor<T> implements Cursor<T> {
  async nextBatch(): Promise<T[] | null> {
    return null;
  }

  async all(): Promise<T[]> {
    return [];
  }
}

/**
 * Generic cursor that fetches data from PostgreSQL in batches to minimize memory usage.
 * Instead of loading all results upfront, this cursor fetches data on-demand using LIMIT/OFFSET.
 */
export class PostgreSQLCursor<T extends MapObject> implements Cursor<T> {
  private offset = 0;
  private readonly batchSize: number;
  private isExhausted = false;

  constructor(
    private pool: Pool,
    private query: string,
    private params: any[],
    private rowMapper: (row: any) => T,
    batchSize = 1000,
  ) {
    this.batchSize = batchSize;

    // Validate that queries using batching have ORDER BY for deterministic results
    if (batchSize < Number.MAX_SAFE_INTEGER && !this.hasOrderBy(query)) {
      throw new Error(
        "Query must include ORDER BY clause for deterministic pagination. " +
          "Without ORDER BY, OFFSET-based batching can skip or duplicate rows.\n" +
          `Query: ${query.substring(0, 100)}...`,
      );
    }
  }

  /**
   * Checks if the query contains an ORDER BY clause.
   */
  private hasOrderBy(query: string): boolean {
    const normalizedQuery = query.trim().replace(/\s+/g, " ").toUpperCase();
    return normalizedQuery.includes(" ORDER BY ");
  }

  async nextBatch(): Promise<T[] | null> {
    if (this.isExhausted) {
      return null;
    }

    const client = await this.pool.connect();
    try {
      const paginatedQuery = `${this.query} LIMIT $${this.params.length + 1} OFFSET $${this.params.length + 2}`;
      const paginatedParams = [...this.params, this.batchSize, this.offset];

      const result = await client.query(paginatedQuery, paginatedParams);

      // Update offset BEFORE mapping to prevent corruption if rowMapper throws
      this.offset += result.rows.length;

      if (result.rows.length < this.batchSize) {
        this.isExhausted = true;
      }

      const batch = result.rows.map(this.rowMapper);
      return batch.length > 0 ? batch : null;
    } finally {
      client.release();
    }
  }

  async all(): Promise<T[]> {
    const results: T[] = [];
    let batch: T[] | null;
    while ((batch = await this.nextBatch()) !== null) {
      results.push(...batch);
    }
    return results;
  }
}
