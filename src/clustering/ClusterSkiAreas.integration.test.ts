import {
  LiftType,
  RunDifficulty,
  RunFeature,
  RunGrooming,
  RunUse,
  SkiAreaActivity,
  SkiAreaFeature,
  SourceType,
  SpotType,
  Status,
} from "openskidata-format";
import { Config, getPostgresTestConfig } from "../Config.js";
import * as TestHelpers from "../TestHelpers.js";
import {
  simplifiedLiftFeature,
  simplifiedRunFeature,
  simplifiedSkiAreaFeature,
  simplifiedSkiAreaFeatureWithSources,
  simplifiedSkiAreaFeatureWithStatistics,
  simplifiedSpotFeature,
} from "../TestHelpers.js";
import { toSkiAreaSummary } from "../transforms/toSkiAreaSummary.js";
import clusterSkiAreas from "./ClusterSkiAreas.js";

// vi.mock factories are hoisted above module-level declarations, so the counter
// has to be hoisted with them. Keeping it in a holder (rather than inside the
// factory) preserves the per-test reset that beforeEach relies on.
const uuidMock = vi.hoisted(() => {
  let count = 0;
  return {
    reset: () => {
      count = 0;
    },
    uuid: () => "mock-UUID-" + count++,
  };
});
vi.mock("../utils/uuid", () => {
  return { uuid: uuidMock.uuid };
});

// Increase timeout to give time to set up PostgreSQL database
vi.setConfig({ testTimeout: 60 * 1000 });

let testConfig: Config;

beforeEach(async () => {
  uuidMock.reset();
  testConfig = {
    workingDir: TestHelpers.getTempWorkingDir(),
    osmInputDir: null,
    outputDir: "output",
    bbox: null,
    elevationServer: null,
    geocodingServer: null,
    snowCover: null,
    tiles: null,
    postgresCache: getPostgresTestConfig(),
  };
});

it("skips generating ski areas for runs with unsupported activity", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Sledding run",
        uses: [RunUse.Sled],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(TestHelpers.fileContents(paths.output.skiAreas))
    .toMatchInlineSnapshot(`
    {
      "features": [],
      "type": "FeatureCollection",
    }
  `);
});

it("generates ski areas for runs without them", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "1",
        name: "Lift",
        liftType: LiftType.ChairLift,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1164229, 47.558125],
            [11.1163655, 47.5579742],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Oberauer Skiabfahrt",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Another run nearby",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Oberauer Skiabfahrt",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
      {
        "id": "4",
        "name": "Another run nearby",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
    ]
  `);
  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "mock-UUID-0",
        "name": null,
      },
    ]
  `);
});

it("does not generate ski area for lone downhill run without lift", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Oberauer Skiabfahrt",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Another run nearby",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Oberauer Skiabfahrt",
        "skiAreas": [],
      },
      {
        "id": "4",
        "name": "Another run nearby",
        "skiAreas": [],
      },
    ]
  `);
  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`[]`);
});

it("generates ski areas by activity", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "1",
        name: "Lift",
        liftType: LiftType.ChairLift,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1164229, 47.558125],
            [11.1163655, 47.5579742],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Downhill Run",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Nordic run",
        uses: [RunUse.Nordic],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const runs: RunFeature[] = TestHelpers.fileContents(
    paths.output.runs,
  ).features;
  expect(
    runs.map((feature) => {
      return {
        ...simplifiedRunFeature(feature),
        // Inline only the ski area activities to avoid flaky test failures due to mismatched ski area IDs
        //  when one ski area is generated before the other.
        skiAreas: feature.properties.skiAreas.map(
          (skiArea) => skiArea.properties.activities,
        ),
      };
    }),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Downhill Run",
        "skiAreas": [
          [
            "downhill",
          ],
        ],
      },
      {
        "id": "4",
        "name": "Nordic run",
        "skiAreas": [
          [
            "nordic",
          ],
        ],
      },
    ]
  `);
});

it("clusters ski areas", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        name: "Rabenkopflift Oberau",
        status: Status.Operating,
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "13666" }],
        geometry: {
          type: "Point",
          coordinates: [11.122066084534, 47.557111836837],
        },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Skilift Oberau",
        liftType: LiftType.TBar,
        status: Status.Operating,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1223444, 47.5572422],
            [11.1164297, 47.5581563],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Oberauer Skiabfahrt",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Skilift Oberau",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Oberauer Skiabfahrt",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "1",
        "name": "Rabenkopflift Oberau",
      },
    ]
  `);
});

it("clusters ski area activities independently", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill, SkiAreaActivity.Nordic],
        geometry: { type: "Point", coordinates: [0, 0] },
      }),
    ],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        name: "Downhill run part of ski area",
        uses: [RunUse.Downhill],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Nordic run part of ski area",
        uses: [RunUse.Nordic],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [-1, -1],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Nordic run not part of ski area",
        uses: [RunUse.Nordic],
        geometry: {
          type: "LineString",
          coordinates: [
            [1, 1],
            [2, 2],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Downhill run part of ski area",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "3",
        "name": "Nordic run part of ski area",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "4",
        "name": "Nordic run not part of ski area",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
    ]
  `);
});

it("generates a downhill ski area but does not include backcountry runs when clustering from a mixed use run", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "1",
        name: "Lift",
        liftType: LiftType.ChairLift,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Downhill Run & Backcountry Route",
        uses: [RunUse.Downhill, RunUse.Skitour],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Backcountry Route",
        uses: [RunUse.Skitour],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0, 1],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Downhill Run & Backcountry Route",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
      {
        "id": "4",
        "name": "Backcountry Route",
        "skiAreas": [],
      },
    ]
  `);
});

it("generates elevation statistics for run & lift based on lift served skiable vertical", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Skilift Oberau",
        liftType: LiftType.TBar,
        status: Status.Operating,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1223444, 47.5572422, 100],
            [11.1164297, 47.5581563, 200],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Downhill Run",
        uses: [RunUse.Downhill],
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1220444, 47.5572422, 150],
            [11.1160297, 47.5581563, 250],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeatureWithStatistics,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "mock-UUID-0",
        "name": null,
        "statistics": {
          "lifts": {
            "byType": {
              "t-bar": {
                "combinedElevationChange": 100,
                "count": 1,
                "lengthInKm": 0.4553273553617682,
                "maxElevation": 200,
                "minElevation": 100,
              },
            },
            "maxElevation": 200,
            "minElevation": 100,
          },
          "maxElevation": 200,
          "minElevation": 150,
          "runs": {
            "byActivity": {
              "downhill": {
                "byDifficulty": {
                  "other": {
                    "combinedElevationChange": 100,
                    "count": 1,
                    "lengthInKm": 0.46264499967407724,
                    "maxElevation": 250,
                    "minElevation": 150,
                    "snowfarmingLengthInKm": 0,
                    "snowmakingLengthInKm": 0,
                  },
                },
              },
            },
            "maxElevation": 250,
            "minElevation": 150,
          },
        },
      },
    ]
  `);
});

