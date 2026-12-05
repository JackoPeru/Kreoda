// 3MF exchange via lib3mf (mesh round-trip at export LOD, Phase 8 §61).

#include "exchange/threemf_exchange.h"

#include "model/shapes.h"
#include "tessellation/mesh.h"
#include "exchange/sew.h"

#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <map>
#include <utility>
#include <vector>

#if defined(KREODA_WITH_LIB3MF) && KREODA_WITH_OCCT
// NOTE: OCCT includes must stay OUTSIDE namespace kreoda.
#include <Bindings/Cpp/lib3mf_implicit.hpp>
#include <TopoDS_Shape.hxx>
#include <TopoDS_Solid.hxx>
#endif

namespace kreoda {

namespace {

#if defined(KREODA_WITH_LIB3MF) && KREODA_WITH_OCCT
// 3MF model unit → mm scale factor (export always writes millimeters).
// Unknown future units fail LOUDLY (M17): silently assuming mm would
// import meter-scale parts 1000× off with an "ok" status.
double UnitToMm(Lib3MF::eModelUnit unit, bool* ok) {
  using Lib3MF::eModelUnit;
  if (ok) *ok = true;
  switch (unit) {
    case eModelUnit::MicroMeter: return 0.001;
    case eModelUnit::MilliMeter: return 1.0;
    case eModelUnit::CentiMeter: return 10.0;
    case eModelUnit::Inch: return 25.4;
    case eModelUnit::Foot: return 304.8;
    case eModelUnit::Meter: return 1000.0;
    default:
      break;
  }
  if (ok) *ok = false;
  return 1.0;
}

struct ExportMesh {
  std::vector<std::array<float, 3>> vertices;
  std::vector<std::array<uint32_t, 3>> triangles;
};

bool WeldAndValidate(const CoreMesh& mesh, const std::string& featureId,
                     ExportMesh* out, std::string* error) {
  const auto fail = [&](const std::string& reason) {
    if (error) *error = "cannot export " + featureId + " to 3MF: " + reason;
    return false;
  };
  if (!out || mesh.positions.empty() || mesh.positions.size() % 3 != 0 ||
      mesh.indices.empty() || mesh.indices.size() % 3 != 0) {
    return fail("tessellation has incomplete vertex or triangle data");
  }
  const size_t sourceVertexCount = mesh.positions.size() / 3;
  if (sourceVertexCount > std::numeric_limits<uint32_t>::max())
    return fail("mesh exceeds the 3MF vertex index limit");

  ExportMesh candidate;
  std::vector<uint32_t> remap(sourceVertexCount);
  std::map<std::array<float, 3>, uint32_t> welded;
  for (size_t i = 0; i < sourceVertexCount; ++i) {
    const std::array<float, 3> point = {mesh.positions[i * 3],
                                        mesh.positions[i * 3 + 1],
                                        mesh.positions[i * 3 + 2]};
    if (!std::isfinite(point[0]) || !std::isfinite(point[1]) ||
        !std::isfinite(point[2])) {
      return fail("mesh contains a non-finite vertex");
    }
    const auto found = welded.find(point);
    if (found != welded.end()) {
      remap[i] = found->second;
      continue;
    }
    if (candidate.vertices.size() >= std::numeric_limits<uint32_t>::max())
      return fail("mesh exceeds the 3MF vertex index limit");
    const uint32_t index = static_cast<uint32_t>(candidate.vertices.size());
    welded.emplace(point, index);
    candidate.vertices.push_back(point);
    remap[i] = index;
  }

  struct EdgeUse { unsigned count = 0; int direction = 0; };
  using Edge = std::pair<uint32_t, uint32_t>;
  std::map<Edge, EdgeUse> edges;
  candidate.triangles.reserve(mesh.indices.size() / 3);
  const auto& origin = candidate.vertices.front();
  double signedVolume = 0;
  for (size_t i = 0; i < mesh.indices.size(); i += 3) {
    const uint32_t source[3] = {mesh.indices[i], mesh.indices[i + 1],
                                mesh.indices[i + 2]};
    if (source[0] >= sourceVertexCount || source[1] >= sourceVertexCount ||
        source[2] >= sourceVertexCount) {
      return fail("triangle references a missing vertex");
    }
    const std::array<uint32_t, 3> tri = {remap[source[0]], remap[source[1]],
                                         remap[source[2]]};
    if (tri[0] == tri[1] || tri[1] == tri[2] || tri[2] == tri[0])
      return fail("mesh contains a collapsed triangle");

    const auto& a = candidate.vertices[tri[0]];
    const auto& b = candidate.vertices[tri[1]];
    const auto& c = candidate.vertices[tri[2]];
    const double ux = double(b[0]) - a[0];
    const double uy = double(b[1]) - a[1];
    const double uz = double(b[2]) - a[2];
    const double vx = double(c[0]) - a[0];
    const double vy = double(c[1]) - a[1];
    const double vz = double(c[2]) - a[2];
    const double cx = uy * vz - uz * vy;
    const double cy = uz * vx - ux * vz;
    const double cz = ux * vy - uy * vx;
    if (!std::isfinite(cx) || !std::isfinite(cy) || !std::isfinite(cz) ||
        (cx == 0 && cy == 0 && cz == 0)) {
      return fail("mesh contains a zero-area triangle");
    }

    for (size_t edge = 0; edge < 3; ++edge) {
      const uint32_t from = tri[edge];
      const uint32_t to = tri[(edge + 1) % 3];
      const Edge key = from < to ? Edge{from, to} : Edge{to, from};
      auto& use = edges[key];
      ++use.count;
      use.direction += from < to ? 1 : -1;
    }
    const double ax = double(a[0]) - origin[0];
    const double ay = double(a[1]) - origin[1];
    const double az = double(a[2]) - origin[2];
    const double bx = double(b[0]) - origin[0];
    const double by = double(b[1]) - origin[1];
    const double bz = double(b[2]) - origin[2];
    const double cx0 = double(c[0]) - origin[0];
    const double cy0 = double(c[1]) - origin[1];
    const double cz0 = double(c[2]) - origin[2];
    signedVolume += (ax * (by * cz0 - bz * cy0) +
                     ay * (bz * cx0 - bx * cz0) +
                     az * (bx * cy0 - by * cx0)) / 6.0;
    candidate.triangles.push_back(tri);
  }
  for (const auto& edge : edges) {
    if (edge.second.count != 2)
      return fail("mesh is not closed and two-manifold");
    if (edge.second.direction != 0)
      return fail("adjacent triangles use an edge in the same direction");
  }
  if (!std::isfinite(signedVolume) || signedVolume <= 0)
    return fail("mesh winding does not enclose positive volume");

  *out = std::move(candidate);
  return true;
}

// 3MF/STL carry triangles, not topology: sewing lives in sew.{h,cpp} so all
// faceted imports share one watertight-shell path with identical honesty.
#endif

}  // namespace

bool ExportThreeMF(const std::string& path, std::string* error) {
#if defined(KREODA_WITH_LIB3MF) && KREODA_WITH_OCCT
  if (path.empty()) {
    if (error) *error = "path is required";
    return false;
  }
  try {
    Lib3MF::CWrapper wrapper;
    Lib3MF::PModel model = wrapper.CreateModel();
    model->SetUnit(Lib3MF::eModelUnit::MilliMeter);
    int objects = 0;
    std::vector<std::string> skipped;
    std::vector<ShapeRecord> records;
    if (!CollectExportRecords(&records, error)) return false;
    for (const ShapeRecord& rec : records) {
      std::string terr;
      const CoreMesh mesh = TessellateRecord(rec, 2, &terr);
      // Fail LOUD on partial export (M6): never a file missing a body.
      if (mesh.indices.empty() || mesh.positions.empty()) {
        skipped.push_back(rec.featureId);
        continue;
      }
      ExportMesh exportMesh;
      if (!WeldAndValidate(mesh, rec.featureId, &exportMesh, error)) return false;
      Lib3MF::PMeshObject obj = model->AddMeshObject();
      obj->SetName(rec.featureId + " " + rec.type);
      for (const auto& vertex : exportMesh.vertices) {
        Lib3MF::sPosition p;
        p.m_Coordinates[0] = vertex[0];
        p.m_Coordinates[1] = vertex[1];
        p.m_Coordinates[2] = vertex[2];
        obj->AddVertex(p);
      }
      for (const auto& indices : exportMesh.triangles) {
        Lib3MF::sTriangle tri;
        tri.m_Indices[0] = indices[0];
        tri.m_Indices[1] = indices[1];
        tri.m_Indices[2] = indices[2];
        obj->AddTriangle(tri);
      }
      model->AddBuildItem(obj.get(), wrapper.GetIdentityTransform());
      ++objects;
    }
    if (!skipped.empty()) {
      if (error) {
        *error = "cannot tessellate for export: " + skipped[0];
        for (size_t i = 1; i < skipped.size(); ++i)
          *error += ", " + skipped[i];
      }
      return false;
    }
    if (objects == 0) {
      if (error) *error = "nothing to export: the document has no solids";
      return false;
    }
    model->QueryWriter("3mf")->WriteToFile(path);
    return true;
  } catch (const Lib3MF::ELib3MFException& e) {
    if (error) *error = std::string("3MF export failed: ") + e.what();
    return false;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("3MF export failed: ") + f.what();
    return false;
  }
#else
  (void)path;
  if (error) *error = "3MF export requires OCCT + lib3mf (link via vcpkg)";
  return false;
#endif
}

bool ImportThreeMF(const std::string& path,
                   std::vector<std::string>* createdIds,
                   std::string* error) {
#if defined(KREODA_WITH_LIB3MF) && KREODA_WITH_OCCT
  if (path.empty()) {
    if (error) *error = "path is required";
    return false;
  }
  if (!createdIds) {
    if (error) *error = "internal error: null out-param";
    return false;
  }
  try {
    Lib3MF::CWrapper wrapper;
    Lib3MF::PModel model = wrapper.CreateModel();
    model->QueryReader("3mf")->ReadFromFile(path);
    bool unitOk = false;
    const double scale = UnitToMm(model->GetUnit(), &unitOk);
    if (!unitOk) {
      if (error) *error = "3MF has an unsupported model unit";
      return false;
    }
    Lib3MF::PMeshObjectIterator it = model->GetMeshObjects();
    int objects = 0;
    std::vector<TopoDS_Shape> solids;
    while (it->MoveNext()) {
      ++objects;
      Lib3MF::PMeshObject obj = it->GetCurrentMeshObject();
      const Lib3MF_uint32 nv = obj->GetVertexCount();
      const Lib3MF_uint32 nt = obj->GetTriangleCount();
      if (nv == 0 || nt == 0) continue;
      std::vector<float> verts(nv * 3);
      for (Lib3MF_uint32 i = 0; i < nv; ++i) {
        const Lib3MF::sPosition p = obj->GetVertex(i);
        verts[i * 3] = static_cast<float>(p.m_Coordinates[0] * scale);
        verts[i * 3 + 1] = static_cast<float>(p.m_Coordinates[1] * scale);
        verts[i * 3 + 2] = static_cast<float>(p.m_Coordinates[2] * scale);
      }
      std::vector<uint32_t> indices;
      indices.reserve(nt * 3);
      for (Lib3MF_uint32 i = 0; i < nt; ++i) {
        const Lib3MF::sTriangle t = obj->GetTriangle(i);
        indices.push_back(t.m_Indices[0]);
        indices.push_back(t.m_Indices[1]);
        indices.push_back(t.m_Indices[2]);
      }
      if (!SewTrianglesToSolids(verts, indices, &solids, error)) {
        return false;
      }
    }
    if (objects == 0) {
      if (error) *error = "3MF file contains no mesh objects: " + path;
      return false;
    }
    if (solids.empty()) {
      if (error) *error = "3MF file contains no closed solids: " + path;
      return false;
    }
    // One OCAF command for the whole import (shared helper).
    if (!CommitImportedSolids(solids, "MeshImport", "mesh-", createdIds,
                              error)) {
      return false;
    }
    return true;
  } catch (const Lib3MF::ELib3MFException& e) {
    if (error) *error = std::string("3MF import failed: ") + e.what();
    return false;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("3MF import failed: ") + f.what();
    return false;
  }
#else
  (void)path;
  (void)createdIds;
  if (error) *error = "3MF import requires OCCT + lib3mf (link via vcpkg)";
  return false;
#endif
}

}  // namespace kreoda
