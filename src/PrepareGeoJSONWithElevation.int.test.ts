import nock from "nock";
import { RunFeature } from "openskidata-format";
import { Config, getPostgresTestConfig } from "./Config.js";
import prepare from "./PrepareGeoJSON.js";
import * as TestHelpers from "./TestHelpers.js";

vi.setConfig({ testTimeout: 60 * 1000 });

// Configure nock to work with fetch/undici
nock.disableNetConnect();

// Create unique database name for each test to ensure isolation
let testConfig: Config;

function mockElevationServer(code: number) {
  nock("http://elevation.example.com")
    .post("/")
    .times(10) // Allow multiple requests but not persistent across tests
    .reply(code, (_uri: string, requestBody: unknown) => {
      if (code === 200) {
        // nock 15 passes the raw request body string instead of parsed JSON
        const coordinates: number[][] =
          typeof requestBody === "string"
            ? JSON.parse(requestBody)
            : (requestBody as number[][]);
        return coordinates.map((_, index) => index);
      } else {
        return "";
      }
    });
}

beforeEach(() => {
  // Create unique config for each test with isolated database
  testConfig = {
    elevationServer: {
      url: "http://elevation.example.com",
      type: "racemap",
      batchSize: 10000,
    },
    bbox: null,
    geocodingServer: null,
    workingDir: TestHelpers.getTempWorkingDir(),
    osmInputDir: null,
    outputDir: TestHelpers.getTempWorkingDir(),
    snowCover: null,
    tiles: null,
    postgresCache: getPostgresTestConfig(),
  };
});

afterEach(() => {
  nock.cleanAll();
});

it("adds elevations to lift geometry", async () => {
  const paths = TestHelpers.getFilePaths();
  mockElevationServer(200);
  TestHelpers.mockInputFiles(
    {
      skiMapSkiAreas: [],
      openStreetMapSkiAreas: [],
      openStreetMapSkiAreaSites: [],
      lifts: [
        {
          type: "Feature",
          id: "way/227407273",
          properties: {
            type: "way",
            id: 227407273,
            tags: {
              aerialway: "t-bar",
              name: "Skilift Oberau",
            },
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [11.1223444, 47.5572422],
              [11.1164297, 47.5581563],
            ],
          },
        },
      ],
      runs: [],
    },
    paths.input,
  );

  await prepare(paths, testConfig);

  expect(TestHelpers.fileContents(paths.output.lifts)).toMatchInlineSnapshot(`
    {
      "features": [
        {
          "geometry": {
            "coordinates": [
              [
                11.1223444,
                47.5572422,
                0,
              ],
              [
                11.1164297,
                47.5581563,
                1,
              ],
            ],
            "type": "LineString",
          },
          "properties": {
            "access": null,
            "bubble": null,
            "capacity": null,
            "description": null,
            "detachable": null,
            "duration": null,
            "heating": null,
            "id": "e8e4058e82dd25aa12b4673471dd754a8b319f5c",
            "liftType": "t-bar",
            "name": "Skilift Oberau",
            "occupancy": null,
            "oneway": null,
            "places": [],
            "ref": null,
            "refFRCAIRN": null,
            "skiAreas": [],
            "sources": [
              {
                "id": "way/227407273",
                "type": "openstreetmap",
              },
            ],
            "stations": [],
            "status": "operating",
            "tunnel": null,
            "type": "lift",
            "viewportHint": {
              "bearing": 312.89672520119086,
              "center": [
                11.11938705,
                47.55769925,
              ],
              "minCameraY": -197.88836713553425,
              "rotatedHeightMeters": 395.7767342711662,
              "rotatedWidthMeters": 227.90440472827592,
            },
            "websites": [],
            "wikidataID": null,
          },
          "type": "Feature",
        },
      ],
      "type": "FeatureCollection",
    }
  `);
});