it("generates statistics for run with backcountry grooming with site membership", async () => {
  const paths = TestHelpers.getFilePaths();
  const skiAreaSite = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  TestHelpers.mockFeatureFiles(
    [skiAreaSite],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Downhill Run",
        uses: [RunUse.Downhill],
        grooming: RunGrooming.Backcountry,
        skiAreas: [skiAreaSite],
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1220444, 47.5572422, 150],
            [11.1160297, 47.5581563, 250],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeatureWithStatistics,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "1",
        "name": "Name",
        "statistics": {
          "lifts": {
            "byType": {},
          },
          "maxElevation": 250,
          "minElevation": 150,
          "runs": {
            "byActivity": {
              "downhill": {
                "byDifficulty": {
                  "other": {
                    "combinedElevationChange": 100,
                    "count": 1,
                    "lengthInKm": 0.46264499967407724,
                    "maxElevation": 250,
                    "minElevation": 150,
                    "snowfarmingLengthInKm": 0,
                    "snowmakingLengthInKm": 0,
                  },
                },
              },
            },
            "maxElevation": 250,
            "minElevation": 150,
          },
        },
      },
    ]
  `);
});

it("allows point & multilinestring lifts to be processed", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Skilift Oberau",
        liftType: LiftType.TBar,
        status: Status.Operating,
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [25.430488, 36.420539900000016, 238.44396972656193],
              [25.4273675, 36.4188913, 18.190246582031193],
            ],
            [
              [25.427413799999993, 36.4188392, 15.1902456283569],
              [25.430537199999993, 36.4204801, 237.44396972656193],
            ],
          ],
        },
      }),
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Gondola",
        liftType: LiftType.Gondola,
        geometry: {
          type: "LineString",
          coordinates: [
            [12.2447153, 47.5270405, 719.0122680664059],
            [12.2547153, 47.5370405, 819.0122680664059],
          ],
        },
      }),
    ],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Skilift Oberau",
        "skiAreas": [],
      },
      {
        "id": "3",
        "name": "Gondola",
        "skiAreas": [],
      },
    ]
  `);
});

it("does not generate ski area for lone snow park", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "1",
        name: "Terrain Park",
        uses: [RunUse.SnowPark],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(TestHelpers.fileContents(paths.output.skiAreas))
    .toMatchInlineSnapshot(`
    {
      "features": [],
      "type": "FeatureCollection",
    }
  `);
});

it("generates ski area which includes the snow park", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Lift",
        liftType: LiftType.ChairLift,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1223444, 47.5572422],
            [11.1164297, 47.5581563],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "1",
        name: "Run",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1223444, 47.5572422],
            [11.1164297, 47.5581563],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "2",
        name: "Terrain Park",
        uses: [RunUse.SnowPark],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "1",
        "name": "Run",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
      {
        "id": "2",
        "name": "Terrain Park",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
    ]
  `);
});

it("generates ski area which includes the patrolled ungroomed run", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        liftType: LiftType.ChairLift,
        name: "Chairlift",
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1164229, 47.558125],
            [11.1163655, 47.5579742],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "1",
        name: "Run",
        uses: [RunUse.Downhill],
        patrolled: true,
        grooming: RunGrooming.Backcountry,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "1",
        "name": "Run",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
    ]
  `);
});

it("does not generate ski area for ungroomed run", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "1",
        name: "Run",
        uses: [RunUse.Downhill],
        grooming: RunGrooming.Backcountry,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(TestHelpers.fileContents(paths.output.skiAreas))
    .toMatchInlineSnapshot(`
    {
      "features": [],
      "type": "FeatureCollection",
    }
  `);
});

it("associates lifts and runs with polygon openstreetmap ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        name: "Rabenkopflift Oberau",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "13666" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11, 47],
              [12, 47],
              [12, 48],
              [11, 48],
              [11, 47],
            ],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Skilift Oberau",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [11.1223444, 47.5572422],
            [11.1164297, 47.5581563],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Oberauer Skiabfahrt",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5576413],
              [11.1164229, 47.558125],
            ],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Skilift Oberau",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Oberauer Skiabfahrt",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);
});

// https://github.com/russellporter/openskimap.org/issues/138
it("associates backcountry run fully inside polygon openstreetmap ski area unless patrolled=no", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        name: "Ski Area",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [0.02, 0],
              [0.02, 0.02],
              [0, 0.02],
              [0, 0],
            ],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Lift",
        liftType: LiftType.ChairLift,
        geometry: {
          type: "LineString",
          coordinates: [
            [0.005, 0.005],
            [0.005, 0.015],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Expert run",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EXPERT,
        grooming: RunGrooming.Backcountry,
        geometry: {
          type: "LineString",
          coordinates: [
            [0.007, 0.015],
            [0.007, 0.005],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Unpatrolled run",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EXPERT,
        grooming: RunGrooming.Backcountry,
        patrolled: false,
        geometry: {
          type: "LineString",
          coordinates: [
            [0.008, 0.015],
            [0.008, 0.005],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "5",
        name: "Run leaving the ski area",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EXPERT,
        grooming: RunGrooming.Backcountry,
        geometry: {
          type: "LineString",
          coordinates: [
            [0.009, 0.015],
            [0.03, 0.015],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Expert run",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "4",
        "name": "Unpatrolled run",
        "skiAreas": [],
      },
      {
        "id": "5",
        "name": "Run leaving the ski area",
        "skiAreas": [],
      },
    ]
  `);
});

it("uses the strongest partial overlap for unclaimed terrain without extending proximity searches", async () => {
  const paths = TestHelpers.getFilePaths();
  const boundary = (
    west: number,
    east: number,
    south: number,
    north: number,
  ): GeoJSON.Polygon => ({
    type: "Polygon",
    coordinates: [
      [
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
      ],
    ],
  });
  const skiArea = (id: string, west: number, east: number) =>
    TestHelpers.mockSkiAreaFeature({
      id,
      sources: [{ type: SourceType.OPENSTREETMAP, id }],
      geometry: boundary(west, east, 0, 0.02),
    });
  const lift = (id: string, west: number, east: number, lat: number) =>
    TestHelpers.mockLiftFeature({
      id,
      name: id,
      liftType: LiftType.ChairLift,
      geometry: {
        type: "LineString",
        coordinates: [
          [west, lat],
          [east, lat],
        ],
      },
    });
  const site = TestHelpers.mockSkiAreaSiteFeature({
    id: "site",
    osmID: 1,
    sources: [{ type: SourceType.OPENSTREETMAP, id: "relation/1" }],
    activities: [],
  });
  TestHelpers.mockFeatureFiles(
    [skiArea("west", 0, 0.04), skiArea("east", 0.01, 0.05), site],
    [
      lift("west-anchor", 0.003, 0.005, 0.003),
      lift("east-anchor", 0.046, 0.048, 0.003),
      lift("partial-lift", 0.006, 0.052, 0.01),
      lift("beyond-partial-lift", 0.053, 0.054, 0.01),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "partial-area",
        geometry: boundary(0.006, 0.052, 0.012, 0.013),
      }),
      TestHelpers.mockRunFeature({
        id: "fully-covered",
        geometry: boundary(0.006, 0.039, 0.017, 0.018),
      }),
      TestHelpers.mockRunFeature({
        id: "explicit-site-member",
        geometry: boundary(0.006, 0.052, 0.015, 0.016),
        skiAreas: [site],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const lifts = TestHelpers.fileContents(paths.output.lifts).features.map(
    simplifiedLiftFeature,
  );
  expect(lifts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "partial-lift", skiAreas: ["east"] }),
      expect.objectContaining({ id: "beyond-partial-lift", skiAreas: [] }),
    ]),
  );
  const runs = TestHelpers.fileContents(paths.output.runs).features.map(
    simplifiedRunFeature,
  );
  expect(runs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "partial-area", skiAreas: ["east"] }),
      expect.objectContaining({ id: "fully-covered", skiAreas: ["west"] }),
      expect.objectContaining({
        id: "explicit-site-member",
        skiAreas: ["site"],
      }),
    ]),
  );
});

it("associates lifts and runs adjacent to polygon openstreetmap ski area when no other polygon contains them", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        name: "Ski Area",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "13666" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0.0001],
              [0.0001, 0.0001],
              [0.0001, 0.0002],
              [0, 0.0002],
              [0, 0.0001],
            ],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "3",
        name: "Run",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "LineString",
          coordinates: [
            [1, 0],
            [1, 1],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Run",
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.0001],
            [0.0001, 0.0002],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Lift",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Run",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "4",
        "name": "Run",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);
});

it("associates lifts correctly to adjacent ski areas based on their polygons", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "2" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [-1, 0],
              [-1, -1],
              [0, -1],
              [0, 0],
            ],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Ski Area 1: Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0.0001, 0.0001],
            [1, 0.0001],
          ],
        },
      }),
      TestHelpers.mockLiftFeature({
        id: "4",
        name: "Ski Area 2: Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [-0.0001, -0.0001],
            [-1, -0.0001],
          ],
        },
      }),
    ],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Ski Area 1: Lift",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "4",
        "name": "Ski Area 2: Lift",
        "skiAreas": [
          "2",
        ],
      },
    ]
  `);
});

it("merges Skimap.org ski area with OpenStreetMap ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: { type: "Point", coordinates: [0, 0] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
        geometry: { type: "Point", coordinates: [1, 0] },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
      }),
    ],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeatureWithSources,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "1",
        "name": "Name",
        "sources": [
          {
            "id": "1",
            "type": "openstreetmap",
          },
          {
            "id": "2",
            "type": "skimap.org",
          },
        ],
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "3",
        "name": "Lift",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);
});

