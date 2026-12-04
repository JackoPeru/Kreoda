// DAG recompute dispatch (§53): one entry point rebuilding any B-Rep node
// from its current store params, without a revision bump. Keeps feature
// evaluators decoupled from each other (primitives never include extrude).

#include "features/primitives/primitives.h"

#include "features/booleans/boolean.h"
#include "features/extrusion/extrude.h"
#include "features/fillet/fillet.h"
#include "features/shell/shell.h"
#include "features/thread/thread.h"
#include "features/hole/hole.h"
#include "features/instance/instance.h"
#include "features/mirror/mirror.h"
#include "features/pattern/body_pattern.h"
#include "features/pattern/circular_body_pattern.h"
#include "features/revolve/revolve.h"
#include "features/surface/loft_sew.h"
#include "features/surface/face_thicken.h"
#include "features/surface/surface_modeling.h"
#include "features/surface/surface_sew_offset.h"
#include "features/surface/surface_thicken.h"
#include "features/surface/surface_sweep.h"
#include "features/surface/surface_trim_extend.h"
#include "features/direct/offset_face.h"
#include "features/direct/face_history.h"
#include "features/sketch/sketch_store.h"
#include "features/sketch/sketch_json.h"
#include "features/sketch/sketch_projection.h"
#include "features/datum/datum_commands.h"
#include "persistence/ocaf_live.h"
#include "model/commit.h"
#include "model/shapes.h"

#if KREODA_WITH_OCCT
#include <TopoDS_Shape.hxx>
#endif

namespace kreoda {

bool RebuildNodeFromStore(const std::string& featureId, std::string* error) {
#if KREODA_WITH_OCCT
  // Sketch nodes live in SketchStore (no B-Rep of their own): re-validate
  // by re-solving; dependent solids rebuild in their own steps (§53).
  if (DatumStore::instance().contains(featureId)) return RebuildDatumFromStore(featureId,error);
  if (SketchStore::instance().contains(featureId)) {
    SketchFeature sketch;SketchStore::instance().get(featureId,&sketch);
    if(sketch.planeKind=="Datum") {
      DatumRecord support;if(!DatumStore::instance().get(sketch.supportRef,&support)||support.kind!=DatumKind::Plane||support.status!="ok") {if(error)*error="sketch datum support is missing or broken";return false;}
      sketch.plane=support.plane;SketchStore::instance().put(sketch);
    }
    SolveResult r = SolveStoredSketch(featureId, SolveOptions{}, error);
    if(!r.ok)return false;
    SketchStore::instance().get(featureId,&sketch);
    const auto shapes = ShapeStore::instance().listInOrder();
    auto sketches = SketchStore::instance().listInOrder();
    const auto datums = DatumStore::instance().listInOrder();
    for (auto& source : sketches) if (source.id == featureId) source = sketch;
    if (!ResolveSketchProjectionGroups(
            &sketch, shapes, sketches, datums,
            OcafLive::instance().SketchProjectionSourceResolver(), "", true,
            false, nullptr, error)) return false;
    SketchStore::instance().put(sketch);
    return OcafLive::instance().UpsertSketch(featureId,SerializeSketchFeature(sketch),error);
  }
  ShapeRecord rec;
  if (!ShapeStore::instance().get(featureId, &rec)) {
    if (error) *error = "unknown feature " + featureId;
    return false;
  }
  if (rec.type == "Extrude") {
    return RebuildExtrudeFromStore(featureId, error);
  }
  if (rec.type == "Revolve") {
    return RebuildRevolveFromStore(featureId, error);
  }
  if (rec.type == "SurfaceLoftSewnSolid") {
    return RebuildSurfaceLoftSewnSolidFromStore(featureId,error);
  }
  if (rec.type == "SurfaceExtrude" || rec.type == "SurfaceRevolve" ||
      rec.type == "SurfaceLoft")
    return RebuildSurfaceFeatureFromStore(featureId,error);
  if (rec.type == "SurfaceFaceThicken") return RebuildSurfaceFaceThickenFromStore(featureId,error);
  if (rec.type == "SurfaceSew" || rec.type == "SurfaceSewnSolid" ||
      rec.type == "SurfaceOffset")
    return RebuildSurfaceSewOffsetFromStore(featureId, error);
  if (rec.type == "SurfaceSweep")
    return RebuildSurfaceSweepFromStore(featureId, error);
  if (rec.type == "SurfaceThicken")
    return RebuildSurfaceThickenFromStore(featureId, error);
  if (rec.type == "SurfaceTrim")
    return RebuildSurfaceTrimFromStore(featureId, error);
  if (rec.type == "SurfaceExtend")
    return RebuildSurfaceExtendFromStore(featureId, error);
  if (rec.type == "OutwardFacePush") return RebuildOutwardFacePushFromStore(featureId,error);
  if (rec.type == "InwardFacePocket") return RebuildInwardFacePocketFromStore(featureId,error);
  if (rec.type == "MoveFace") return RebuildMoveFaceFromStore(featureId,error);
  if (rec.type == "OffsetFace") return RebuildOffsetFaceFromStore(featureId,error);
  if (rec.type == "DeleteFace") return RebuildDeleteFaceFromStore(featureId,error);
  if (rec.type == "ReplaceFace") return RebuildReplaceFaceFromStore(featureId,error);
  if (rec.type == "Union" || rec.type == "Subtract" ||
      rec.type == "Intersect") {
    return RebuildBooleanFromStore(featureId, error);
  }
  if (rec.type == "Hole") {
    return RebuildHoleFromStore(featureId, error);
  }
  if (rec.type == "HolePattern") {
    return RebuildHolePatternFromStore(featureId, error);
  }
  if (rec.type == "Fillet" || rec.type == "Chamfer") {
    return RebuildFilletFromStore(featureId, error);
  }
  if (rec.type == "Shell") return RebuildShellFromStore(featureId, error);
  if (rec.type == "Thread") return RebuildThreadFromStore(featureId, error);
  if (rec.type == "Instance") {
    return RebuildInstanceFromStore(featureId, error);
  }
  if (rec.type == "Mirror") {
    return RebuildMirrorFromStore(featureId, error);
  }
  if (rec.type == "BodyPattern") {
    return RebuildBodyPatternFromStore(featureId, error);
  }
  if (rec.type == "CircularBodyPattern") {
    return RebuildCircularBodyPatternFromStore(featureId, error);
  }
  TopoDS_Shape shape;
  bool built = false;
  if (rec.type == "Box" && rec.paramsMm.size() == 3) {
    built = BuildBoxShape(rec.paramsMm[0], rec.paramsMm[1], rec.paramsMm[2],
                          &shape, error);
  } else if (rec.type == "Cylinder" && rec.paramsMm.size() == 2) {
    built = BuildCylinderShape(rec.paramsMm[0], rec.paramsMm[1], &shape,
                               error);
  } else if (rec.type == "Sphere" && rec.paramsMm.size() == 1) {
    built = BuildSphereShape(rec.paramsMm[0], &shape, error);
  } else {
    if (error) *error = "cannot rebuild " + rec.type;
    return false;
  }
  if (!built) return false;  // old geometry untouched on failure (§41)
  return CommitShape(featureId, rec.type, rec.paramsMm, rec.dependsOn, rec.refExtra, shape,
                     nullptr, false, error);
#else
  (void)featureId;
  if (error) *error = "rebuild requires OCCT (link via vcpkg)";
  return false;
#endif
}

}  // namespace kreoda