it("adds elevations to run geometry & elevation profile", async () => {
  const paths = TestHelpers.getFilePaths();
  mockElevationServer(200);

  TestHelpers.mockInputFiles(
    {
      skiMapSkiAreas: [],
      openStreetMapSkiAreas: [],
      openStreetMapSkiAreaSites: [],
      lifts: [],
      runs: [
        {
          type: "Feature",
          id: "way/227407268",
          properties: {
            type: "way",
            id: 227407268,
            tags: {
              name: "Oberauer Skiabfahrt",
              "piste:difficulty": "easy",
              "piste:type": "downhill",
              sport: "skiing",
            },
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [11.1164229, 47.558125],
              [11.1163655, 47.5579742],
              [11.1171866, 47.5556413],
            ],
          },
        },
      ],
    },
    paths.input,
  );

  await prepare(paths, testConfig);

  const feature: RunFeature = TestHelpers.fileContents(paths.output.runs)
    .features[0];

  expect(feature.properties.elevationProfile).toMatchInlineSnapshot(`
    {
      "heights": [
        0,
        3,
        4,
        5,
        6,
        7,
        8,
        9,
        10,
        11,
        12,
        13,
        2,
      ],
      "resolution": 23.661411045848993,
      "targetResolution": 25,
    }
  `);
  expect(feature.geometry).toMatchInlineSnapshot(`
    {
      "coordinates": [
        [
          11.1164229,
          47.558125,
          0,
        ],
        [
          11.1163655,
          47.5579742,
          1,
        ],
        [
          11.1171866,
          47.5556413,
          2,
        ],
      ],
      "type": "LineString",
    }
  `);
});

it("completes without adding elevations when elevation server fails", async () => {
  const paths = TestHelpers.getFilePaths();
  mockElevationServer(500);
  TestHelpers.mockInputFiles(
    {
      skiMapSkiAreas: [],
      openStreetMapSkiAreas: [],
      openStreetMapSkiAreaSites: [],
      lifts: [
        {
          type: "Feature",
          id: "way/227407273",
          properties: {
            type: "way",
            id: 227407273,
            tags: {
              aerialway: "t-bar",
              name: "Skilift Oberau",
            },
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [11.1223444, 47.5572422],
              [11.1164297, 47.5581563],
            ],
          },
        },
      ],
      runs: [],
    },
    paths.input,
  );

  await prepare(paths, testConfig);

  expect(TestHelpers.fileContents(paths.output.lifts)).toMatchInlineSnapshot(`
    {
      "features": [
        {
          "geometry": {
            "coordinates": [
              [
                11.1223444,
                47.5572422,
              ],
              [
                11.1164297,
                47.5581563,
              ],
            ],
            "type": "LineString",
          },
          "properties": {
            "access": null,
            "bubble": null,
            "capacity": null,
            "description": null,
            "detachable": null,
            "duration": null,
            "heating": null,
            "id": "e8e4058e82dd25aa12b4673471dd754a8b319f5c",
            "liftType": "t-bar",
            "name": "Skilift Oberau",
            "occupancy": null,
            "oneway": null,
            "places": [],
            "ref": null,
            "refFRCAIRN": null,
            "skiAreas": [],
            "sources": [
              {
                "id": "way/227407273",
                "type": "openstreetmap",
              },
            ],
            "stations": [],
            "status": "operating",
            "tunnel": null,
            "type": "lift",
            "viewportHint": {
              "bearing": null,
              "center": [
                11.11938705,
                47.55769925,
              ],
              "minCameraY": -50.87880600015609,
              "rotatedHeightMeters": 101.75761200031218,
              "rotatedWidthMeters": 444.3359945090548,
            },
            "websites": [],
            "wikidataID": null,
          },
          "type": "Feature",
        },
      ],
      "type": "FeatureCollection",
    }
  `);
});

it("adds elevations to run polygons", async () => {
  const paths = TestHelpers.getFilePaths();
  mockElevationServer(200);

  TestHelpers.mockInputFiles(
    {
      skiMapSkiAreas: [],
      openStreetMapSkiAreas: [],
      openStreetMapSkiAreaSites: [],
      lifts: [],
      runs: [
        {
          type: "Feature",
          id: "way/227407273",
          properties: {
            type: "way",
            id: 227407268,
            tags: {
              name: "Oberauer Skiabfahrt",
              "piste:difficulty": "easy",
              "piste:type": "downhill",
              sport: "skiing",
            },
          },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [6.544500899999999, 45.3230511],
                [6.543409400000001, 45.323173700000005],
                [6.5502579, 45.3224134],
                [6.550612, 45.3222571],
                [6.544500899999999, 45.3230511],
              ],
            ],
          },
        },
      ],
    },
    paths.input,
  );

  await prepare(paths, testConfig);

  expect(TestHelpers.fileContents(paths.output.runs).features[0].geometry)
    .toMatchInlineSnapshot(`
      {
        "coordinates": [
          [
            [
              6.544500899999999,
              45.3230511,
              0,
            ],
            [
              6.543409400000001,
              45.323173700000005,
              1,
            ],
            [
              6.5502579,
              45.3224134,
              2,
            ],
            [
              6.550612,
              45.3222571,
              3,
            ],
            [
              6.544500899999999,
              45.3230511,
              0,
            ],
          ],
        ],
        "type": "Polygon",
      }
    `);
});