it("merges Skimap.org ski area into adjacent OpenStreetMap ski areas", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "2" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [1, 1],
              [2, 1],
              [2, 2],
              [1, 2],
              [1, 1],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "3",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "3" }],
        geometry: { type: "Point", coordinates: [1, 1] },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "5",
        name: "Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0.99999],
          ],
        },
      }),
      TestHelpers.mockLiftFeature({
        id: "6",
        name: "Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [1, 1.00001],
            [2, 1],
          ],
        },
      }),
    ],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas)
      .features.map(simplifiedSkiAreaFeatureWithSources)
      .sort(orderedByID),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "1",
        "name": "Name",
        "sources": [
          {
            "id": "1",
            "type": "openstreetmap",
          },
          {
            "id": "3",
            "type": "skimap.org",
          },
        ],
      },
      {
        "activities": [
          "downhill",
        ],
        "id": "2",
        "name": "Name",
        "sources": [
          {
            "id": "2",
            "type": "openstreetmap",
          },
          {
            "id": "3",
            "type": "skimap.org",
          },
        ],
      },
    ]
  `);
});

it("merges Skimap.org ski area without activities with OpenStreetMap ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: { type: "Point", coordinates: [0, 0] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
        geometry: { type: "Point", coordinates: [1, 0] },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
      }),
    ],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeatureWithSources,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [],
        "id": "1",
        "name": "Name",
        "sources": [
          {
            "id": "1",
            "type": "openstreetmap",
          },
          {
            "id": "2",
            "type": "skimap.org",
          },
        ],
      },
    ]
  `);
});

it("prefers OSM sourced websites when merging Skimap.org ski area with OpenStreetMap ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        websites: ["https://openstreetmap.org"],
        geometry: { type: "Point", coordinates: [0, 0] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
        websites: ["https://skimap.org"],
        geometry: { type: "Point", coordinates: [0, 0] },
      }),
    ],
    [],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      (feature: SkiAreaFeature) => feature.properties.websites,
    ),
  ).toMatchInlineSnapshot(`
[
  [
    "https://openstreetmap.org",
  ],
]
`);
});

it("merges Skimap.org areas by OSM geometry without nearby objects", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [0.01, 0],
              [0.01, 0.01],
              [0, 0.01],
              [0, 0],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
        geometry: { type: "Point", coordinates: [0.005, 0.005] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "3",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "3" }],
        geometry: { type: "Point", coordinates: [0.0115, 0.005] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "4",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "4" }],
        geometry: { type: "Point", coordinates: [0.013, 0.005] },
      }),
      TestHelpers.mockSkiAreaSiteFeature({
        id: "5",
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "relation/5" }],
        osmID: 5,
      }),
    ],
    [],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  // Points inside or within 250 m of the polygon merge; the farther point stays separate.
  expect(
    TestHelpers.fileContents(paths.output.skiAreas)
      .features.map(simplifiedSkiAreaFeatureWithSources)
      .sort(orderedByID),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "1",
        "name": "Name",
        "sources": [
          {
            "id": "1",
            "type": "openstreetmap",
          },
          {
            "id": "2",
            "type": "skimap.org",
          },
          {
            "id": "3",
            "type": "skimap.org",
          },
        ],
      },
      {
        "activities": [
          "downhill",
        ],
        "id": "4",
        "name": "Name",
        "sources": [
          {
            "id": "4",
            "type": "skimap.org",
          },
        ],
      },
    ]
  `);
});

it("merges Skimap.org ski area with a site based ski area consisting of only proposed lifts", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    status: Status.Proposed,
    sources: [{ type: SourceType.OPENSTREETMAP, id: "relation/1" }],
  });
  TestHelpers.mockFeatureFiles(
    [
      siteSkiArea,
      // Near the base of one lift, but far away from the centre of the site.
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        status: Status.Proposed,
        sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
        geometry: { type: "Point", coordinates: [0.001, 0] },
      }),
    ],
    [
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Village Lift",
        liftType: LiftType.Gondola,
        status: Status.Proposed,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0, 0.05],
          ],
        },
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockLiftFeature({
        id: "4",
        name: "Glacier Lift",
        liftType: LiftType.ChairLift,
        status: Status.Proposed,
        geometry: {
          type: "LineString",
          coordinates: [
            [0.05, 0.05],
            [0.1, 0.1],
          ],
        },
        skiAreas: [siteSkiArea],
      }),
    ],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreas: SkiAreaFeature[] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;
  expect(skiAreas.map(simplifiedSkiAreaFeatureWithSources)).toEqual([
    {
      id: "1",
      name: "Name",
      activities: [SkiAreaActivity.Downhill],
      sources: [
        { type: SourceType.OPENSTREETMAP, id: "relation/1" },
        { type: SourceType.SKIMAP_ORG, id: "2" },
      ],
    },
  ]);
  // The ski area is itself proposed, so its proposed lifts describe it.
  expect(skiAreas[0].properties.statistics?.lifts.byType).toMatchObject({
    [LiftType.Gondola]: { count: 1 },
    [LiftType.ChairLift]: { count: 1 },
  });
});

it("associates a non-operating lift with nearby ski areas without counting it or clustering through it", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "1",
        name: "South Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0, 0.01],
          ],
        },
      }),
      // Connects the two clusters, which are otherwise several kilometers apart.
      TestHelpers.mockLiftFeature({
        id: "2",
        name: "Abandoned Interconnect",
        liftType: LiftType.Gondola,
        status: Status.Abandoned,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.01],
            [0, 0.05],
          ],
        },
      }),
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "North Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.05],
            [0, 0.06],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "4",
        name: "South Run",
        uses: [RunUse.Downhill],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.01],
            [0, 0],
          ],
        },
      }),
      TestHelpers.mockRunFeature({
        id: "5",
        name: "North Run",
        uses: [RunUse.Downhill],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.06],
            [0, 0.05],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreas: SkiAreaFeature[] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;
  expect(skiAreas).toHaveLength(2);
  skiAreas.forEach((skiArea) => {
    expect(skiArea.properties.statistics?.lifts.byType).toEqual({
      [LiftType.TBar]: expect.objectContaining({ count: 1 }),
    });
  });

  const runs = TestHelpers.fileContents(paths.output.runs)
    .features.map(simplifiedRunFeature)
    .sort(orderedByID);
  expect(runs[0].skiAreas).toHaveLength(1);
  expect(runs[1].skiAreas).toHaveLength(1);
  expect(runs[0].skiAreas).not.toEqual(runs[1].skiAreas);

  const lifts = TestHelpers.fileContents(paths.output.lifts)
    .features.map(simplifiedLiftFeature)
    .sort(orderedByID);
  expect(lifts[0].skiAreas).toEqual(runs[0].skiAreas);
  expect(lifts[1].skiAreas.sort()).toEqual(
    [...runs[0].skiAreas, ...runs[1].skiAreas].sort(),
  );
  expect(lifts[2].skiAreas).toEqual(runs[1].skiAreas);
});

it("does not generate ski area for downhill run with only a non-operating lift", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "1",
        name: "Abandoned Lift",
        liftType: LiftType.TBar,
        status: Status.Abandoned,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [0, 0.01],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        name: "Run",
        uses: [RunUse.Downhill],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.01],
            [0, 0],
          ],
        },
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(TestHelpers.fileContents(paths.output.skiAreas).features).toEqual([]);
  expect(
    TestHelpers.fileContents(paths.output.lifts).features.map(
      simplifiedLiftFeature,
    ),
  ).toEqual([{ id: "1", name: "Abandoned Lift", skiAreas: [] }]);
});

it("merges OSM ski area containing multiple Skimap.org ski areas when it has objects inside it", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
        geometry: { type: "Point", coordinates: [0.25, 0.25] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "3",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "3" }],
        geometry: { type: "Point", coordinates: [0.75, 0.75] },
      }),
    ],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "4",
        name: "Run",
        geometry: {
          type: "LineString",
          coordinates: [
            [0.1, 0.1],
            [0.9, 0.9],
          ],
        },
        uses: [RunUse.Downhill],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  // Both Skimap.org areas merge into the OSM area since both are inside its polygon.
  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeatureWithSources,
    ),
  ).toMatchInlineSnapshot(`
