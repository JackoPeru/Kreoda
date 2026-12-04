#include <gtest/gtest.h>

#include <cmath>

#include "../src/features/primitives/primitives.h"
#include "../src/features/thread/thread.h"
#include "../src/model/shapes.h"
#include "../src/document/document_store.h"

namespace {
void NewDoc(const std::string& id) { kreoda::DocumentStore::instance().create(id); }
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
}

TEST(Thread, InvalidParametersFailWithoutCreatingAFeature) {
  NewDoc("thread-bad");
  std::string error;
  ASSERT_TRUE(kreoda::CreateCylinderFeature("rod", 4.0, 8.0, &error)) << error;
  EXPECT_FALSE(kreoda::CreateThreadFeature("bad", "rod", -1.0, 1.5, 6.0, false, 0, 0, &error));
  EXPECT_FALSE(kreoda::ShapeStore::instance().contains("bad"));
  EXPECT_FALSE(error.empty());
}
