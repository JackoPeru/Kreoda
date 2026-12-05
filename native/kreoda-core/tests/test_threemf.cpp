// 3MF mesh round-trip, Phase 8 (§61): box → .3mf → MeshImport feature
// with identical volume/bbox, tessellatable, one Undo step.

#include <gtest/gtest.h>

#include <array>
#include <cmath>
#include <filesystem>
#include <map>
#include <string>
#include <vector>

#if KREODA_WITH_LIB3MF && KREODA_WITH_OCCT
#include <Bindings/Cpp/lib3mf_implicit.hpp>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepPrimAPI_MakeBox.hxx>
#include <gp_Ax2.hxx>
#include <gp_Dir.hxx>
#include <gp_Pnt.hxx>
#include <gp_Trsf.hxx>
#endif

#include "../src/document/document_store.h"
#include "../src/exchange/threemf_exchange.h"
#include "../src/features/primitives/primitives.h"
#include "../src/features/hole/hole.h"
#include "../src/model/shapes.h"
#include "../src/persistence/ocaf_live.h"
#include "../src/tessellation/mesh.h"

namespace fs = std::filesystem;

TEST(ThreeMF, ExportImportRoundTrip) {
  kreoda::DocumentStore::instance().create("threemf-test-doc");
  std::string err;
  ASSERT_TRUE(kreoda::CreateBoxFeature("threemf-box", 100, 60, 10, &err))
      << err;

  const fs::path file =
      fs::temp_directory_path() / "kreoda-threemf-roundtrip.3mf";
  std::error_code ec;
  fs::remove(file, ec);
  ASSERT_TRUE(kreoda::ExportThreeMF(file.string(), &err)) << err;
  EXPECT_TRUE(fs::exists(file));
  EXPECT_GT(fs::file_size(file, ec), 500u);

  // Fresh document, like OpenDocument: import replaces the model.
  kreoda::DocumentStore::instance().create("threemf-test-doc");
  std::vector<std::string> ids;
  ASSERT_TRUE(kreoda::ImportThreeMF(file.string(), &ids, &err)) << err;
  ASSERT_EQ(ids.size(), 1u);

  kreoda::ShapeRecord rec;
  ASSERT_TRUE(kreoda::ShapeStore::instance().get(ids[0], &rec));
  EXPECT_EQ(rec.type, "MeshImport");
  // Faceted re-sew: exact for planar boxes, keep tolerance for triangulation.
  EXPECT_NEAR(rec.volumeMm3, 60000.0, 0.5);
  EXPECT_NEAR(rec.bboxMm[0], 0.0, 1e-4);
  EXPECT_NEAR(rec.bboxMm[1], 0.0, 1e-4);
  EXPECT_NEAR(rec.bboxMm[2], 0.0, 1e-4);
  EXPECT_NEAR(rec.bboxMm[3], 100.0, 1e-4);
  EXPECT_NEAR(rec.bboxMm[4], 60.0, 1e-4);
  EXPECT_NEAR(rec.bboxMm[5], 10.0, 1e-4);

  const kreoda::CoreMesh mesh =
      kreoda::TessellateFeature(ids[0], 1, &err);
  EXPECT_FALSE(mesh.indices.empty()) << err;
  EXPECT_FALSE(mesh.faces.empty());

  // One Undo step removes the whole import (single OCAF command).
  ASSERT_TRUE(kreoda::OcafLive::instance().Undo(&err)) << err;
  EXPECT_FALSE(kreoda::ShapeStore::instance().contains(ids[0]));
  ASSERT_TRUE(kreoda::OcafLive::instance().Redo(&err)) << err;
  EXPECT_TRUE(kreoda::ShapeStore::instance().contains(ids[0]));

  fs::remove(file, ec);
}

