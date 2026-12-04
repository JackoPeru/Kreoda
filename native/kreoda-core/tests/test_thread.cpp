#include <gtest/gtest.h>

#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <utility>
#include <vector>

#include "../src/features/evaluate.h"
#include "../src/features/hole/hole.h"
#include "../src/features/primitives/primitives.h"
#include "../src/features/thread/thread.h"
#include "../src/model/shapes.h"
#include "../src/document/document_store.h"

#if KREODA_WITH_OCCT
#include <BRepAdaptor_Curve.hxx>
#include <BRepAlgoAPI_Section.hxx>
#include <BRep_Tool.hxx>
#include <TopAbs_ShapeEnum.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Vertex.hxx>
#include <gp_Dir.hxx>
#include <gp_Pln.hxx>
#include <gp_Pnt.hxx>
#include <gp_Vec.hxx>
#endif

namespace {
void NewDoc(const std::string& id) { kreoda::DocumentStore::instance().create(id); }

#if KREODA_WITH_OCCT
constexpr double kPi = 3.14159265358979323846;

// Returns the centre angle of the crest arc where the helix crosses z.
double CrestAngleAt(const TopoDS_Shape& shape, double z) {
  BRepAlgoAPI_Section section(shape, gp_Pln(gp_Pnt(0, 0, z), gp_Dir(0, 0, 1)));
  section.Build();
  if (!section.IsDone()) throw std::runtime_error("section failed");
  std::vector<std::pair<double, double>> samples;
  double bestRadius = -1.0;
  for (TopExp_Explorer it(section.Shape(), TopAbs_EDGE); it.More(); it.Next()) {
    BRepAdaptor_Curve curve(TopoDS::Edge(it.Current()));
    const double first = curve.FirstParameter();
    const double last = curve.LastParameter();
    for (int sample = 0; sample <= 128; ++sample) {
      gp_Pnt point;
      curve.D0(first + (last - first) * sample / 128.0, point);
      const double radius = std::hypot(point.X(), point.Y());
      samples.push_back({radius, std::atan2(point.Y(), point.X())});
      bestRadius = std::max(bestRadius, radius);
    }
  }
  double sinSum = 0.0, cosSum = 0.0;
  for (const auto& [radius, angle] : samples) {
    if (radius >= bestRadius - 0.02) {
      sinSum += std::sin(angle);
      cosSum += std::cos(angle);
    }
  }
  return std::atan2(sinSum, cosSum);
}

double WrapAngle(double angle) {
  while (angle > kPi) angle -= 2.0 * kPi;
  while (angle < -kPi) angle += 2.0 * kPi;
  return angle;
}
#endif
}

// Phase 17: a true swept helical thread, not a stack of boxes.
TEST(Thread, ExternalSweptThreadIsValidAndIncreasesMinorCylinder) {
  NewDoc("thread-ext");
  std::string error;
  ASSERT_TRUE(kreoda::CreateCylinderFeature("rod-minor", 4.08, 6.0, &error)) << error;
  kreoda::ShapeRecord before;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get("rod-minor", &before));
  ASSERT_TRUE(kreoda::CreateThreadFeature("rod-thread", "rod-minor", 10.0, 1.5, 6.0,
                                          false, 0, 0, &error)) << error;
  kreoda::ShapeRecord after;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get("rod-thread", &after));
  EXPECT_EQ(after.type, "Thread");
  EXPECT_TRUE(after.shape.IsNull() == false);
  EXPECT_GT(after.volumeMm3, before.volumeMm3);
  EXPECT_GT(after.bboxMm[3] - after.bboxMm[0], 9.0);
  EXPECT_NEAR(after.bboxMm[2], 0.0, 0.01);
  EXPECT_NEAR(after.bboxMm[5], 6.0, 0.01);
  // Parametric dependency: changing the minor cylinder height rebuilds the
  // thread through the feature DAG.
  ASSERT_TRUE(kreoda::RebuildFeature("rod-minor", "heightMm", 7.0, &error)) << error;
  kreoda::ShapeRecord rebuilt;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get("rod-thread", &rebuilt));
  EXPECT_NEAR(rebuilt.bboxMm[5], 7.0, 0.01);
}

