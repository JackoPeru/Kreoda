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
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepOffsetAPI_MakePipeShell.hxx>
#include <Bnd_Box.hxx>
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
  BRepBuilderAPI_MakePolygon poly;
  const int count = std::max(8, segments);
  for (int i = 0; i <= count; ++i) {
    const double t = static_cast<double>(i) / count;
    const double angle = kTwoPi * t * (length / pitch);
    poly.Add(gp_Pnt(cx + radius * std::cos(angle),
                    cy + radius * std::sin(angle), z0 + length * t));
  }
  return poly.Wire();
}

TopoDS_Wire ProfileWire(const gp_Pnt& start, const gp_Vec& radial,
                        const gp_Vec& tangent, double baseRadius,
                        double apexRadius, double pitch, bool inward) {
  gp_Vec u = radial; u.Normalize();
  gp_Vec v = tangent.Crossed(u); v.Normalize();
  // Truncated 60-degree V: root and crest flats approximate ISO metric
  // truncation (the exact tolerance classes are not modeled).
  const double rootWidth = pitch * 0.75;
  const double crestWidth = pitch * 0.15;
  const double overlap = 0.05;
  const double depth = inward ? (baseRadius - apexRadius) : (apexRadius - baseRadius);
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
  return poly.Wire();
}

}  // namespace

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
  // ISO metric fundamental triangle: H = 0.866025*p, thread depth = 5/8 H.
  const double minorR = std::max(0.25, majorR - 0.61343 * pitchMm);
  const double baseR = internal ? majorR : minorR;
  const double apexR = internal ? minorR : majorR;
  try {
    const double turns = length / pitchMm;
    const int segments = std::max(16, static_cast<int>(std::ceil(turns * 24.0)));
    TopoDS_Wire spine = HelixWire(baseR, pitchMm, length, cx, cy, zMin, segments);
    gp_Vec tangent(-baseR * kTwoPi / pitchMm, 0, 1);
    tangent.Normalize();
    gp_Vec radial(1, 0, 0);
    gp_Pnt start(cx + baseR, cy, zMin);
    TopoDS_Wire profile = ProfileWire(start, radial, tangent, baseR, apexR,
                                      pitchMm, internal);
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
