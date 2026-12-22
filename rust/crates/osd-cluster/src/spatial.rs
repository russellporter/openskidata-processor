//! Spatial predicates over geometries, standing in for the PostGIS calls the clustering
//! stage makes.
//!
//! - **Distance** (`ST_DWithin(geography, geography, metres)`): the minimum distance between
//!   two geometries on the WGS84 spheroid. Computed on a local tangent plane built from the
//!   ellipsoid's meridional and prime-vertical radii of curvature at the pair's latitude,
//!   which at the sub-kilometre ranges used here differs from the true geodesic by far less
//!   than a millimetre -- unlike a spherical approximation, which is off by up to 0.4 % at
//!   mid latitudes (2 m at the 500 m clustering threshold). Polygon interiors count: a point
//!   inside a polygon is at distance zero.
//! - **Planar relations** (`ST_Intersects`, `ST_Covers`, `ST_CoveredBy`): evaluated in
//!   longitude/latitude, as PostGIS `geometry` does, with `geo`'s DE-9IM.
//!
//! Not reproduced: `ST_MakeValid`. Invalid polygons are used as given.

use geo::{Geodesic, GeodesicArea, Intersects, Length, Orient, Relate, orient::Direction};
use geo_types::{
    Coord, Geometry as GeoGeometry, LineString, MultiLineString, MultiPolygon, Point, Polygon,
};
use geos::Geom as _;
use osd_osm::element::{Geometry, Position};

const WGS84_A: f64 = 6_378_137.0;
const WGS84_F: f64 = 1.0 / 298.257_223_563;

/// Metres per degree of latitude and of longitude at `lat_degrees`, on the WGS84 ellipsoid.
fn metres_per_degree(lat_degrees: f64) -> (f64, f64) {
    let e2 = WGS84_F * (2.0 - WGS84_F);
    let phi = lat_degrees.to_radians();
    let s = phi.sin();
    let w = 1.0 - e2 * s * s;
    let meridional = WGS84_A * (1.0 - e2) / (w * w.sqrt());
    let prime_vertical = WGS84_A / w.sqrt();
    let per_degree = std::f64::consts::PI / 180.0;
    (
        prime_vertical * phi.cos() * per_degree,
        meridional * per_degree,
    )
}

/// An axis-aligned box in degrees: `[min_lng, min_lat, max_lng, max_lat]`.
pub type BBox = [f64; 4];

pub fn bbox(geometry: &Geometry) -> BBox {
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for p in crate::turf::positions(geometry) {
        b[0] = b[0].min(p[0]);
        b[1] = b[1].min(p[1]);
        b[2] = b[2].max(p[0]);
        b[3] = b[3].max(p[1]);
    }
    b
}

/// A box grown by `metres` in every direction, with a margin, for index lookups.
pub fn expand(b: BBox, metres: f64) -> BBox {
    let worst_lat = b[1].abs().max(b[3].abs()).min(89.0);
    let (per_lng, per_lat) = metres_per_degree(worst_lat);
    let d_lng = metres * 1.05 / per_lng.max(1.0);
    let d_lat = metres * 1.05 / per_lat;
    [b[0] - d_lng, b[1] - d_lat, b[2] + d_lng, b[3] + d_lat]
}

#[derive(Clone, Copy)]
struct P {
    x: f64,
    y: f64,
}

struct Shape {
    points: Vec<P>,
    segments: Vec<(P, P)>,
    /// Polygons as rings, outer first.
    polygons: Vec<Vec<Vec<P>>>,
}