TEST(Thread, HelixCrestAdvancesOneTurnPerPitch) {
  NewDoc("thread-helix");
  std::string error;
  ASSERT_TRUE(kreoda::CreateCylinderFeature("rod", 4.08, 8.0, &error)) << error;
  ASSERT_TRUE(kreoda::CreateThreadFeature("rod-thread", "rod", 10.0, 1.5, 8.0,
                                          false, 0, 0, &error)) << error;
  kreoda::ShapeRecord thread;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get("rod-thread", &thread));
  // The crest is a continuous helix: after one pitch the crest is at the same
  // angle, and after half a pitch it is on the opposite side.
  const double first = CrestAngleAt(thread.shape, 2.0);
  const double onePitch = CrestAngleAt(thread.shape, 3.5);
  const double halfPitch = CrestAngleAt(thread.shape, 2.75);
  EXPECT_NEAR(WrapAngle(onePitch - first), 0.0, 0.25);
  EXPECT_NEAR(std::abs(WrapAngle(halfPitch - first)), kPi, 0.35);
}

TEST(Thread, InternalSweptThreadAddsMaterialInsideBore) {
  NewDoc("thread-int");
  std::string error;
  ASSERT_TRUE(kreoda::CreateBoxFeature("nut-block", 24.0, 24.0, 6.0, &error)) << error;
  ASSERT_TRUE(kreoda::CreateHoleFeature("nut-hole", "nut-block", "box.+Z", 12.0, 12.0,
                                        10.0, "throughAll", 0.0, &error)) << error;
  kreoda::ShapeRecord before;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get("nut-hole", &before));
  ASSERT_TRUE(kreoda::CreateThreadFeature("nut-thread", "nut-hole", 10.0, 1.5, 6.0,
                                          true, 12.0, 12.0, &error)) << error;
  kreoda::ShapeRecord after;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get("nut-thread", &after));
  EXPECT_EQ(after.type, "Thread");
  EXPECT_GT(after.volumeMm3, before.volumeMm3);
  EXPECT_GE(after.bboxMm[2], -0.01);
  EXPECT_LE(after.bboxMm[5], 6.01);
}

TEST(Thread, ProfileWireHasExactSixtyDegreeFlank) {
  const double baseR = 4.08;
  const double apexR = 5.0;
  const double pitch = 1.5;
  gp_Vec tangent(0, baseR * 2.0 * kPi / pitch, 1);
  tangent.Normalize();
  const TopoDS_Wire wire = kreoda::BuildThreadProfileWire(
      gp_Pnt(baseR, 0, 0), gp_Vec(1, 0, 0), tangent, baseR, apexR, pitch, false);
  ASSERT_FALSE(wire.IsNull());

  std::vector<gp_Pnt> roots, crests;
  const auto addUnique = [](std::vector<gp_Pnt>& points, const gp_Pnt& point) {
    for (const auto& existing : points)
      if (existing.Distance(point) < 1e-7) return;
    points.push_back(point);
  };
  for (TopExp_Explorer it(wire, TopAbs_VERTEX); it.More(); it.Next()) {
    const gp_Pnt point = BRep_Tool::Pnt(TopoDS::Vertex(it.Current()));
    if (std::hypot(point.X(), point.Y()) > (baseR + apexR) / 2) addUnique(crests, point);
    else addUnique(roots, point);
  }
  ASSERT_EQ(roots.size(), 2u);
  ASSERT_EQ(crests.size(), 2u);

  const gp_Pnt rootMid((roots[0].X() + roots[1].X()) / 2,
                       (roots[0].Y() + roots[1].Y()) / 2,
                       (roots[0].Z() + roots[1].Z()) / 2);
  const gp_Pnt crestMid((crests[0].X() + crests[1].X()) / 2,
                        (crests[0].Y() + crests[1].Y()) / 2,
                        (crests[0].Z() + crests[1].Z()) / 2);
  gp_Vec radial(1, 0, 0);
  radial.Normalize();

  const gp_Pnt& root = roots[0];
  const gp_Pnt& crest = root.Distance(crests[0]) < root.Distance(crests[1])
                            ? crests[0]
                            : crests[1];
  gp_Vec flank(crest.X() - root.X(), crest.Y() - root.Y(), crest.Z() - root.Z());
  const double cosine = std::min(
      1.0, std::max(-1.0, std::abs(flank.Dot(radial)) / flank.Magnitude()));
  const double angleDeg = std::acos(cosine) * 180.0 / kPi;
  EXPECT_NEAR(angleDeg, 30.0, 0.1);

  const double depth = 0.61343 * pitch;
  const double crestWidth = 0.125 * pitch;
  const double nominalRootWidth =
      crestWidth + 2.0 * depth * std::tan(kPi / 6.0);
  const double sagitta = (nominalRootWidth * nominalRootWidth) / (8.0 * baseR);
  const double overlap = std::min(0.3, std::max(0.05, sagitta + 0.05));
  const double rootWidth =
      crestWidth + 2.0 * (depth + overlap) * std::tan(kPi / 6.0);
  EXPECT_NEAR(rootMid.Distance(crestMid), depth + overlap, 0.01);
  EXPECT_NEAR(roots[0].Distance(roots[1]), rootWidth, 0.01);
  EXPECT_NEAR(crests[0].Distance(crests[1]), crestWidth, 0.01);
}