[
  {
    "activities": [
      "downhill",
    ],
    "id": "1",
    "name": "Name",
    "sources": [
      {
        "id": "1",
        "type": "openstreetmap",
      },
      {
        "id": "2",
        "type": "skimap.org",
      },
      {
        "id": "3",
        "type": "skimap.org",
      },
    ],
  },
]
`);
});

it("merges Skimap.org ski areas into both sub-area and super-area OSM polygons", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [0.5, 0],
              [0.5, 0.5],
              [0, 0.5],
              [0, 0],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "2",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "2" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0.5, 0.5],
              [1, 0.5],
              [1, 1],
              [0.5, 1],
              [0.5, 0.5],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "3",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "3" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "4",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "4" }],
        geometry: { type: "Point", coordinates: [0.25, 0.25] },
      }),
      TestHelpers.mockSkiAreaFeature({
        id: "5",
        activities: [SkiAreaActivity.Downhill],
        sources: [{ type: SourceType.SKIMAP_ORG, id: "5" }],
        geometry: { type: "Point", coordinates: [0.75, 0.75] },
      }),
    ],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "6",
        name: "Run A",
        geometry: {
          type: "LineString",
          coordinates: [
            [0.1, 0.1],
            [0.4, 0.4],
          ],
        },
        uses: [RunUse.Downhill],
      }),
      TestHelpers.mockRunFeature({
        id: "7",
        name: "Run B",
        geometry: {
          type: "LineString",
          coordinates: [
            [0.6, 0.6],
            [0.9, 0.9],
          ],
        },
        uses: [RunUse.Downhill],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  // Sub-OSM-A merges with Skimap.org A, sub-OSM-B merges with Skimap.org B.
  // Super-OSM gets both runs (they're inside its polygon) and both Skimap.org areas
  // find it as a merge target, producing 3 ski areas total.
  expect(
    TestHelpers.fileContents(paths.output.skiAreas)
      .features.map(simplifiedSkiAreaFeatureWithSources)
      .sort(orderedByID),
  ).toMatchInlineSnapshot(`
[
  {
    "activities": [
      "downhill",
    ],
    "id": "1",
    "name": "Name",
    "sources": [
      {
        "id": "1",
        "type": "openstreetmap",
      },
      {
        "id": "4",
        "type": "skimap.org",
      },
    ],
  },
  {
    "activities": [
      "downhill",
    ],
    "id": "2",
    "name": "Name",
    "sources": [
      {
        "id": "2",
        "type": "openstreetmap",
      },
      {
        "id": "5",
        "type": "skimap.org",
      },
    ],
  },
  {
    "activities": [
      "downhill",
    ],
    "id": "3",
    "name": "Name",
    "sources": [
      {
        "id": "3",
        "type": "openstreetmap",
      },
      {
        "id": "4",
        "type": "skimap.org",
      },
      {
        "id": "5",
        "type": "skimap.org",
      },
    ],
  },
]
`);
});

it("adds activities to OpenStreetMap ski areas based on the associated runs", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
    ],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        name: "Nordic trail",
        geometry: {
          type: "LineString",
          coordinates: [
            [0.0001, 0.0001],
            [0.9999, 0.0001],
          ],
        },
        uses: [RunUse.Nordic],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "nordic",
        ],
        "id": "1",
        "name": "Name",
      },
    ]
  `);
});

it("removes OpenStreetMap ski area without nearby runs/lifts", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
    ],
    [],
    [],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`[]`);
});

it("uses runs fully contained in the ski area polygon to determine activities when they are not known", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
    ],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [0.5, 0.5],
            [1.5, 1.5],
          ],
        },
        name: "Run extending beyond ski area",
        uses: [RunUse.Nordic],
      }),
      TestHelpers.mockRunFeature({
        id: "3",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run within ski area",
        uses: [RunUse.Downhill],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas)
      .features.map(simplifiedSkiAreaFeature)
      .sort(orderedByID),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "1",
        "name": "Name",
      },
      {
        "activities": [
          "nordic",
        ],
        "id": "mock-UUID-0",
        "name": null,
      },
    ]
  `);
});

it("removes an OpenStreetMap ski area that does not contain any runs/lifts as it might be representing something other than a ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [
      TestHelpers.mockSkiAreaFeature({
        id: "1",
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              [0, 0],
            ],
          ],
        },
      }),
    ],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [1.0001, 1.0001],
            [1.5, 1.5],
          ],
        },
        name: "Run outside the ski area should be associated with a separate, generated ski area",
        uses: [RunUse.Nordic],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "nordic",
        ],
        "id": "mock-UUID-0",
        "name": null,
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Run outside the ski area should be associated with a separate, generated ski area",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
    ]
  `);
});

