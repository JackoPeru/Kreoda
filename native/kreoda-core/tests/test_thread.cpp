#include <gtest/gtest.h>

#include <cmath>
#include <stdexcept>

#include "../src/features/evaluate.h"
#include "../src/features/primitives/primitives.h"
#include "../src/features/thread/thread.h"
#include "../src/model/shapes.h"
#include "../src/document/document_store.h"

#if KREODA_WITH_OCCT
#include <BRepAdaptor_Curve.hxx>
#include <BRepAlgoAPI_Section.hxx>
#include <TopAbs_ShapeEnum.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <gp_Dir.hxx>
#include <gp_Pln.hxx>
#include <gp_Pnt.hxx>
#endif

namespace {
void NewDoc(const std::string& id) { kreoda::DocumentStore::instance().create(id); }

#if KREODA_WITH_OCCT
// Returns the angle of the crest (maximum radius) where the helix crosses z.
double CrestAngleAt(const TopoDS_Shape& shape, double z) {
  BRepAlgoAPI_Section section(shape, gp_Pln(gp_Pnt(0, 0, z), gp_Dir(0, 0, 1)));
  section.Build();
  if (!section.IsDone()) throw std::runtime_error("section failed");
  double bestRadius = -1.0;
  double bestAngle = 0.0;
  for (TopExp_Explorer it(section.Shape(), TopAbs_EDGE); it.More(); it.Next()) {
    BRepAdaptor_Curve curve(TopoDS::Edge(it.Current()));
    const double first = curve.FirstParameter();
    const double last = curve.LastParameter();
    for (int sample = 0; sample <= 64; ++sample) {
      gp_Pnt point;
      curve.D0(first + (last - first) * sample / 64.0, point);
      const double radius = std::hypot(point.X(), point.Y());
      if (radius > bestRadius) {
        bestRadius = radius;
        bestAngle = std::atan2(point.Y(), point.X());
      }
    }
  }
  return bestAngle;
}

double WrapAngle(double angle) {
  constexpr double kPi = 3.14159265358979323846;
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
  EXPECT_NEAR(std::abs(WrapAngle(halfPitch - first)), 3.14159265358979323846, 0.35);
}

TEST(Thread, InvalidParametersFailWithoutCreatingAFeature) {
  NewDoc("thread-bad");
  std::string error;
  ASSERT_TRUE(kreoda::CreateCylinderFeature("rod", 4.0, 8.0, &error)) << error;
  EXPECT_FALSE(kreoda::CreateThreadFeature("bad", "rod", -1.0, 1.5, 6.0, false, 0, 0, &error));
  EXPECT_FALSE(kreoda::ShapeStore::instance().contains("bad"));
  EXPECT_FALSE(error.empty());
}