fn shape(geometry: &Geometry, project: &impl Fn(Position) -> P) -> Shape {
    let line = |l: &[Position]| -> Vec<P> { l.iter().map(|&p| project(p)).collect() };
    let mut shape = Shape {
        points: Vec::new(),
        segments: Vec::new(),
        polygons: Vec::new(),
    };
    let add_line = |shape: &mut Shape, l: Vec<P>| {
        if l.len() == 1 {
            shape.points.push(l[0]);
        }
        for pair in l.windows(2) {
            shape.segments.push((pair[0], pair[1]));
        }
    };
    match geometry {
        Geometry::Point(p) => shape.points.push(project(*p)),
        Geometry::LineString(l) => add_line(&mut shape, line(l)),
        Geometry::MultiLineString(lines) => {
            for l in lines {
                add_line(&mut shape, line(l));
            }
        }
        Geometry::Polygon(rings) => {
            let rings: Vec<Vec<P>> = rings.iter().map(|r| line(r)).collect();
            for ring in &rings {
                add_line(&mut shape, ring.clone());
            }
            shape.polygons.push(rings);
        }
        Geometry::MultiPolygon(polygons) => {
            for rings in polygons {
                let rings: Vec<Vec<P>> = rings.iter().map(|r| line(r)).collect();
                for ring in &rings {
                    add_line(&mut shape, ring.clone());
                }
                shape.polygons.push(rings);
            }
        }
    }
    shape
}

fn point_segment_distance_sq(p: P, a: P, b: P) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let length_sq = dx * dx + dy * dy;
    let t = if length_sq == 0.0 {
        0.0
    } else {
        (((p.x - a.x) * dx + (p.y - a.y) * dy) / length_sq).clamp(0.0, 1.0)
    };
    let cx = a.x + t * dx;
    let cy = a.y + t * dy;
    (p.x - cx).powi(2) + (p.y - cy).powi(2)
}

fn orientation(p: P, q: P, r: P) -> f64 {
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
}

fn segments_cross_or_touch(a1: P, a2: P, b1: P, b2: P) -> bool {
    let d1 = orientation(a1, a2, b1);
    let d2 = orientation(a1, a2, b2);
    let d3 = orientation(b1, b2, a1);
    let d4 = orientation(b1, b2, a2);
    if ((d1 > 0.0 && d2 < 0.0) || (d1 < 0.0 && d2 > 0.0))
        && ((d3 > 0.0 && d4 < 0.0) || (d3 < 0.0 && d4 > 0.0))
    {
        return true;
    }
    let on_segment = |p: P, q: P, r: P| {
        r.x >= p.x.min(q.x) && r.x <= p.x.max(q.x) && r.y >= p.y.min(q.y) && r.y <= p.y.max(q.y)
    };
    (d1 == 0.0 && on_segment(a1, a2, b1))
        || (d2 == 0.0 && on_segment(a1, a2, b2))
        || (d3 == 0.0 && on_segment(b1, b2, a1))
        || (d4 == 0.0 && on_segment(b1, b2, a2))
}