it("updates geometry, run convention, and activities for a site based ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [1.0001, 1.0001],
            [1.5, 1.5],
          ],
        },
        name: "Run",
        uses: [RunUse.Nordic],
        skiAreas: [siteSkiArea],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreaFeatures: [SkiAreaFeature] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;

  expect(skiAreaFeatures.length).toBe(1);

  const skiAreaFeature = skiAreaFeatures[0];

  expect(skiAreaFeature.properties.activities).toMatchInlineSnapshot(`
    [
      "nordic",
    ]
  `);

  expect(skiAreaFeature.geometry).toMatchInlineSnapshot(`
    {
      "coordinates": [
        1.4993639242219372,
        1.4993640268530994,
      ],
      "type": "Point",
    }
  `);
  expect(skiAreaFeature.properties.runConvention).toMatchInlineSnapshot(
    `"europe"`,
  );
  expect(skiAreaFeature.properties.sources).toMatchInlineSnapshot(`
    [
      {
        "id": "1",
        "type": "openstreetmap",
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.runs).features[0].properties.skiAreas,
  ).toMatchObject([toSkiAreaSummary(skiAreaFeature)]);
});

it("adds nearby unassociated runs of same activity to site based ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [1.0001, 1.0001],
            [1.5, 1.5],
          ],
        },
        name: "Run",
        uses: [RunUse.Nordic],
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "3",
        geometry: {
          type: "LineString",
          coordinates: [
            [2, 2],
            [1.5, 1.5],
          ],
        },
        name: "Run",
        uses: [RunUse.Nordic],
        skiAreas: [],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Run",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "3",
        "name": "Run",
        "skiAreas": [
          "1",
        ],
      },
    ]
  `);
});

it("does not add nearby unassociated runs of different activity to site based ski area", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [1.0001, 1.0001],
            [1.5, 1.5],
          ],
        },
        name: "Run",
        uses: [RunUse.Downhill],
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "3",
        geometry: {
          type: "LineString",
          coordinates: [
            [2, 2],
            [1.5, 1.5],
          ],
        },
        name: "Run",
        uses: [RunUse.Nordic],
        skiAreas: [],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Run",
        "skiAreas": [
          "1",
        ],
      },
      {
        "id": "3",
        "name": "Run",
        "skiAreas": [
          "mock-UUID-0",
        ],
      },
    ]
  `);
});

it("removes site based ski area that doesn't have associated lifts and runs", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  TestHelpers.mockFeatureFiles([siteSkiArea], [], [], paths.intermediate);

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`[]`);
});

it("removes landuse based ski area when there is a site with sufficient overlap", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  const landuseSkiArea = TestHelpers.mockSkiAreaFeature({
    sources: [{ type: SourceType.OPENSTREETMAP, id: "2" }],
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          [0, 0],
        ],
      ],
    },
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea, landuseSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run",
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "3",
        geometry: {
          type: "LineString",
          coordinates: [
            [1, 0],
            [1, 1],
          ],
        },
        name: "Run",
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        geometry: {
          type: "LineString",
          coordinates: [
            [1, 0],
            [1, 1],
          ],
        },
        name: "Run",
        // This run is not assigned to the site, but given there are enough nearby ski runs in the site,
        // the landuse based ski area should be removed.
        skiAreas: [],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreaFeatures: [SkiAreaFeature] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;

  expect(skiAreaFeatures.length).toBe(1);

  const skiAreaFeature = skiAreaFeatures[0];
  expect(skiAreaFeature.geometry).toMatchInlineSnapshot(`
    {
      "coordinates": [
        0.9995977536044848,
        0.9991956218569416,
      ],
      "type": "Point",
    }
  `);
  expect(skiAreaFeature.properties.sources).toMatchInlineSnapshot(`
    [
      {
        "id": "1",
        "type": "openstreetmap",
      },
    ]
  `);

  expect(
    TestHelpers.fileContents(paths.output.runs).features[0].properties.skiAreas,
  ).toMatchObject([toSkiAreaSummary(skiAreaFeature)]);
});

it("keeps landuse based ski area when there is a site with insufficient overlap", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    osmID: 1,
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
  });
  const landuseSkiArea = TestHelpers.mockSkiAreaFeature({
    sources: [{ type: SourceType.OPENSTREETMAP, id: "2" }],
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          [0, 0],
        ],
      ],
    },
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea, landuseSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run",
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "3",
        geometry: {
          type: "LineString",
          coordinates: [
            [1, 0],
            [1, 1],
          ],
        },
        name: "Run",
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "4",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run",
        skiAreas: [],
      }),
      TestHelpers.mockRunFeature({
        id: "5",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 1],
            [1, 0],
          ],
        },
        name: "Run",
        skiAreas: [],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreaFeatures: [SkiAreaFeature] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;

  expect(skiAreaFeatures.length).toBe(2);

  const runFeatures: [RunFeature] = TestHelpers.fileContents(
    paths.output.runs,
  ).features.map(simplifiedRunFeature);

  expect(runFeatures).toMatchInlineSnapshot(`
    [
      {
        "id": "2",
        "name": "Run",
        "skiAreas": [
          "1",
          "ID",
        ],
      },
      {
        "id": "3",
        "name": "Run",
        "skiAreas": [
          "1",
          "ID",
        ],
      },
      {
        "id": "4",
        "name": "Run",
        "skiAreas": [
          "ID",
        ],
      },
      {
        "id": "5",
        "name": "Run",
        "skiAreas": [
          "ID",
        ],
      },
    ]
  `);
});

it("keeps an umbrella landuse ski area spanning several sites, while removing the landuse ski areas that duplicate a single site", async () => {
  const paths = TestHelpers.getFilePaths();

  // Three neighbouring sub-areas, each mapped both as a site=piste relation and as a
  // landuse=winter_sports polygon, plus an umbrella landuse polygon covering all of
  // them. Each site accounts for only a third of the umbrella's runs, so the umbrella
  // is not a duplicate of any single site and must be kept.
  const subAreas = ["west", "middle", "east"].map((name, index) => {
    const longitude = index * 0.1;
    return {
      site: TestHelpers.mockSkiAreaSiteFeature({
        id: `${name}-site`,
        osmID: index + 1,
        name: `${name} site`,
        activities: [],
        sources: [
          { type: SourceType.OPENSTREETMAP, id: `relation/${index + 1}` },
        ],
      }),
      landuse: TestHelpers.mockSkiAreaFeature({
        id: `${name}-landuse`,
        name: `${name} landuse`,
        activities: [],
        sources: [{ type: SourceType.OPENSTREETMAP, id: `way/${index + 1}` }],
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [longitude - 0.005, -0.005],
              [longitude + 0.015, -0.005],
              [longitude + 0.015, 0.005],
              [longitude - 0.005, 0.005],
              [longitude - 0.005, -0.005],
            ],
          ],
        },
      }),
      longitude: longitude,
      name: name,
    };
  });

  const umbrellaLanduse = TestHelpers.mockSkiAreaFeature({
    id: "umbrella-landuse",
    name: "Umbrella",
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "relation/4" }],
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [-0.01, -0.01],
          [0.22, -0.01],
          [0.22, 0.01],
          [-0.01, 0.01],
          [-0.01, -0.01],
        ],
      ],
    },
  });

  const runs = subAreas.flatMap((subArea) =>
    [0, 0.002].map((latitude, index) =>
      TestHelpers.mockRunFeature({
        id: `${subArea.name}-run-${index + 1}`,
        name: `${subArea.name}-run-${index + 1}`,
        uses: [RunUse.Downhill],
        difficulty: RunDifficulty.EASY,
        skiAreas: [subArea.site],
        geometry: {
          type: "LineString",
          coordinates: [
            [subArea.longitude, latitude],
            [subArea.longitude + 0.01, latitude],
          ],
        },
      }),
    ),
  );

  TestHelpers.mockFeatureFiles(
    [
      ...subAreas.map((subArea) => subArea.site),
      ...subAreas.map((subArea) => subArea.landuse),
      umbrellaLanduse,
    ],
    [],
    runs,
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  // The three landuse polygons duplicating a single site each are removed, the
  // umbrella polygon spanning all three sites is kept.
  expect(
    TestHelpers.fileContents(paths.output.skiAreas)
      .features.map(simplifiedSkiAreaFeatureWithSources)
      .sort((left: { name: string }, right: { name: string }) =>
        left.name.localeCompare(right.name),
      ),
  ).toMatchInlineSnapshot(`