TEST(Thread, InternalProfileWireHasSixtyDegreeFlank) {
  const double baseR = 5.0;
  const double pitch = 1.5;
  const double apexR = baseR - 0.54127 * pitch;
  gp_Vec tangent(0, baseR * 2.0 * kPi / pitch, 1);
  tangent.Normalize();
  const TopoDS_Wire wire = kreoda::BuildThreadProfileWire(
      gp_Pnt(baseR, 0, 0), gp_Vec(1, 0, 0), tangent, baseR, apexR, pitch, true);
  ASSERT_FALSE(wire.IsNull());

  std::vector<gp_Pnt> roots, crests;
  const auto addUnique = [](std::vector<gp_Pnt>& points, const gp_Pnt& point) {
    for (const auto& existing : points)
      if (existing.Distance(point) < 1e-7) return;
    points.push_back(point);
  };
  for (TopExp_Explorer it(wire, TopAbs_VERTEX); it.More(); it.Next()) {
    const gp_Pnt point = BRep_Tool::Pnt(TopoDS::Vertex(it.Current()));
    if (std::hypot(point.X(), point.Y()) > (baseR + apexR) / 2) addUnique(roots, point);
    else addUnique(crests, point);
  }
  ASSERT_EQ(roots.size(), 2u);
  ASSERT_EQ(crests.size(), 2u);

  gp_Vec radial(1, 0, 0);
  radial.Normalize();
  std::vector<gp_Pnt> ordered;
  for (TopExp_Explorer it(wire, TopAbs_VERTEX); it.More(); it.Next()) {
    const gp_Pnt point = BRep_Tool::Pnt(TopoDS::Vertex(it.Current()));
    addUnique(ordered, point);
  }
  ASSERT_EQ(ordered.size(), 4u);
  int flankEdges = 0;
  for (size_t i = 0; i < ordered.size(); ++i) {
    const gp_Pnt& first = ordered[i];
    const gp_Pnt& second = ordered[(i + 1) % ordered.size()];
    gp_Vec edge(second.X() - first.X(), second.Y() - first.Y(),
                second.Z() - first.Z());
    const double cosine = std::min(
        1.0, std::max(-1.0, std::abs(edge.Dot(radial)) / edge.Magnitude()));
    const double angleDeg = std::acos(cosine) * 180.0 / kPi;
    if (std::abs(angleDeg - 30.0) < 0.2) ++flankEdges;
  }
  EXPECT_EQ(flankEdges, 2);
  EXPECT_NEAR(crests[0].Distance(crests[1]), 0.25 * pitch, 0.01);
}

TEST(Thread, InvalidParametersFailWithoutCreatingAFeature) {
  NewDoc("thread-bad");
  std::string error;
  ASSERT_TRUE(kreoda::CreateCylinderFeature("rod", 4.0, 8.0, &error)) << error;
  EXPECT_FALSE(kreoda::CreateThreadFeature("bad", "rod", -1.0, 1.5, 6.0, false, 0, 0, &error));
  EXPECT_FALSE(kreoda::ShapeStore::instance().contains("bad"));
  EXPECT_FALSE(error.empty());
}