/// Whether `p` is inside or on the boundary of a polygon (even-odd over all rings).
fn in_polygon(p: P, rings: &[Vec<P>]) -> bool {
    let mut inside = false;
    for ring in rings {
        let mut j = ring.len() - 1;
        for i in 0..ring.len() {
            let (a, b) = (ring[i], ring[j]);
            if (a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x {
                inside = !inside;
            }
            j = i;
        }
    }
    inside
}

struct TangentPlane {
    lng0: f64,
    lat0: f64,
    kx: f64,
    ky: f64,
}

impl TangentPlane {
    fn for_bboxes(ba: BBox, bb: BBox) -> Self {
        let lat0 = (ba[1] + ba[3] + bb[1] + bb[3]) / 4.0;
        let lng0 = (ba[0] + ba[2] + bb[0] + bb[2]) / 4.0;
        let (kx, ky) = metres_per_degree(lat0);
        Self { lng0, lat0, kx, ky }
    }

    fn project(&self, p: Position) -> P {
        P {
            x: (p[0] - self.lng0) * self.kx,
            y: (p[1] - self.lat0) * self.ky,
        }
    }

    /// Whether the boxes alone put every point of `ba` more than `metres` from every point of
    /// `bb` on this tangent plane. The threshold is widened by far more than the rounding error
    /// of the exact test, so that a pair at the threshold is always left to that test.
    fn bbox_exceeds(&self, ba: BBox, bb: BBox, metres: f64) -> bool {
        let metres = metres + 1e-6;
        let ax_min = (ba[0] - self.lng0) * self.kx;
        let ax_max = (ba[2] - self.lng0) * self.kx;
        let ay_min = (ba[1] - self.lat0) * self.ky;
        let ay_max = (ba[3] - self.lat0) * self.ky;
        let bx_min = (bb[0] - self.lng0) * self.kx;
        let bx_max = (bb[2] - self.lng0) * self.kx;
        let by_min = (bb[1] - self.lat0) * self.ky;
        let by_max = (bb[3] - self.lat0) * self.ky;
        let dx = (ax_min - bx_max).max(bx_min - ax_max).max(0.0);
        let dy = (ay_min - by_max).max(by_min - ay_max).max(0.0);
        dx > metres || dy > metres || (dx * dx + dy * dy).sqrt() > metres
    }
}

fn any_vertex_in_polygons(s: &Shape, polygons: &[Vec<Vec<P>>]) -> bool {
    for polygon in polygons {
        if s.points.iter().any(|&p| in_polygon(p, polygon))
            || s.segments
                .iter()
                .any(|&(p, q)| in_polygon(p, polygon) || in_polygon(q, polygon))
        {
            return true;
        }
    }
    false
}

/// The minimum distance in metres between two geometries; zero if they intersect.
pub fn distance_m(a: &Geometry, b: &Geometry) -> f64 {
    let (ba, bb) = (bbox(a), bbox(b));
    let plane = TangentPlane::for_bboxes(ba, bb);
    let project = |p: Position| plane.project(p);
    let (sa, sb) = (shape(a, &project), shape(b, &project));

    // Containment: a vertex of one inside a polygon of the other.
    if any_vertex_in_polygons(&sa, &sb.polygons) || any_vertex_in_polygons(&sb, &sa.polygons) {
        return 0.0;
    }

    let mut best = f64::INFINITY;
    for &(a1, a2) in &sa.segments {
        for &(b1, b2) in &sb.segments {
            if segments_cross_or_touch(a1, a2, b1, b2) {
                return 0.0;
            }
            best = best
                .min(point_segment_distance_sq(a1, b1, b2))
                .min(point_segment_distance_sq(a2, b1, b2))
                .min(point_segment_distance_sq(b1, a1, a2))
                .min(point_segment_distance_sq(b2, a1, a2));
        }
    }
    for &p in &sa.points {
        for &(b1, b2) in &sb.segments {
            best = best.min(point_segment_distance_sq(p, b1, b2));
        }
        for &q in &sb.points {
            best = best.min((p.x - q.x).powi(2) + (p.y - q.y).powi(2));
        }
    }
    for &q in &sb.points {
        for &(a1, a2) in &sa.segments {
            best = best.min(point_segment_distance_sq(q, a1, a2));
        }
    }
    best.sqrt()
}

/// `ST_DWithin(geography(a), geography(b), metres)`.
pub fn within_m(a: &Geometry, b: &Geometry, metres: f64) -> bool {
    if metres < 0.0 || metres.is_nan() {
        return false;
    }
    let (ba, bb) = (bbox(a), bbox(b));
    let plane = TangentPlane::for_bboxes(ba, bb);
    if plane.bbox_exceeds(ba, bb, metres) {
        return false;
    }
    let project = |p: Position| plane.project(p);
    let (sa, sb) = (shape(a, &project), shape(b, &project));

    if any_vertex_in_polygons(&sa, &sb.polygons) || any_vertex_in_polygons(&sb, &sa.polygons) {
        return true;
    }

    let threshold_sq = metres * metres;
    let mut best = f64::INFINITY;
    for &(a1, a2) in &sa.segments {
        for &(b1, b2) in &sb.segments {
            if segments_cross_or_touch(a1, a2, b1, b2) {
                return true;
            }
            let d_sq = point_segment_distance_sq(a1, b1, b2)
                .min(point_segment_distance_sq(a2, b1, b2))
                .min(point_segment_distance_sq(b1, a1, a2))
                .min(point_segment_distance_sq(b2, a1, a2));
            if d_sq <= threshold_sq {
                return true;
            }
            best = best.min(d_sq);
        }
    }
    for &p in &sa.points {
        for &(b1, b2) in &sb.segments {
            let d_sq = point_segment_distance_sq(p, b1, b2);
            if d_sq <= threshold_sq {
                return true;
            }
            best = best.min(d_sq);
        }
        for &q in &sb.points {
            let d_sq = (p.x - q.x).powi(2) + (p.y - q.y).powi(2);
            if d_sq <= threshold_sq {
                return true;
            }
            best = best.min(d_sq);
        }
    }
    for &q in &sb.points {
        for &(a1, a2) in &sa.segments {
            let d_sq = point_segment_distance_sq(q, a1, a2);
            if d_sq <= threshold_sq {
                return true;
            }
            best = best.min(d_sq);
        }
    }
    best.sqrt() <= metres
}

/// The area of a polygon on the ellipsoid, in square metres; zero for anything else.
pub fn area_m2(geometry: &Geometry) -> f64 {
    // Ring by ring, so that the winding direction does not matter.
    let ring_area = |ring: &Vec<Position>| {
        Polygon::new(line_string(ring), Vec::new())
            .geodesic_area_signed()
            .abs()
    };
    let polygon_area = |rings: &Vec<Vec<Position>>| {
        let holes: f64 = rings.iter().skip(1).map(ring_area).sum();
        (rings.first().map_or(0.0, ring_area) - holes).max(0.0)
    };
    match geometry {
        Geometry::Polygon(rings) => polygon_area(rings),
        Geometry::MultiPolygon(polygons) => polygons.iter().map(polygon_area).sum(),
        _ => 0.0,
    }
}

// ---------------------------------------------------------------------------------------
// Planar relations
// ---------------------------------------------------------------------------------------

fn coord(p: &Position) -> Coord<f64> {
    Coord { x: p[0], y: p[1] }
}

fn line_string(l: &[Position]) -> LineString<f64> {
    LineString::new(l.iter().map(coord).collect())
}

fn polygon(rings: &[Vec<Position>]) -> Polygon<f64> {
    Polygon::new(
        line_string(&rings[0]),
        rings[1..].iter().map(|r| line_string(r)).collect(),
    )
}

pub fn to_geo(geometry: &Geometry) -> GeoGeometry<f64> {
    match geometry {
        Geometry::Point(p) => GeoGeometry::Point(Point::new(p[0], p[1])),
        Geometry::LineString(l) => GeoGeometry::LineString(line_string(l)),
        Geometry::MultiLineString(lines) => GeoGeometry::MultiLineString(MultiLineString::new(
            lines.iter().map(|l| line_string(l)).collect(),
        )),
        Geometry::Polygon(rings) => GeoGeometry::Polygon(polygon(rings)),
        Geometry::MultiPolygon(polygons) => GeoGeometry::MultiPolygon(MultiPolygon::new(
            polygons.iter().map(|rings| polygon(rings)).collect(),
        )),
    }
}

/// A geometry pre-converted to `geo` so repeated planar predicate checks against the same source
/// geometry convert the source only once.
pub struct PreparedGeometry {
    geo: GeoGeometry<f64>,
}

impl PreparedGeometry {
    pub fn new(geometry: &Geometry) -> Self {
        Self {
            geo: to_geo(geometry),
        }
    }

    /// `ST_Intersects(a, self)`.
    pub fn intersects(&self, a: &Geometry) -> bool {
        to_geo(a).intersects(&self.geo)
    }

    /// `ST_CoveredBy(a, self)`: no point of `a` is outside `self`.
    pub fn covered_by(&self, a: &Geometry) -> bool {
        to_geo(a).relate(&self.geo).is_coveredby()
    }
}

/// `ST_Intersects(a, b)`.
pub fn intersects(a: &Geometry, b: &Geometry) -> bool {
    PreparedGeometry::new(b).intersects(a)
}

/// `ST_CoveredBy(a, b)`: no point of `a` is outside `b`.
pub fn covered_by(a: &Geometry, b: &Geometry) -> bool {
    PreparedGeometry::new(b).covered_by(a)
}

/// `ST_Covers(a, b)`.
pub fn covers(a: &Geometry, b: &Geometry) -> bool {
    covered_by(b, a)
}

fn geos_coord_seq(positions: &[Position]) -> Option<geos::CoordSeq> {
    let mut seq = geos::CoordSeq::new(positions.len() as u32, geos::CoordType::XY).ok()?;
    for (i, p) in positions.iter().enumerate() {
        seq.set_x(i, p[0]).ok()?;
        seq.set_y(i, p[1]).ok()?;
    }
    Some(seq)
}

fn geos_polygon(rings: &[Vec<Position>]) -> Option<geos::Geometry> {
    let exterior = geos::Geometry::create_linear_ring(geos_coord_seq(&rings[0])?).ok()?;
    let mut interiors = Vec::with_capacity(rings.len().saturating_sub(1));
    for ring in &rings[1..] {
        interiors.push(geos::Geometry::create_linear_ring(geos_coord_seq(ring)?).ok()?);
    }
    geos::Geometry::create_polygon(exterior, interiors).ok()
}

fn to_geos(geometry: &Geometry) -> Option<geos::Geometry> {
    let raw = match geometry {
        Geometry::Point(p) => geos::Geometry::create_point(geos_coord_seq(&[*p])?).ok()?,
        Geometry::LineString(l) => geos::Geometry::create_line_string(geos_coord_seq(l)?).ok()?,
        Geometry::MultiLineString(lines) => {
            let parts: Option<Vec<_>> = lines
                .iter()
                .map(|l| geos::Geometry::create_line_string(geos_coord_seq(l)?).ok())
                .collect();
            geos::Geometry::create_multiline_string(parts?).ok()?
        }
        Geometry::Polygon(rings) => geos_polygon(rings)?,
        Geometry::MultiPolygon(polygons) => {
            let parts: Option<Vec<_>> = polygons.iter().map(|r| geos_polygon(r)).collect();
            geos::Geometry::create_multipolygon(parts?).ok()?
        }
    };
    // Match PostGIS `ST_MakeValid(geom, 'method=structure')` on load.
    raw.make_valid().ok().or(Some(raw))
}

fn geos_ring_to_line_string(ring: &impl geos::Geom) -> Option<LineString<f64>> {
    let seq = ring.get_coord_seq().ok()?;
    let n = seq.size().ok()?;
    let mut coords = Vec::with_capacity(n);
    for i in 0..n {
        coords.push(Coord {
            x: seq.get_x(i).ok()?,
            y: seq.get_y(i).ok()?,
        });
    }
    Some(LineString::new(coords))
}

fn collect_geos_lines(g: &impl geos::Geom, out: &mut Vec<LineString<f64>>) {
    match g.geometry_type() {
        Ok(geos::GeometryTypes::LineString | geos::GeometryTypes::LinearRing) => {
            if let Some(ls) = geos_ring_to_line_string(g) {
                out.push(ls);
            }
        }
        Ok(geos::GeometryTypes::MultiLineString | geos::GeometryTypes::GeometryCollection) => {
            if let Ok(n) = g.get_num_geometries() {
                for i in 0..n {
                    if let Ok(part) = g.get_geometry_n(i) {
                        collect_geos_lines(&part, out);
                    }
                }
            }
        }
        _ => {}
    }
}

fn collect_geos_polygons(g: &impl geos::Geom, out: &mut Vec<Polygon<f64>>) {
    match g.geometry_type() {
        Ok(geos::GeometryTypes::Polygon) => {
            if let Ok(ext) = g.get_exterior_ring()
                && let Some(ext_ls) = geos_ring_to_line_string(&ext)
            {
                let mut ints = Vec::new();
                if let Ok(n) = g.get_num_interior_rings() {
                    for i in 0..n {
                        if let Ok(ring) = g.get_interior_ring_n(i)
                            && let Some(ls) = geos_ring_to_line_string(&ring)
                        {
                            ints.push(ls);
                        }
                    }
                }
                out.push(Polygon::new(ext_ls, ints));
            }
        }
        Ok(geos::GeometryTypes::MultiPolygon | geos::GeometryTypes::GeometryCollection) => {
            if let Ok(n) = g.get_num_geometries() {
                for i in 0..n {
                    if let Ok(part) = g.get_geometry_n(i) {
                        collect_geos_polygons(&part, out);
                    }
                }
            }
        }
        _ => {}
    }
}

/// The fraction of `object` that falls inside `area`, measured on the WGS84 ellipsoid in
/// `object`'s own dimension (length for lines, area for polygons), matching PostGIS:
///
/// - 1D (`LineString` / `MultiLineString`): `ST_Length(ST_CollectionExtract(ST_Intersection(obj, area), 2)::geography) / ST_Length(ST_CollectionExtract(obj, 2)::geography)`
/// - 2D (`Polygon` / `MultiPolygon`): `ST_Area(ST_CollectionExtract(ST_Intersection(obj, area), 3)::geography) / ST_Area(ST_CollectionExtract(obj, 3)::geography)`
///
/// Uses GEOS for `make_valid` and `intersection` so point-set deduplication (e.g. a
/// self-overlapping linestring on a polygon edge) matches PostGIS identically.
pub fn overlap_fraction(object: &Geometry, area: &Geometry) -> Option<f64> {
    if matches!(object, Geometry::Point(_))
        || !matches!(area, Geometry::Polygon(_) | Geometry::MultiPolygon(_))
    {
        return None;
    }
    let g_obj = to_geos(object)?;
    let g_area = to_geos(area)?;
    let g_inter = g_obj.intersection(&g_area).ok()?;

    match object {
        Geometry::LineString(_) | Geometry::MultiLineString(_) => {
            let mut obj_lines = Vec::new();
            collect_geos_lines(&g_obj, &mut obj_lines);
            let total = Geodesic.length(&MultiLineString::new(obj_lines));
            if total <= 0.0 {
                return None;
            }
            let mut inter_lines = Vec::new();
            collect_geos_lines(&g_inter, &mut inter_lines);
            let inside = Geodesic.length(&MultiLineString::new(inter_lines));
            Some(inside / total)
        }
        Geometry::Polygon(_) | Geometry::MultiPolygon(_) => {
            let mut obj_polys = Vec::new();
            collect_geos_polygons(&g_obj, &mut obj_polys);
            let total = MultiPolygon::new(obj_polys)
                .orient(Direction::Default)
                .geodesic_area_unsigned();
            if total <= 0.0 {
                return None;
            }
            let mut inter_polys = Vec::new();
            collect_geos_polygons(&g_inter, &mut inter_polys);
            let inside = MultiPolygon::new(inter_polys)
                .orient(Direction::Default)
                .geodesic_area_unsigned();
            Some(inside / total)
        }
        Geometry::Point(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_point_is_its_distance_from_a_line() {
        // 0.001 degrees of latitude is about 111 m.
        let line = Geometry::LineString(vec![[11.0, 47.0], [11.01, 47.0]]);
        let point = Geometry::Point([11.005, 47.001]);
        let d = distance_m(&point, &line);
        assert!((d - 111.2).abs() < 0.5, "{d}");
    }

    #[test]
    fn a_point_inside_a_polygon_is_at_distance_zero() {
        let square = Geometry::Polygon(vec![vec![
            [0.0, 0.0],
            [1.0, 0.0],
            [1.0, 1.0],
            [0.0, 1.0],
            [0.0, 0.0],
        ]]);
        assert_eq!(distance_m(&Geometry::Point([0.5, 0.5]), &square), 0.0);
        assert!(distance_m(&Geometry::Point([2.0, 0.5]), &square) > 100_000.0);
    }

    #[test]
    fn crossing_lines_are_at_distance_zero() {
        let a = Geometry::LineString(vec![[0.0, 0.0], [1.0, 1.0]]);
        let b = Geometry::LineString(vec![[0.0, 1.0], [1.0, 0.0]]);
        assert_eq!(distance_m(&a, &b), 0.0);
    }

    #[test]
    fn a_hole_is_not_inside() {
        let donut = Geometry::Polygon(vec![
            vec![[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0], [0.0, 0.0]],
            vec![[1.0, 1.0], [3.0, 1.0], [3.0, 3.0], [1.0, 3.0], [1.0, 1.0]],
        ]);
        assert!(distance_m(&Geometry::Point([2.0, 2.0]), &donut) > 50_000.0);
        assert_eq!(distance_m(&Geometry::Point([0.5, 0.5]), &donut), 0.0);
    }

    #[test]
    fn planar_relations() {
        let square = Geometry::Polygon(vec![vec![
            [0.0, 0.0],
            [2.0, 0.0],
            [2.0, 2.0],
            [0.0, 2.0],
            [0.0, 0.0],
        ]]);
        let inside = Geometry::LineString(vec![[0.5, 0.5], [1.5, 1.5]]);
        let across = Geometry::LineString(vec![[1.0, 1.0], [3.0, 3.0]]);
        assert!(covered_by(&inside, &square));
        assert!(!covered_by(&across, &square));
        assert!(intersects(&across, &square));
        assert!(covers(&square, &inside));

        let prepared = PreparedGeometry::new(&square);
        assert!(prepared.covered_by(&inside));
        assert!(!prepared.covered_by(&across));
        assert!(prepared.intersects(&across));
        assert!(prepared.intersects(&inside));
    }

    #[test]
    fn within_m_matches_distance_m_on_boundaries_holes_crossings_and_separated_polygons() {
        let assert_parity = |label: &str, a: &Geometry, b: &Geometry, thresholds: &[f64]| {
            let d = distance_m(a, b);
            for &m in thresholds {
                assert_eq!(
                    within_m(a, b, m),
                    d <= m,
                    "{label}: within_m({m}) disagreed with distance_m() = {d}"
                );
            }
            if d.is_finite() {
                for delta in [-1e-6, -1e-9, 0.0, 1e-9, 1e-6] {
                    let m = d + delta;
                    assert_eq!(
                        within_m(a, b, m),
                        d <= m,
                        "{label}: boundary within_m({m}) disagreed with distance_m() = {d}"
                    );
                }
            }
        };

        // 1. Point to line boundary cases (~111 m).
        let line = Geometry::LineString(vec![[11.0, 47.0], [11.01, 47.0]]);
        let point = Geometry::Point([11.005, 47.001]);
        assert_parity(
            "point-line",
            &point,
            &line,
            &[-1.0, 0.0, 50.0, 110.0, 112.0, 500.0, f64::NAN],
        );

        // The nearest vertices are also the nearest corners of the boxes, so the box distance
        // equals the exact distance up to rounding.
        let corner = Geometry::Point([9.989647337201733, 47.00384888347756]);
        let zigzag = Geometry::LineString(vec![
            [10.000611153418086, 47.00041853819356],
            [9.991923316192315, 47.00133837961385],
            [9.99964029817239, 46.99431784903305],
        ]);
        assert_parity("box-corner", &corner, &zigzag, &[0.0, 328.0, 329.0]);

        // 2. Polygon with hole: point inside hole vs inside ring vs outside.
        let donut = Geometry::Polygon(vec![
            vec![
                [10.0, 47.0],
                [10.04, 47.0],
                [10.04, 47.04],
                [10.0, 47.04],
                [10.0, 47.0],
            ],
            vec![
                [10.01, 47.01],
                [10.03, 47.01],
                [10.03, 47.03],
                [10.01, 47.03],
                [10.01, 47.01],
            ],
        ]);
        let in_hole = Geometry::Point([10.02, 47.02]);
        let in_ring = Geometry::Point([10.005, 47.005]);
        let outside = Geometry::Point([10.05, 47.02]);
        assert_parity(
            "point-in-hole",
            &in_hole,
            &donut,
            &[-1.0, 0.0, 500.0, 1000.0, 2000.0],
        );
        assert_parity("point-in-ring", &in_ring, &donut, &[-1.0, 0.0, 1.0]);
        assert_parity(
            "point-outside-donut",
            &outside,
            &donut,
            &[0.0, 500.0, 1000.0, 2000.0],
        );

        // 3. Crossing and touching lines (distance 0).
        let cross_a = Geometry::LineString(vec![[11.0, 47.0], [11.01, 47.01]]);
        let cross_b = Geometry::LineString(vec![[11.0, 47.01], [11.01, 47.0]]);
        let touch_b = Geometry::LineString(vec![[11.01, 47.01], [11.02, 47.01]]);
        assert_parity("crossing-lines", &cross_a, &cross_b, &[-1.0, 0.0, 1.0]);
        assert_parity("touching-lines", &cross_a, &touch_b, &[-1.0, 0.0, 1.0]);

        // 4. Separated polygons: far apart (bbox rejects) and diagonally separated L-shapes
        //    (overlapping bboxes, non-zero actual distance).
        let poly_a = Geometry::Polygon(vec![vec![
            [10.0, 47.0],
            [10.005, 47.0],
            [10.005, 47.005],
            [10.0, 47.005],
            [10.0, 47.0],
        ]]);
        let poly_far = Geometry::Polygon(vec![vec![
            [10.02, 47.02],
            [10.025, 47.02],
            [10.025, 47.025],
            [10.02, 47.025],
            [10.02, 47.02],
        ]]);
        assert_parity(
            "separated-polygons-far",
            &poly_a,
            &poly_far,
            &[0.0, 500.0, 1000.0, 2000.0, 5000.0],
        );

        // L-shaped polygon whose bbox contains `inner_box`, but whose actual geometry does not.
        let l_shape = Geometry::Polygon(vec![vec![
            [10.0, 47.0],
            [10.02, 47.0],
            [10.02, 47.004],
            [10.004, 47.004],
            [10.004, 47.02],
            [10.0, 47.02],
            [10.0, 47.0],
        ]]);
        let inner_box = Geometry::Polygon(vec![vec![
            [10.01, 47.01],
            [10.018, 47.01],
            [10.018, 47.018],
            [10.01, 47.018],
            [10.01, 47.01],
        ]]);
        assert_parity(
            "separated-polygons-overlapping-bbox",
            &l_shape,
            &inner_box,
            &[0.0, 100.0, 500.0, 1000.0, 2000.0],
        );
    }

    #[test]
    fn overlap_fraction_lines_and_polygons() {
        let area = Geometry::Polygon(vec![vec![
            [10.0, 47.0],
            [10.1, 47.0],
            [10.1, 47.1],
            [10.0, 47.1],
            [10.0, 47.0],
        ]]);
        // Line runs from 10.0 to 10.2 at lat 47.05: half inside [10.0, 10.1].
        let half_line = Geometry::LineString(vec![[10.0, 47.05], [10.2, 47.05]]);
        let f_line = overlap_fraction(&half_line, &area).unwrap();
        assert!((f_line - 0.5).abs() < 1e-3, "line fraction: {f_line}");

        // Polygon covers [10.02, 10.12] x [47.0, 47.1]: 80% inside [10.0, 10.1].
        let partial_poly = Geometry::Polygon(vec![vec![
            [10.02, 47.0],
            [10.12, 47.0],
            [10.12, 47.1],
            [10.02, 47.1],
            [10.02, 47.0],
        ]]);
        let f_poly = overlap_fraction(&partial_poly, &area).unwrap();
        assert!((f_poly - 0.8).abs() < 1e-3, "polygon fraction: {f_poly}");
    }
}