[
  {
    "activities": [
      "downhill",
    ],
    "id": "east-site",
    "name": "east site",
    "sources": [
      {
        "id": "relation/3",
        "type": "openstreetmap",
      },
    ],
  },
  {
    "activities": [
      "downhill",
    ],
    "id": "middle-site",
    "name": "middle site",
    "sources": [
      {
        "id": "relation/2",
        "type": "openstreetmap",
      },
    ],
  },
  {
    "activities": [
      "downhill",
    ],
    "id": "umbrella-landuse",
    "name": "Umbrella",
    "sources": [
      {
        "id": "relation/4",
        "type": "openstreetmap",
      },
    ],
  },
  {
    "activities": [
      "downhill",
    ],
    "id": "west-site",
    "name": "west site",
    "sources": [
      {
        "id": "relation/1",
        "type": "openstreetmap",
      },
    ],
  },
]
`);

  // Runs belong to both their own site and the umbrella ski area.
  expect(
    TestHelpers.fileContents(paths.output.runs)
      .features.map(simplifiedRunFeature)
      .sort((left: { id: string }, right: { id: string }) =>
        left.id.localeCompare(right.id),
      ),
  ).toMatchInlineSnapshot(`
[
  {
    "id": "east-run-1",
    "name": "east-run-1",
    "skiAreas": [
      "east-site",
      "umbrella-landuse",
    ],
  },
  {
    "id": "east-run-2",
    "name": "east-run-2",
    "skiAreas": [
      "east-site",
      "umbrella-landuse",
    ],
  },
  {
    "id": "middle-run-1",
    "name": "middle-run-1",
    "skiAreas": [
      "middle-site",
      "umbrella-landuse",
    ],
  },
  {
    "id": "middle-run-2",
    "name": "middle-run-2",
    "skiAreas": [
      "middle-site",
      "umbrella-landuse",
    ],
  },
  {
    "id": "west-run-1",
    "name": "west-run-1",
    "skiAreas": [
      "umbrella-landuse",
      "west-site",
    ],
  },
  {
    "id": "west-run-2",
    "name": "west-run-2",
    "skiAreas": [
      "umbrella-landuse",
      "west-site",
    ],
  },
]
`);
});

it("keeps site=piste ski area with only backcountry runs", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
    osmID: 1,
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run",
        uses: [RunUse.Downhill],
        grooming: RunGrooming.Backcountry,
        skiAreas: [siteSkiArea],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreaFeatures: [SkiAreaFeature] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;
  expect(skiAreaFeatures.length).toBe(1);
  // Ideally we'd have a separate activity "Backcountry". It's a bit ambiguous though. Maybe it could be based on if a downhill ski area has lifts.
  expect(skiAreaFeatures[0].properties.activities).toEqual([
    SkiAreaActivity.Downhill,
  ]);
});

// Keep limited support for other kinds of winter sports areas when explicitly defined with site=piste ski area.
it("keeps site=piste ski area with only non-skiing activities", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
    osmID: 1,
  });
  TestHelpers.mockFeatureFiles(
    [siteSkiArea],
    [],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run",
        uses: [RunUse.Sled],
        skiAreas: [siteSkiArea],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  const skiAreaFeatures: [SkiAreaFeature] = TestHelpers.fileContents(
    paths.output.skiAreas,
  ).features;
  expect(skiAreaFeatures.length).toBe(1);
  expect(skiAreaFeatures[0].properties.activities).toEqual([]);
});

function orderedByID(left: { id: string }, right: { id: string }): number {
  return left.id.localeCompare(right.id);
}

it("extends site=piste ski area with nearby runs", async () => {
  const paths = TestHelpers.getFilePaths();
  const siteSkiArea = TestHelpers.mockSkiAreaSiteFeature({
    id: "1",
    activities: [],
    sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
    osmID: 1,
  });

  TestHelpers.mockFeatureFiles(
    [siteSkiArea],
    [
      TestHelpers.mockLiftFeature({
        id: "3",
        name: "Lift",
        liftType: LiftType.TBar,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
        skiAreas: [siteSkiArea],
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "4",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
        name: "Run",
        uses: [RunUse.Downhill],
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "5",
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0.1],
            [0.9, 0.9],
          ],
        },
        name: "Run",
        uses: [RunUse.Downhill],
        skiAreas: [siteSkiArea],
      }),
      TestHelpers.mockRunFeature({
        id: "6",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [1, 0],
              [2, 0],
              [2, 1],
              [1, 1],
              [1, 0],
            ],
          ],
        },
        name: "Unassigned Run",
        uses: [RunUse.Downhill],
        skiAreas: [],
      }),
    ],
    paths.intermediate,
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.runs).features.map(
      simplifiedRunFeature,
    ),
  ).toMatchInlineSnapshot(`
[
  {
    "id": "4",
    "name": "Run",
    "skiAreas": [
      "1",
    ],
  },
  {
    "id": "5",
    "name": "Run",
    "skiAreas": [
      "1",
    ],
  },
  {
    "id": "6",
    "name": "Unassigned Run",
    "skiAreas": [
      "1",
    ],
  },
]
`);
});

it("associates spots to ski areas but spots alone do not create ski areas", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles(
    [],
    [
      TestHelpers.mockLiftFeature({
        id: "1",
        name: "Lift",
        liftType: LiftType.ChairLift,
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 0],
          ],
        },
      }),
    ],
    [
      TestHelpers.mockRunFeature({
        id: "2",
        name: "Run",
        uses: [RunUse.Downhill],
        geometry: {
          type: "LineString",
          coordinates: [
            [0, 0],
            [1, 1],
          ],
        },
      }),
    ],
    paths.intermediate,
    [
      TestHelpers.mockSpotFeature({
        id: "3",
        spotType: SpotType.LiftStation,
        name: "Base Station",
        geometry: {
          type: "Point",
          coordinates: [0, 0],
        },
      }),
      TestHelpers.mockSpotFeature({
        id: "4",
        spotType: SpotType.Crossing,
        geometry: {
          type: "Point",
          coordinates: [0.5, 0.5],
        },
      }),
    ],
  );

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.spots).features.map(
      simplifiedSpotFeature,
    ),
  ).toMatchInlineSnapshot(`