#if KREODA_WITH_LIB3MF && KREODA_WITH_OCCT
TEST(ThreeMF, ExportFlangedCylinderIsClosedOrientedAndHasRawAnalyticVolume) {
  kreoda::DocumentStore::instance().create("threemf-flange-doc");
  std::string err;
  ASSERT_TRUE(kreoda::CreateCylinderFeature("threemf-flange", 20, 10, &err))
      << err;
  ASSERT_TRUE(kreoda::CreateHoleFeature("threemf-flange-bore", "threemf-flange",
                                        "cyl.+Z", 0, 0, 10, "throughAll", 0,
                                        &err))
      << err;

  const fs::path file = fs::temp_directory_path() / "kreoda-threemf-flange.3mf";
  std::error_code ec;
  fs::remove(file, ec);
  ASSERT_TRUE(kreoda::ExportThreeMF(file.string(), &err)) << err;

  Lib3MF::CWrapper wrapper;
  Lib3MF::PModel model = wrapper.CreateModel();
  model->QueryReader("3mf")->ReadFromFile(file.string());
  Lib3MF::PMeshObjectIterator objects = model->GetMeshObjects();
  ASSERT_TRUE(objects->MoveNext());
  Lib3MF::PMeshObject object = objects->GetCurrentMeshObject();
  EXPECT_FALSE(objects->MoveNext());

  std::vector<std::array<double, 3>> vertices(object->GetVertexCount());
  for (Lib3MF_uint32 i = 0; i < object->GetVertexCount(); ++i) {
    const Lib3MF::sPosition p = object->GetVertex(i);
    vertices[i] = {p.m_Coordinates[0], p.m_Coordinates[1], p.m_Coordinates[2]};
  }
  using Edge = std::pair<Lib3MF_uint32, Lib3MF_uint32>;
  std::map<Edge, std::pair<unsigned, int>> edges;
  double signedVolume = 0;
  for (Lib3MF_uint32 i = 0; i < object->GetTriangleCount(); ++i) {
    const Lib3MF::sTriangle triangle = object->GetTriangle(i);
    const std::array<Lib3MF_uint32, 3> ids = {
        triangle.m_Indices[0], triangle.m_Indices[1], triangle.m_Indices[2]};
    ASSERT_LT(ids[0], vertices.size());
    ASSERT_LT(ids[1], vertices.size());
    ASSERT_LT(ids[2], vertices.size());
    EXPECT_NE(ids[0], ids[1]);
    EXPECT_NE(ids[1], ids[2]);
    EXPECT_NE(ids[2], ids[0]);
    for (size_t edge = 0; edge < 3; ++edge) {
      const auto a = ids[edge];
      const auto b = ids[(edge + 1) % 3];
      auto& use = edges[std::minmax(a, b)];
      ++use.first;
      use.second += a < b ? 1 : -1;
    }
    const auto& a = vertices[ids[0]];
    const auto& b = vertices[ids[1]];
    const auto& c = vertices[ids[2]];
    signedVolume += (a[0] * (b[1] * c[2] - b[2] * c[1]) +
                     a[1] * (b[2] * c[0] - b[0] * c[2]) +
                     a[2] * (b[0] * c[1] - b[1] * c[0])) /
                    6.0;
  }
  size_t nonManifoldEdges = 0;
  size_t sameDirectionEdges = 0;
  for (const auto& edge : edges) {
    if (edge.second.first != 2) ++nonManifoldEdges;
    if (edge.second.second != 0) ++sameDirectionEdges;
  }
  EXPECT_EQ(nonManifoldEdges, 0u);
  EXPECT_EQ(sameDirectionEdges, 0u);
  EXPECT_NEAR(signedVolume, std::acos(-1.0) * (20.0 * 20.0 - 5.0 * 5.0) * 10.0,
              10.0);
  RecordProperty("rawVertices", object->GetVertexCount());
  RecordProperty("rawTriangles", object->GetTriangleCount());
  RecordProperty("nonManifoldEdges", static_cast<int>(nonManifoldEdges));
  RecordProperty("sameDirectionEdges", static_cast<int>(sameDirectionEdges));
  RecordProperty("rawSignedVolumeMm3", signedVolume);
  fs::remove(file, ec);
}

TEST(ThreeMF, TessellationKeepsOutwardWindingAfterReflection) {
  gp_Trsf reflection;
  reflection.SetMirror(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)));
  BRepBuilderAPI_Transform transform(BRepPrimAPI_MakeBox(100, 60, 10).Shape(),
                                     reflection, true);
  ASSERT_TRUE(transform.IsDone());

  kreoda::ShapeRecord record;
  record.featureId = "reflected-threemf-box";
  record.type = "Box";
  record.shape = transform.Shape();
  std::string err;
  const kreoda::CoreMesh mesh = kreoda::TessellateRecord(record, 2, &err);
  ASSERT_TRUE(err.empty()) << err;
  ASSERT_FALSE(mesh.indices.empty());
  double signedVolume = 0;
  for (size_t i = 0; i < mesh.indices.size(); i += 3) {
    const auto a = mesh.indices[i] * 3;
    const auto b = mesh.indices[i + 1] * 3;
    const auto c = mesh.indices[i + 2] * 3;
    signedVolume += (mesh.positions[a] * (mesh.positions[b + 1] * mesh.positions[c + 2] -
                                          mesh.positions[b + 2] * mesh.positions[c + 1]) +
                     mesh.positions[a + 1] * (mesh.positions[b + 2] * mesh.positions[c] -
                                              mesh.positions[b] * mesh.positions[c + 2]) +
                     mesh.positions[a + 2] * (mesh.positions[b] * mesh.positions[c + 1] -
                                              mesh.positions[b + 1] * mesh.positions[c])) /
                    6.0;
  }
  EXPECT_NEAR(signedVolume, 60000.0, 0.5);
}
#endif

TEST(ThreeMF, EmptyDocumentExportFailsHonestly) {
  kreoda::DocumentStore::instance().create("threemf-test-empty");
  std::string err;
  EXPECT_FALSE(kreoda::ExportThreeMF(
      "C:\\Windows\\Temp\\kreoda-empty.3mf", &err));
  EXPECT_FALSE(err.empty());
}
