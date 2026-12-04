#include "thread.h"

#include "document/document_store.h"
#include "model/commit.h"
#include "model/geometry_availability.h"
#include "model/shapes.h"

#include <algorithm>
#include <cmath>
#include <exception>
#include <vector>

#if KREODA_WITH_OCCT
#include <BRepAlgoAPI_Fuse.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_MakeEdge.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_MakeWire.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepGProp.hxx>
#include <BRepOffsetAPI_MakePipeShell.hxx>
#include <Bnd_Box.hxx>
#include <GProp_GProps.hxx>
#include <GeomAPI_PointsToBSpline.hxx>
#include <Geom_BSplineCurve.hxx>
#include <TColgp_Array1OfPnt.hxx>
#include <NCollection_List.hxx>
#include <Standard_Failure.hxx>
#include <TopoDS_Wire.hxx>
#include <gp_Dir.hxx>
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>
#endif

namespace kreoda {

#if KREODA_WITH_OCCT
namespace {

constexpr double kTwoPi = 6.283185307179586476925286766559;

TopoDS_Wire HelixWire(double radius, double pitch, double length,
                      double cx, double cy, double z0, int segments) {
  const int count = std::max(16, segments);
  TColgp_Array1OfPnt points(1, count + 1);
  for (int i = 0; i <= count; ++i) {
    const double t = static_cast<double>(i) / count;
    const double angle = kTwoPi * t * (length / pitch);
    points.SetValue(i + 1, gp_Pnt(cx + radius * std::cos(angle),
                                  cy + radius * std::sin(angle), z0 + length * t));
  }
  GeomAPI_PointsToBSpline fit(points, 3, 8, 1e-6);
  BRepBuilderAPI_MakeEdge edge(fit.Curve());
  BRepBuilderAPI_MakeWire wire(edge.Edge());
  return wire.Wire();
}

TopoDS_Wire ProfileWire(const gp_Pnt& start, const gp_Vec& radial,
                        const gp_Vec& tangent, double baseRadius,
                        double apexRadius, double pitch, bool inward) {
  gp_Vec u = radial - tangent.Multiplied(radial.Dot(tangent));
  u.Normalize();
  gp_Vec v = tangent.Crossed(u); v.Normalize();
  // Truncated 60-degree V with ISO metric flats: external crest P/8,
  // internal crest P/4; the root flat follows from the 30-degree flank.
  const double depth = inward ? (baseRadius - apexRadius) : (apexRadius - baseRadius);
  const double crestWidth = pitch * (inward ? 0.25 : 0.125);
  const double nominalRootWidth =
      crestWidth + 2.0 * depth * std::tan(3.14159265358979323846 / 6.0);
  const double sagitta = (nominalRootWidth * nominalRootWidth) /
                         (8.0 * std::max(baseRadius, 1e-6));
  const double overlap = std::min(0.3, std::max(0.05, sagitta + 0.05));
  // Extend the root radially for the fuse, continuing the same 30-degree
  // flanks so the thread surface keeps its exact included angle.
  const double rootWidth = crestWidth +
      2.0 * (depth + overlap) * std::tan(3.14159265358979323846 / 6.0);
  if (rootWidth <= crestWidth) return TopoDS_Wire();
  gp_Pnt root = start.Translated(u.Multiplied(inward ? overlap : -overlap));
  gp_Pnt apex = start.Translated(u.Multiplied(inward ? -depth : depth));
  gp_Pnt p0 = root.Translated(v.Multiplied(-rootWidth / 2));
  gp_Pnt p1 = root.Translated(v.Multiplied(rootWidth / 2));
  gp_Pnt p2 = apex.Translated(v.Multiplied(crestWidth / 2));
  gp_Pnt p3 = apex.Translated(v.Multiplied(-crestWidth / 2));
  BRepBuilderAPI_MakePolygon poly;
  poly.Add(p0);
  poly.Add(p1);
  poly.Add(p2);
  poly.Add(p3);
  poly.Close();
  TopoDS_Wire wire = poly.Wire();
  // MakePipeShell expects the profile plane normal to follow the spine
  // tangent; reverse the wire if the point order produced the opposite normal.
  const gp_Vec normal = (p1.XYZ() - p0.XYZ()).Crossed(p2.XYZ() - p0.XYZ());
  if (normal.Dot(tangent) < 0) wire.Reverse();
  return wire;
}

}  // namespace

TopoDS_Wire BuildThreadProfileWire(const gp_Pnt& start, const gp_Vec& radial,
                                   const gp_Vec& tangent, double baseRadius,
                                   double apexRadius, double pitch, bool inward) {
  return ProfileWire(start, radial, tangent, baseRadius, apexRadius, pitch, inward);
}

namespace {

bool BuildThreadResult(const ShapeRecord& target, double majorDiameterMm,
                       double pitchMm, double lengthMm, bool internal,
                       double cx, double cy, TopoDS_Shape* out,
                       std::string* error) {
  auto fail = [&](const std::string& message) {
    if (error) *error = message;
    return false;
  };
  if (target.shape.IsNull()) return fail("thread target has no geometry");
  Bnd_Box box;
  BRepBndLib::AddOptimal(target.shape, box, false, false);
  if (box.IsVoid() || box.IsOpen()) return fail("thread target has no finite bounding box");
  double x0, y0, z0, x1, y1, z1;
  box.Get(x0, y0, z0, x1, y1, z1);
  const double zMin = z0;
  const double availableLength = z1 - z0;
  if (availableLength <= 0) return fail("thread target has no height");
  const double length = std::min(lengthMm, availableLength);
  const double majorR = majorDiameterMm / 2;
  // ISO metric radial depths: external 0.61343*P (d3), internal 0.54127*P (D1).
  const double minorR = std::max(0.25, majorR - (internal ? 0.54127 : 0.61343) * pitchMm);
  const double baseR = internal ? majorR : minorR;
  const double apexR = internal ? minorR : majorR;
  try {
    const double turns = length / pitchMm;
    const int segments = std::max(16, static_cast<int>(std::ceil(turns * 24.0)));
    // Analytic tangent at the start of the helix (angle 0).
    gp_Vec tangent(0, baseR * kTwoPi / pitchMm, 1);
    tangent.Normalize();
    gp_Vec radial(1, 0, 0);
    gp_Vec u = radial - tangent.Multiplied(radial.Dot(tangent));
    u.Normalize();
    gp_Vec v = tangent.Crossed(u);
    v.Normalize();
    // The profile is wider than the pitch footprint near the root. Shift and
    // shorten the spine so the swept profile stays inside [zMin, zMin+length]
    // instead of overhanging the target ends.
    const double depthFactor = internal ? 0.54127 : 0.61343;
    const double profileCrestWidth = pitchMm * (internal ? 0.25 : 0.125);
    const double nominalRootWidth = profileCrestWidth +
        2.0 * depthFactor * pitchMm * std::tan(3.14159265358979323846 / 6.0);
    const double sagitta = (nominalRootWidth * nominalRootWidth) /
                           (8.0 * std::max(baseR, 1e-6));
    const double overlap = std::min(0.3, std::max(0.05, sagitta + 0.05));
    const double profileRootWidth = profileCrestWidth +
        2.0 * (depthFactor * pitchMm + overlap) *
            std::tan(3.14159265358979323846 / 6.0);
    const double axialHalfWidth = 0.5 * profileRootWidth * std::abs(v.Z());
    const double endMargin = internal ? 0.1 : 0.0;
    if (length <= 2.0 * (axialHalfWidth + endMargin) + 0.01)
      return fail("thread length is shorter than the swept profile width");
    const double spineStart = zMin + axialHalfWidth + endMargin;
    const double spineLength = length - 2.0 * (axialHalfWidth + endMargin);
    TopoDS_Wire spine = HelixWire(baseR, pitchMm, spineLength, cx, cy,
                                  spineStart, segments);
    gp_Pnt start(cx + baseR, cy, spineStart);
    TopoDS_Wire profile = ProfileWire(start, radial, tangent, baseR, apexR,
                                      pitchMm, internal);
    if (profile.IsNull()) return fail("thread profile is degenerate for this pitch/depth");
    BRepOffsetAPI_MakePipeShell pipe(spine);
    pipe.SetMode(Standard_True);
    pipe.Add(profile, Standard_False, Standard_False);
    pipe.Build();
    if (!pipe.IsDone()) return fail("thread sweep failed");
    if (!pipe.MakeSolid()) return fail("thread sweep is not closable into a solid");
    TopoDS_Shape rib = pipe.Shape();
    if (rib.IsNull()) return fail("thread sweep produced no shape");
    if (!BRepCheck_Analyzer(rib, true).IsValid())
      return fail("thread rib is not a valid B-Rep solid");
    GProp_GProps ribProps;
    BRepGProp::VolumeProperties(rib, ribProps);
    if (ribProps.Mass() < 0) rib.Reverse();
    BRepAlgoAPI_Fuse fuse;
    NCollection_List<TopoDS_Shape> arguments, tools;
    arguments.Append(target.shape);
    tools.Append(rib);
    fuse.SetArguments(arguments);
    fuse.SetTools(tools);
    fuse.SetNonDestructive(true);
    fuse.SetRunParallel(false);
    fuse.Build();
    if (!fuse.IsDone() || fuse.HasErrors()) return fail("thread fuse failed");
    TopoDS_Shape result = fuse.Shape();
    if (result.IsNull() || !BRepCheck_Analyzer(result, true).IsValid())
      return fail("thread result is not a valid B-Rep solid");
    *out = result;
    return true;
  } catch (const Standard_Failure& f) {
    return fail(std::string("thread kernel exception: ") + f.what());
  } catch (const std::exception& e) {
    return fail(std::string("thread failed: ") + e.what());
  }
}

std::string CenterRef(double cx, double cy) {
  return "center=" + std::to_string(cx) + "," + std::to_string(cy);
}

}  // namespace

bool CreateThreadFeature(const std::string& featureId, const std::string& targetId,
                         double majorDiameterMm, double pitchMm, double lengthMm,
                         bool internal, double centerXMm, double centerYMm,
                         std::string* error) {
  if (featureId.empty() || targetId.empty()) {
    if (error) *error = "featureId and targetId are required";
    return false;
  }
  if (!(majorDiameterMm > 0 && pitchMm > 0 && lengthMm > 0)) {
    if (error) *error = "major diameter, pitch and length must be positive";
    return false;
  }
  if (!CheckNewId(featureId, error)) return false;
  ShapeRecord target;
  if (!GetCurrentShapeRecord(targetId, &target, error)) return false;
  TopoDS_Shape result;
  if (!BuildThreadResult(target, majorDiameterMm, pitchMm, lengthMm, internal,
                         centerXMm, centerYMm, &result, error))
    return false;
  const std::vector<double> params = {majorDiameterMm, pitchMm, lengthMm,
                                      internal ? 1.0 : 0.0};
  return CommitSingleFeature(featureId, "Thread", params, {targetId},
                             CenterRef(centerXMm, centerYMm), result, error);
}

bool RebuildThreadFromStore(const std::string& featureId, std::string* error) {
  ShapeRecord rec;
  if (!ShapeStore::instance().get(featureId, &rec)) {
    if (error) *error = "unknown thread feature " + featureId;
    return false;
  }
  if (rec.type != "Thread" || rec.paramsMm.size() != 4 || rec.dependsOn.size() != 1) {
    if (error) *error = "cannot rebuild " + rec.type;
    return false;
  }
  ShapeRecord target;
  if (!GetCurrentShapeRecord(rec.dependsOn[0], &target, error)) return false;
  double cx = 0, cy = 0;
  const auto pos = rec.refExtra.find("center=");
  if (pos != std::string::npos) {
    const auto comma = rec.refExtra.find(',', pos);
    try {
      cx = std::stod(rec.refExtra.substr(pos + 7, comma - (pos + 7)));
      cy = std::stod(rec.refExtra.substr(comma + 1));
    } catch (...) {
      return false;
    }
  }
  TopoDS_Shape result;
  if (!BuildThreadResult(target, rec.paramsMm[0], rec.paramsMm[1], rec.paramsMm[2],
                         rec.paramsMm[3] != 0, cx, cy, &result, error))
    return false;
  return CommitShape(featureId, "Thread", rec.paramsMm, rec.dependsOn, rec.refExtra,
                     result, nullptr, false, error);
}
#else

bool CreateThreadFeature(const std::string&, const std::string&, double, double,
                         double, bool, double, double, std::string* error) {
  if (error) *error = "thread requires OCCT (link via vcpkg)";
  return false;
}

#endif

}  // namespace kreoda