[
  {
    "id": "3",
    "skiAreas": [
      "mock-UUID-0",
    ],
    "spotType": "lift_station",
  },
  {
    "id": "4",
    "skiAreas": [
      "mock-UUID-0",
    ],
    "spotType": "crossing",
  },
]
`);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`
    [
      {
        "activities": [
          "downhill",
        ],
        "id": "mock-UUID-0",
        "name": null,
      },
    ]
  `);
});

it("does not create ski area for spots alone without runs or lifts", async () => {
  const paths = TestHelpers.getFilePaths();
  TestHelpers.mockFeatureFiles([], [], [], paths.intermediate, [
    TestHelpers.mockSpotFeature({
      id: "1",
      spotType: SpotType.LiftStation,
      name: "Isolated Station",
      geometry: {
        type: "Point",
        coordinates: [0, 0],
      },
    }),
    TestHelpers.mockSpotFeature({
      id: "2",
      spotType: SpotType.Halfpipe,
      geometry: {
        type: "Point",
        coordinates: [1, 1],
      },
    }),
  ]);

  await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

  expect(
    TestHelpers.fileContents(paths.output.spots).features.map(
      simplifiedSpotFeature,
    ),
  ).toMatchInlineSnapshot(`
[
  {
    "id": "2",
    "skiAreas": [],
    "spotType": "halfpipe",
  },
]
`);

  expect(
    TestHelpers.fileContents(paths.output.skiAreas).features.map(
      simplifiedSkiAreaFeature,
    ),
  ).toMatchInlineSnapshot(`[]`);
});

describe("Lift Station Association", () => {
  it("associates lift stations with nearby lifts and snaps position to lift line", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Gondola",
          liftType: LiftType.Gondola,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0, 1000],
              [1, 1, 1500],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "station-1",
          spotType: SpotType.LiftStation,
          name: "Base Station",
          geometry: {
            type: "Point",
            coordinates: [0.01, 0.01, 1050], // Near bottom, should snap to lift line
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const spots = TestHelpers.fileContents(paths.output.spots).features;
    const station = spots.find((s: any) => s.properties.id === "station-1");

    // Station should be associated with the lift
    expect(station.properties.liftId).toBe("lift-1");

    // Station should be snapped to lift line (not at original coordinates)
    expect(station.geometry.coordinates).not.toEqual([0.01, 0.01, 1050]);

    // Position should be inferred from original elevation
    // Lift range: 1000-1500 (range = 500)
    // Bottom threshold: 1000 + 125 = 1125
    // 1050 <= 1125, so position should be "bottom"
    expect(station.properties.position).toBe("bottom");
  });

  it("infers lift station position from elevation data", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Chairlift",
          liftType: LiftType.ChairLift,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0, 1000], // bottom
              [0.5, 0.5, 1500], // mid
              [1, 1, 2000], // top
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "station-bottom",
          spotType: SpotType.LiftStation,
          name: "Bottom Station",
          geometry: {
            type: "Point",
            coordinates: [0.01, 0.01, 1050], // Bottom 25% of range (1000-2000)
          },
        }),
        TestHelpers.mockSpotFeature({
          id: "station-mid",
          spotType: SpotType.LiftStation,
          name: "Mid Station",
          geometry: {
            type: "Point",
            coordinates: [0.5, 0.5, 1500], // Middle 50%
          },
        }),
        TestHelpers.mockSpotFeature({
          id: "station-top",
          spotType: SpotType.LiftStation,
          name: "Top Station",
          geometry: {
            type: "Point",
            coordinates: [0.99, 0.99, 1950], // Top 25%
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const spots = TestHelpers.fileContents(paths.output.spots).features;

    const bottomStation = spots.find(
      (s: any) => s.properties.id === "station-bottom",
    );
    const midStation = spots.find(
      (s: any) => s.properties.id === "station-mid",
    );
    const topStation = spots.find(
      (s: any) => s.properties.id === "station-top",
    );

    // All stations should be associated with the lift
    expect(bottomStation.properties.liftId).toBe("lift-1");
    expect(midStation.properties.liftId).toBe("lift-1");
    expect(topStation.properties.liftId).toBe("lift-1");

    // Positions should be inferred from elevation data
    // Lift range: 1000-2000 (range = 1000)
    // Bottom threshold: 1000 + 250 = 1250
    // Top threshold: 2000 - 250 = 1750
    expect(bottomStation.properties.position).toBe("bottom"); // 1050 <= 1250
    expect(midStation.properties.position).toBe("mid"); // 1250 < 1500 < 1750
    expect(topStation.properties.position).toBe("top"); // 1950 >= 1750
  });

  it("removes orphaned lift stations without nearby lifts", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Lift",
          liftType: LiftType.TBar,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 0],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "station-nearby",
          spotType: SpotType.LiftStation,
          name: "Nearby Station",
          geometry: {
            type: "Point",
            coordinates: [0.5, 0.0001], // Close to lift (~11m)
          },
        }),
        TestHelpers.mockSpotFeature({
          id: "station-orphaned",
          spotType: SpotType.LiftStation,
          name: "Orphaned Station",
          geometry: {
            type: "Point",
            coordinates: [5, 5], // Far from any lift (material ropeway station)
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const spots = TestHelpers.fileContents(paths.output.spots).features;

    // Nearby station should remain
    const nearbyStation = spots.find(
      (s: any) => s.properties.id === "station-nearby",
    );
    expect(nearbyStation).toBeDefined();
    expect(nearbyStation.properties.liftId).toBe("lift-1");

    // Orphaned station should be removed
    const orphanedStation = spots.find(
      (s: any) => s.properties.id === "station-orphaned",
    );
    expect(orphanedStation).toBeUndefined();
  });

  it("associates station with closest lift when multiple lifts are nearby", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Lift 1",
          liftType: LiftType.ChairLift,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 0],
            ],
          },
        }),
        TestHelpers.mockLiftFeature({
          id: "lift-2",
          name: "Lift 2",
          liftType: LiftType.TBar,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0.02], // Further from station
              [1, 0.02],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "station-1",
          spotType: SpotType.LiftStation,
          name: "Station",
          geometry: {
            type: "Point",
            coordinates: [0.5, 0.0001], // ~11m from lift-1 (within 30m threshold)
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const spots = TestHelpers.fileContents(paths.output.spots).features;
    const station = spots.find((s: any) => s.properties.id === "station-1");

    // Should associate with closest lift (lift-1)
    expect(station.properties.liftId).toBe("lift-1");
  });

  it("associates stations with MultiLineString lifts", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Gondola with multiple segments",
          liftType: LiftType.Gondola,
          geometry: {
            type: "MultiLineString",
            coordinates: [
              [
                [0, 0, 1000],
                [0.5, 0, 1500],
              ],
              [
                [0.5, 0, 1500],
                [1, 0, 2000],
              ],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "station-1",
          spotType: SpotType.LiftStation,
          name: "Mid Station",
          geometry: {
            type: "Point",
            coordinates: [0.5, 0.0001, 1500], // ~11m from lift (within 30m threshold), at mid elevation
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const spots = TestHelpers.fileContents(paths.output.spots).features;
    const station = spots.find((s: any) => s.properties.id === "station-1");

    expect(station.properties.liftId).toBe("lift-1");
    // Lift range: 1000-2000 (range = 1000)
    // Mid thresholds: 1250 < mid < 1750
    // Station at 1500 should be "mid"
    expect(station.properties.position).toBe("mid");
  });

  it("populates lift.stations array with associated stations", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Gondola",
          liftType: LiftType.Gondola,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0, 1000],
              [1, 1, 2000],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "station-1",
          spotType: SpotType.LiftStation,
          name: "Bottom Station",
          geometry: {
            type: "Point",
            coordinates: [0.01, 0.01, 1100], // Bottom station
          },
        }),
        TestHelpers.mockSpotFeature({
          id: "station-2",
          spotType: SpotType.LiftStation,
          name: "Top Station",
          geometry: {
            type: "Point",
            coordinates: [0.99, 0.99, 1900], // Top station
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const lifts = TestHelpers.fileContents(paths.output.lifts).features;
    const lift = lifts.find((l: any) => l.properties.id === "lift-1");

    // Lift should have stations array populated
    expect(lift.properties.stations).toHaveLength(2);

    const stationIds = lift.properties.stations.map(
      (s: any) => s.properties.id,
    );
    expect(stationIds).toContain("station-1");
    expect(stationIds).toContain("station-2");

    // Each station should have liftId pointing back to the lift
    lift.properties.stations.forEach((station: any) => {
      expect(station.properties.liftId).toBe("lift-1");
    });

    // Check that positions are correctly inferred
    const bottomStation = lift.properties.stations.find(
      (s: any) => s.properties.id === "station-1",
    );
    const topStation = lift.properties.stations.find(
      (s: any) => s.properties.id === "station-2",
    );
    expect(bottomStation.properties.position).toBe("bottom");
    expect(topStation.properties.position).toBe("top");
  });

  it("preserves non-lift-station spots", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [],
      [
        TestHelpers.mockLiftFeature({
          id: "lift-1",
          name: "Lift",
          liftType: LiftType.ChairLift,
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 0],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockRunFeature({
          id: "run-1",
          name: "Run",
          uses: [RunUse.Downhill],
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "crossing-1",
          spotType: SpotType.Crossing,
          geometry: {
            type: "Point",
            coordinates: [0.5, 0.5],
          },
        }),
        TestHelpers.mockSpotFeature({
          id: "halfpipe-1",
          spotType: SpotType.Halfpipe,
          geometry: {
            type: "Point",
            coordinates: [0.3, 0.3],
          },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const spots = TestHelpers.fileContents(paths.output.spots).features;

    // Non-lift-station spots should remain unchanged
    const crossing = spots.find((s: any) => s.properties.id === "crossing-1");
    const halfpipe = spots.find((s: any) => s.properties.id === "halfpipe-1");

    expect(crossing).toBeDefined();
    expect(halfpipe).toBeDefined();
    expect(crossing.geometry.coordinates).toEqual([0.5, 0.5]);
    expect(halfpipe.geometry.coordinates[0]).toBeCloseTo(0.3);
    expect(halfpipe.geometry.coordinates[1]).toBeCloseTo(0.3);
  });
});

describe("ski area activity evidence", () => {
  it("does not apply Skimap.org activities when the OSM area has runs", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [
        TestHelpers.mockSkiAreaFeature({
          id: "1",
          activities: [],
          sources: [{ type: SourceType.OPENSTREETMAP, id: "1135735100" }],
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [2, 0],
                [2, 2],
                [0, 2],
                [0, 0],
              ],
            ],
          },
        }),
        // Skimap.org's record for the same place, tagged downhill + nordic.
        TestHelpers.mockSkiAreaFeature({
          id: "2",
          name: "Larch Hills Nordics",
          activities: [SkiAreaActivity.Downhill, SkiAreaActivity.Nordic],
          sources: [{ type: SourceType.SKIMAP_ORG, id: "2270" }],
          geometry: { type: "Point", coordinates: [1, 1] },
        }),
      ],
      [],
      [
        TestHelpers.mockRunFeature({
          id: "3",
          name: "Nordic Trail",
          uses: [RunUse.Nordic],
          geometry: {
            type: "LineString",
            coordinates: [
              [0.1, 0.1],
              [1.9, 1.9],
            ],
          },
        }),
      ],
      paths.intermediate,
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const skiAreas = TestHelpers.fileContents(paths.output.skiAreas).features;
    expect(skiAreas).toHaveLength(1);
    expect(skiAreas[0].properties.activities).toEqual([SkiAreaActivity.Nordic]);
    expect(
      skiAreas[0].properties.sources.map((source: any) => source.type).sort(),
    ).toEqual(["openstreetmap", "skimap.org"]);
  });

  it("does not derive ski area activities from lifts", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [
        TestHelpers.mockSkiAreaFeature({
          id: "1",
          activities: [],
          sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
                [0, 0],
              ],
            ],
          },
        }),
      ],
      [
        TestHelpers.mockLiftFeature({
          id: "2",
          name: "Lift",
          liftType: LiftType.TBar,
          status: Status.Operating,
          geometry: {
            type: "LineString",
            coordinates: [
              [0.1, 0.1],
              [0.9, 0.9],
            ],
          },
        }),
      ],
      [],
      paths.intermediate,
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const skiAreas = TestHelpers.fileContents(paths.output.skiAreas).features;
    expect(skiAreas).toHaveLength(1);
    expect(skiAreas[0].properties.activities).toEqual([]);
  });

  it("does not derive ski area activities from spots", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [
        TestHelpers.mockSkiAreaFeature({
          id: "1",
          activities: [],
          sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
                [0, 0],
              ],
            ],
          },
        }),
      ],
      [],
      [
        TestHelpers.mockRunFeature({
          id: "2",
          name: "Nordic Trail",
          uses: [RunUse.Nordic],
          geometry: {
            type: "LineString",
            coordinates: [
              [0.1, 0.1],
              [0.9, 0.9],
            ],
          },
        }),
      ],
      paths.intermediate,
      [
        TestHelpers.mockSpotFeature({
          id: "3",
          spotType: SpotType.LiftStation,
          name: "Base Station",
          geometry: { type: "Point", coordinates: [0.1, 0.1] },
        }),
        TestHelpers.mockSpotFeature({
          id: "4",
          spotType: SpotType.Crossing,
          geometry: { type: "Point", coordinates: [0.5, 0.5] },
        }),
      ],
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const skiAreas = TestHelpers.fileContents(paths.output.skiAreas).features;
    expect(skiAreas).toHaveLength(1);
    expect(skiAreas[0].properties.activities).toEqual([SkiAreaActivity.Nordic]);
  });

  it("falls back to Skimap.org activities when the OSM area has no runs", async () => {
    const paths = TestHelpers.getFilePaths();
    TestHelpers.mockFeatureFiles(
      [
        TestHelpers.mockSkiAreaFeature({
          id: "1",
          activities: [],
          sources: [{ type: SourceType.OPENSTREETMAP, id: "1" }],
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
                [0, 0],
              ],
            ],
          },
        }),
        TestHelpers.mockSkiAreaFeature({
          id: "2",
          name: "Skimap Area",
          activities: [SkiAreaActivity.Downhill],
          sources: [{ type: SourceType.SKIMAP_ORG, id: "2" }],
          geometry: { type: "Point", coordinates: [0.5, 0.5] },
        }),
      ],
      [
        TestHelpers.mockLiftFeature({
          id: "3",
          name: "Lift",
          liftType: LiftType.TBar,
          status: Status.Operating,
          geometry: {
            type: "LineString",
            coordinates: [
              [0.1, 0.1],
              [0.9, 0.9],
            ],
          },
        }),
      ],
      [],
      paths.intermediate,
    );

    await clusterSkiAreas(paths.intermediate, paths.output, testConfig);

    const skiAreas = TestHelpers.fileContents(paths.output.skiAreas).features;
    expect(skiAreas).toHaveLength(1);
    expect(skiAreas[0].properties.activities).toEqual([
      SkiAreaActivity.Downhill,
    ]);
  });
});
