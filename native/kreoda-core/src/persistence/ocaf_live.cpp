#include "protocol/json_fields.h"
#include "features/datum/datum_json.h"
#include "ocaf_live.h"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <map>
#include <regex>
#include <set>
#include <sstream>

#include "../diagnostics/log.h"
#include "../document/document_store.h"
#include "../expressions/expressions.h"
#include "../features/sketch/sketch_json.h"
#include "../features/sketch/sketch_projection.h"
#include "../features/sketch/projected_geometry.h"
#include "../features/sketch/sketch_face.h"
#include "../features/hole/hole.h"
#include "../features/sketch/sketch_store.h"
#include "../model/body.h"
#include "../model/feature_graph.h"
#include "../model/geometry_kind.h"

#if KREODA_WITH_OCCT
#include <BinXCAFDrivers.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepBndLib.hxx>
#include <BRepGProp.hxx>
#include <Bnd_Box.hxx>
#include <GProp_GProps.hxx>
#include <PCDM.hxx>
#include <PCDM_StoreStatus.hxx>
#include <Standard_Failure.hxx>
#include <TCollection_AsciiString.hxx>
#include <TCollection_ExtendedString.hxx>
#include <TDF_ChildIterator.hxx>
#include <TDF_Label.hxx>
#include <TDF_Tool.hxx>
#include <TNaming_Builder.hxx>
#include <TNaming_NamedShape.hxx>
#include <TNaming_Selector.hxx>
#include <TNaming_Tool.hxx>
#include <TDataStd_Comment.hxx>
#include <TDataStd_Name.hxx>
#include <TDocStd_Application.hxx>
#include <TDocStd_Document.hxx>
#include <TopAbs_ShapeEnum.hxx>
#include <TopExp_Explorer.hxx>
#include <TopExp.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <XCAFDoc_DocumentTool.hxx>
#include <XCAFDoc_ShapeTool.hxx>

#include "../topology/face_roles.h"
#endif

namespace kreoda {

OcafLive& OcafLive::instance() {
  static OcafLive live;
  return live;
}

#if KREODA_WITH_OCCT
namespace {
bool FindMetadataRoot(const TDF_Label& main, const char* rootName, TDF_Label* out, std::string* error);
bool FindSketchesRoot(const TDF_Label& main, TDF_Label* out,
                      std::string* error);
}

struct OcafLive::Ocaf {
  Handle(TDocStd_Application) app;
  Handle(TDocStd_Document) doc;
  Handle(XCAFDoc_ShapeTool) shapes;
  TDF_Label selectionsRoot;
  TDF_Label sketchesRoot;
  TDF_Label datumsRoot;
  TDF_Label expressionsRoot;
  TDF_Label projectionBindingsRoot;
  std::map<std::string, TDF_Label> featureLabels;
  std::map<std::string, TDF_Label> sketchLabels;
  std::map<std::string, TDF_Label> datumLabels;
  std::map<std::string, TDF_Label> expressionLabels;

  bool AdoptMetadataRoots(std::string* error) {
    selectionsRoot.Nullify();
    sketchesRoot.Nullify();
    datumsRoot.Nullify();
    expressionsRoot.Nullify();
    projectionBindingsRoot.Nullify();
    if (!FindSketchesRoot(doc->Main(), &sketchesRoot, error) ||
        !FindMetadataRoot(doc->Main(), "Datums", &datumsRoot, error)) return false;
    for (TDF_ChildIterator it(doc->Main(), Standard_False); it.More(); it.Next()) {
      Handle(TDataStd_Name) name;
      if (!it.Value().FindAttribute(TDataStd_Name::GetID(), name)) continue;
      TCollection_AsciiString text(name->Get(), '?');
      const std::string value = text.ToCString();
      if (value == "Selections") selectionsRoot = it.Value();
      else if (value == "Expressions") expressionsRoot = it.Value();
      else if (value == "ProjectionBindings") projectionBindingsRoot = it.Value();
    }
    // Older documents put selections on XCAF's Shapes label. Preserve their
    // label entries and repair checks; never retain Reset's closed-document label.
    if (selectionsRoot.IsNull()) {
      for (TDF_ChildIterator it(shapes->Label(), Standard_False); it.More(); it.Next()) {
        Handle(TDataStd_Comment) comment;
        if (!it.Value().FindAttribute(TDataStd_Comment::GetID(), comment)) continue;
        TCollection_AsciiString text(comment->Get(), '?');
        const std::string ref = text.ToCString();
        const auto cut = ref.find('|');
        if (cut != std::string::npos && cut + 1 < ref.size() &&
            ref[cut + 1] >= 'a' && ref[cut + 1] <= 'z' &&
            ref.find('|', cut + 1) == std::string::npos &&
            featureLabels.count(ref.substr(0, cut))) {
          selectionsRoot = shapes->Label();
          break;
        }
      }
    }
    const auto folder = [&](TDF_Label& label, int tag, const char* name) {
      if (!label.IsNull()) return;
      label = doc->Main().FindChild(tag);
      TDataStd_Name::Set(label, name);
    };
    folder(selectionsRoot, 1001, "Selections");
    folder(sketchesRoot, 1002, "Sketches");
    folder(datumsRoot, 1004, "Datums");
    folder(expressionsRoot, 1003, "Expressions");
    folder(projectionBindingsRoot, 1005, "ProjectionBindings");
    return true;
  }

  ~Ocaf() {
    // OCAF's application directory and each document hold one another.
    // Releasing our handles alone leaves the documents and their meshes alive.
    if (app.IsNull()) return;
    try {
      while (app->NbDocuments() > 0) app->Close(app->GetDocument(1));
    } catch (const Standard_Failure& f) {
      LogCore(std::string("ocaf: document close failed: ") + f.what());
    }
  }
};

namespace {

std::string EncodeParams(const std::string& type,
                         const std::vector<double>& params,
                         const std::vector<std::string>& deps,
                         const std::string& refExtra) {
  std::ostringstream os;
  os << std::setprecision(17);  // full round-trip precision, not 6-digit
  os << type;
  for (double p : params) {
    os << "|";
    os << p;
  }
  std::string s = os.str();
  if (!deps.empty()) {
    s += "|@deps=";
    for (size_t i = 0; i < deps.size(); ++i) {
      if (i) s += ",";
      s += deps[i];
    }
  }
  if (!refExtra.empty()) {
    s += "|@ref=";
    s += refExtra;
  }
  return s;
}

bool DecodeParams(const std::string& s, std::string* type,
                  std::vector<double>* params,
                  std::vector<std::string>* deps, std::string* refExtra) {
  const size_t pos = s.find('|');
  if (pos == std::string::npos) {
    // Bare type with no params (tolerated for forward-compat).
    *type = s;
    params->clear();
    if (deps) deps->clear();
    return !type->empty();
  }
  *type = s.substr(0, pos);
  params->clear();
  if (deps) deps->clear();
  if (refExtra) refExtra->clear();
  size_t start = pos + 1;
  while (start <= s.size()) {
    const size_t end = s.find('|', start);
    const std::string tok = s.substr(
        start, end == std::string::npos ? end : end - start);
    if (tok.rfind("@deps=", 0) == 0) {
      if (deps) {
        const std::string list = tok.substr(6);
        size_t ds = 0;
        while (ds <= list.size()) {
          const size_t de = list.find(',', ds);
          const std::string d = list.substr(
              ds, de == std::string::npos ? de : de - ds);
          if (!d.empty()) deps->push_back(d);
          if (de == std::string::npos) break;
          ds = de + 1;
        }
      }
    } else if (!tok.empty()) {
      if (tok.rfind("@ref=", 0) == 0) {
        // Consumed by the ref pass below; not a numeric param.
      } else {
        try {
          size_t idx = 0;
          const double val = std::stod(tok, &idx);
          if (idx != tok.size() || !std::isfinite(val)) return false;
          params->push_back(val);
        } catch (...) {
          return false;
        }
      }
    }
    if (end == std::string::npos) break;
    start = end + 1;
  }
  // @ref= may contain '=' padding? No — refExtra holds roles/ids without '|';
  // a second pass extracts it (kept separate for clarity, single scan above
  // already consumed all tokens; re-scan for the ref token).
  if (refExtra) {
    const std::string marker = "|@ref=";
    const size_t rp = s.find(marker);
    if (rp != std::string::npos) {
      size_t re = s.find('|', rp + marker.size());
      *refExtra = s.substr(rp + marker.size(),
                           re == std::string::npos ? re : re - rp - marker.size());
    }
  }
  return !type->empty();
}

std::string ExtToAscii(const TCollection_ExtendedString& xs) {
  std::string out;
  out.reserve(static_cast<size_t>(xs.Length()));
  for (Standard_Integer i = 1; i <= xs.Length(); ++i) {
    const Standard_ExtCharacter c = xs.Value(i);
    out.push_back(c < 128 ? static_cast<char>(c) : '?');
  }
  return out;
}

struct StagedSketch {
  std::string id;
  std::string json;
  SketchFeature feature;
  TDF_Label label;
};

bool FindMetadataRoot(const TDF_Label& main, const char* rootName, TDF_Label* out,
                      std::string* error) {
  if (!out) {
    if (error) *error = "OCAF sketch metadata root output is missing";
    return false;
  }
  out->Nullify();
  for (TDF_ChildIterator it(main, Standard_False); it.More(); it.Next()) {
    Handle(TDataStd_Name) name;
    if (it.Value().FindAttribute(TDataStd_Name::GetID(), name) &&
        ExtToAscii(name->Get()) == rootName) {
      if (!out->IsNull()) {
        out->Nullify();
        if (error) *error = std::string("OCAF metadata has duplicate ") + rootName + " roots";
        return false;
      }
      *out = it.Value();
    }
  }
  return true;
}

bool FindSketchesRoot(const TDF_Label& main,TDF_Label* out,std::string* error) {
  return FindMetadataRoot(main,"Sketches",out,error);
}

bool StageSketches(const TDF_Label& main, std::vector<StagedSketch>* out,
                   std::string* error) {
  if (!out) {
    if (error) *error = "OCAF: missing sketch staging output";
    return false;
  }
  TDF_Label root;
  if (!FindSketchesRoot(main, &root, error)) return false;
  std::vector<StagedSketch> staged;
  std::map<std::string, bool> seen;
  if (!root.IsNull()) {
    for (TDF_ChildIterator it(root, Standard_False); it.More(); it.Next()) {
      Handle(TDataStd_Name) name;
      Handle(TDataStd_Comment) comment;
      if (!it.Value().FindAttribute(TDataStd_Name::GetID(), name) ||
          !it.Value().FindAttribute(TDataStd_Comment::GetID(), comment)) {
        continue;
      }
      StagedSketch record;
      record.id = ExtToAscii(name->Get());
      record.json = ExtToAscii(comment->Get());
      if (record.id.empty()) continue;
      std::string parseError;
      if (!ParseSketchFeature(record.json, &record.feature, &parseError)) {
        if (error) {
          *error = "OCAF sketch " + record.id + " is invalid: " + parseError;
        }
        return false;
      }
      if (record.feature.id != record.id) {
        if (error) {
          *error = "OCAF sketch " + record.id +
                   " has mismatched feature id " + record.feature.id;
        }
        return false;
      }
      if (seen.find(record.id) != seen.end()) {
        if (error) *error = "OCAF has duplicate sketch label " + record.id;
        return false;
      }
      seen[record.id] = true;
      record.label = it.Value();
      staged.push_back(std::move(record));
    }
  }
  *out = std::move(staged);
  return true;
}

// See RecordFromLabel: some solid feature labels resolve to compounds of
// generated faces after resync. Keep the existing solid recovery behavior,
// while allowing only canonical surface feature records and actual surface
// Instance B-Reps to survive the faces-only cull.
TopoDS_Shape ResolveSolid(const TopoDS_Shape& shape, bool* culled) {
  if (culled) *culled = false;
  if (shape.IsNull()) return shape;
  if (shape.ShapeType() == TopAbs_SOLID) return shape;
  TopoDS_Shape found;
  int count = 0;
  for (TopExp_Explorer ex(shape, TopAbs_SOLID); ex.More(); ex.Next()) {
    if (++count > 1) return shape;  // exotic: leave untouched
    found = ex.Current();
  }
  if (count == 1) return found;
  if (culled) *culled = true;
  return TopoDS_Shape();
}

ShapeRecord RecordFromLabel(const TDF_Label& label,
                            const Handle(XCAFDoc_ShapeTool)& shapes) {
  ShapeRecord rec;
  // Name+Comment first: selection labels (TNaming_Selector references) carry
  // no Name and are skipped silently here — they must not trip the
  // faces-only cull below (a bare face legitimately holds no solids).
  Handle(TDataStd_Name) name;
  Handle(TDataStd_Comment) comment;
  if (!label.FindAttribute(TDataStd_Name::GetID(), name) ||
      !label.FindAttribute(TDataStd_Comment::GetID(), comment)) {
    return rec;
  }
  std::string type;
  std::vector<double> params;
  std::vector<std::string> deps;
  std::string refExtra;
  if (!DecodeParams(ExtToAscii(comment->Get()), &type, &params, &deps,
                    &refExtra)) {
    return rec;
  }
  // Phase 10 (torture find): a solid feature label carrying per-face TNaming
  // evolution can resolve through GetShape to a compound of faces rather
  // than the solid. Keep unwrapping the single solid for legacy/solid types.
  // Surface features deliberately have no solid: retain their valid face or
  // shell B-Rep, and do the same for an Instance only when its actual shape is
  // surface topology. Unknown and legacy faces-only shapes remain culled.
  bool culled = false;
  const TopoDS_Shape storedShape = shapes->GetShape(label);
  TopoDS_Shape shape;
  const bool canonicalSurface = IsSurfaceFeatureType(type);
  const bool surfaceInstance = type == "Instance" &&
                               HasSurfaceTopology(storedShape);
  if (canonicalSurface || surfaceInstance) {
    if (!HasSurfaceTopology(storedShape) ||
        !BRepCheck_Analyzer(storedShape).IsValid()) {
      LogCore("ocaf: rejecting invalid faces-only surface record " + type);
      return rec;
    }
    shape = storedShape;
  } else {
    shape = ResolveSolid(storedShape, &culled);
  }
  if (culled) {
    LogCore("ocaf: culling faces-only compound (no solid to adopt)");
    return rec;
  }
  if (shape.IsNull()) return rec;
  rec.featureId = ExtToAscii(name->Get());
  if (rec.featureId.empty()) return rec;
  rec.type = type;
  rec.paramsMm = params;
  rec.dependsOn = deps;
  rec.refExtra = refExtra;
  if (rec.type == "HolePattern" && rec.paramsMm.size() == 2) {
    // Add only derived metadata in memory; opening does not rewrite the file
    // or create an Undo step. Corrupt records retain their repair state.
    NormalizeHolePatternParams(rec.refExtra, &rec.paramsMm, nullptr);
  }
  rec.shape = shape;
  const bool isSurface = canonicalSurface ||
                         (type == "Instance" && HasSurfaceTopology(shape));
  if (isSurface) {
    rec.volumeMm3 = 0;
  } else {
    GProp_GProps props;
    BRepGProp::VolumeProperties(shape, props);
    rec.volumeMm3 = props.Mass();
  }
  Bnd_Box box;
  if (isSurface) BRepBndLib::AddOptimal(shape, box);
  else BRepBndLib::Add(shape, box);
  box.Get(rec.bboxMm[0], rec.bboxMm[1], rec.bboxMm[2], rec.bboxMm[3],
          rec.bboxMm[4], rec.bboxMm[5]);
  return rec;
}

bool InstanceGeometryMatchesPrototype(const ShapeRecord& record,
                                      const std::string& prototypeType) {
  return IsSurfaceFeatureType(prototypeType)
      ? HasSurfaceTopology(record.shape)
      : HasSolidTopology(record.shape) && !HasFreeSurfaceTopology(record.shape);
}

std::vector<ShapeRecord> DatumShapeSources(const TDF_Label& main) {
  const auto tool=XCAFDoc_DocumentTool::ShapeTool(main); NCollection_Sequence<TDF_Label> labels; tool->GetFreeShapes(labels);
  std::vector<ShapeRecord> candidates, result;
  std::map<std::string, const ShapeRecord*> recordsById;
  for(int i=1;i<=labels.Length();++i) { auto record=RecordFromLabel(labels.Value(i),tool); if(record.featureId.empty()||record.shape.IsNull()||!BRepCheck_Analyzer(record.shape).IsValid()) continue; candidates.push_back(std::move(record)); }
  for (const auto& record : candidates) recordsById[record.featureId] = &record;
  for(const auto& record:candidates) {
    if(record.type=="Instance") {
      if(record.dependsOn.size()!=1||record.dependsOn[0]==record.featureId) continue;
      const auto target=recordsById.find(record.dependsOn[0]);
      if(target==recordsById.end()||target->second->type=="Instance"||
         !InstanceGeometryMatchesPrototype(record,target->second->type)) continue;
    }
    result.push_back(record);
  }
  return result;
}

std::string ProjectionSelectionContext(const std::string& sketchId,
                                      const std::string& groupId,
                                      const std::string& sourceIdentity,
                                      const std::string& featureId,
                                      const std::string& persistentEdgeId) {
  return Json{{"kind", "sketchProjection"}, {"sketchId", sketchId},
              {"groupId", groupId}, {"sourceIdentity", sourceIdentity},
              {"featureId", featureId},
              {"persistentEdgeId", persistentEdgeId}}.dump();
}

bool ResolveCheckedSelection(const TDF_Label& main, const char* rootName,
                             const std::string& entry,
                             const std::string& expectedContext,
                             TopAbs_ShapeEnum expectedType,
                             TopoDS_Shape* out, std::string* error,
                             bool followEvolution = false);

ProjectionSelectionResolver ProjectionResolverFor(const TDF_Label& main) {
  return [main](const std::string& entry, const std::string& sketchId,
                const std::string& groupId, const std::string& sourceIdentity,
                const std::string& featureId,
                const std::string& persistentEdgeId, TopoDS_Edge* out,
                std::string* error) {
    TopoDS_Shape selected;
    const std::string context = ProjectionSelectionContext(
        sketchId, groupId, sourceIdentity, featureId, persistentEdgeId);
    if (!ResolveCheckedSelection(main, "ProjectionBindings", entry, context,
                                 TopAbs_EDGE, &selected, error)) return false;
    if (out) *out = TopoDS::Edge(selected);
    return true;
  };
}

bool ResolveCheckedSelection(const TDF_Label& main, const char* rootName,
                             const std::string& entry,
                             const std::string& expectedContext,
                             TopAbs_ShapeEnum expectedType,
                             TopoDS_Shape* out, std::string* error,
                             bool followEvolution) {
  try {
    if (!out) throw std::runtime_error("selection output is missing");
    if (entry.empty() || entry.size() > 128 ||
        entry.find_first_not_of("0123456789:") != std::string::npos)
      throw std::runtime_error("invalid selection entry");
    TDF_Label root, label;
    if (!FindMetadataRoot(main, rootName, &root, error)) return false;
    TDF_Tool::Label(main.Data(), TCollection_AsciiString(entry.c_str()), label,
                    Standard_False);
    Handle(TDataStd_Comment) comment;
    Handle(TNaming_NamedShape) named;
    if (root.IsNull() || label.IsNull() || label.Father() != root ||
        !label.FindAttribute(TDataStd_Comment::GetID(), comment) ||
        ExtToAscii(comment->Get()) != expectedContext ||
        !label.FindAttribute(TNaming_NamedShape::GetID(), named) || named.IsNull())
      throw std::runtime_error("selection is missing or belongs to another context");
    TopoDS_Shape candidate = followEvolution
        ? TNaming_Tool::CurrentShape(named) : TNaming_Tool::GetShape(named);
    if (!candidate.IsNull() && candidate.ShapeType() == TopAbs_COMPOUND) {
      TopTools_IndexedMapOfShape entities;
      TopExp::MapShapes(candidate, expectedType, entities);
      if (entities.Extent() != 1)
        throw std::runtime_error("selection is ambiguous: " +
                                 std::to_string(entities.Extent()) +
                                 " native entities");
      candidate = entities.FindKey(1);
    }
    if (candidate.IsNull() || candidate.ShapeType() != expectedType)
      throw std::runtime_error("selection has the wrong topology kind");
    *out = candidate;
    if (error) error->clear();
    return true;
  } catch (const Standard_Failure& failure) {
    if (error) *error = failure.what();
    return false;
  } catch (const std::exception& failure) {
    if (error) *error = failure.what();
    return false;
  }
}

bool BindCheckedSelection(const TDF_Label& root, const TopoDS_Shape& owner,
                          const TopoDS_Shape& picked,
                          const std::string& context, TDF_Label* labelOut,
                          std::string* entryOut, std::string* error) {
  try {
    if (root.IsNull() || owner.IsNull() || picked.IsNull() || !labelOut ||
        !entryOut)
      throw std::runtime_error("selection binding context is incomplete");
    if (picked.ShapeType() != TopAbs_EDGE && picked.ShapeType() != TopAbs_FACE)
      throw std::runtime_error("selection must be a native edge or face");
    TDF_Label label = labelOut->IsNull() ? root.NewChild() : *labelOut;
    TNaming_Selector selector(label);
    // OCCT's geometry-first path faults on Boolean-result sources when
    // orientation preservation is also enabled. Keep orientation and use the
    // exact selected subshape below.
    if (!selector.Select(picked, owner, false, true))
      throw std::runtime_error("TNaming could not bind native selection");
    // Preserve the exact picked entity in the named shape. OCCT's selector
    // migration branch can otherwise publish the full context compound.
    TNaming_Builder selected(label);
    selected.Select(picked, picked);
    TDataStd_Comment::Set(label, TCollection_AsciiString(context.c_str()));
    TCollection_AsciiString entry;
    TDF_Tool::Entry(label, entry);
    *labelOut = label;
    *entryOut = entry.ToCString();
    if (error) error->clear();
    return true;
  } catch (const Standard_Failure& failure) {
    if (error) *error = failure.what();
    return false;
  } catch (const std::exception& failure) {
    if (error) *error = failure.what();
    return false;
  }
}

DatumSelectionResolver DatumResolverFor(const TDF_Label& main) {
  return [main](const std::string& entry,const std::string& datumId,const std::string& featureId,
                const std::string& role,bool edge,TopoDS_Shape* out,std::string* error) {
    return ResolveCheckedSelection(
        main, "Selections", entry,
        datumId + "|" + featureId + "|" + (edge ? "edge" : "face") + "|" + role,
        edge ? TopAbs_EDGE : TopAbs_FACE, out, error);
  };
}
bool StageDatums(const TDF_Label& main,const std::vector<StagedSketch>& sketches,
                 std::vector<ShapeRecord>* shapeSourcesOut,
                 std::vector<DatumRecord>* out,std::string* error) {
  TDF_Label root; if(!FindMetadataRoot(main,"Datums",&root,error)) return false;
  std::vector<std::string> records; std::vector<SketchFeature> sketchRecords;
  if(!root.IsNull()) for(TDF_ChildIterator it(root,Standard_False);it.More();it.Next()) {
    Handle(TDataStd_Name) name; Handle(TDataStd_Comment) comment;
    const bool hasName=it.Value().FindAttribute(TDataStd_Name::GetID(),name),hasComment=it.Value().FindAttribute(TDataStd_Comment::GetID(),comment);
    if(!hasName&&!hasComment) continue;
    if(!hasName||!hasComment) { if(error)*error="OCAF datum label is incomplete";return false; }
    const auto text=ExtToAscii(comment->Get()); const auto json=parse_json_object(text);
    if(!json.is_object()||!json.contains("featureId")||!json.at("featureId").is_string()||json.at("featureId").get<std::string>()!=ExtToAscii(name->Get())) { if(error)*error="OCAF datum label has mismatched featureId";return false; }
    records.push_back(text);
  }
  for(const auto& sketch:sketches) sketchRecords.push_back(sketch.feature);
  auto shapeSources = DatumShapeSources(main);
  if(!ParseDatumDefinitions(records,shapeSources,sketchRecords,out,error,DatumResolverFor(main)))return false;
  // Persistence must not publish a stale saved frame. Candidate datum edits
  // validate support in ParseDatumDefinitions, then rebuild their sketches.
  for(const auto& sketch:sketchRecords) if(sketch.planeKind=="Datum") {
    const auto support=std::find_if(out->begin(),out->end(),[&](const DatumRecord& datum){return datum.featureId==sketch.supportRef;});
    if(support==out->end()) { if(error)*error="missing incoming sketch support";return false; }
    for(int i=0;i<3;++i) if(std::fabs(sketch.plane.origin[i]-support->plane.origin[i])>1e-7||
      std::fabs(sketch.plane.xAxis[i]-support->plane.xAxis[i])>1e-9||
      std::fabs(sketch.plane.yAxis[i]-support->plane.yAxis[i])>1e-9||
      std::fabs(sketch.plane.normal[i]-support->plane.normal[i])>1e-9) {
      if(error)*error="sketch "+sketch.id+" frame disagrees with incoming DatumPlane "+sketch.supportRef;
      return false;
    }
  }
  if (shapeSourcesOut) *shapeSourcesOut = std::move(shapeSources);
  return true;
}

bool StageProjectionGroups(const TDF_Label& main,
                           std::vector<StagedSketch>* sketches,
                           const std::vector<ShapeRecord>& shapes,
                           const std::vector<DatumRecord>& datums,
                           std::string* error) {
  if (!sketches) {
    if (error) *error = "OCAF projection staging output is missing";
    return false;
  }
  FeatureGraph graph;
  for (const auto& shape : shapes) graph.addFeature(shape.featureId, shape.dependsOn);
  for (const auto& sketch : *sketches)
    graph.addFeature(sketch.id, SketchDependencies(sketch.feature));
  for (const auto& datum : datums) graph.addFeature(datum.featureId, datum.dependsOn);
  std::vector<std::string> order;
  if (!graph.dirtyOrder(&order, error)) return false;
  for (const auto& id : order) {
    const auto target = std::find_if(sketches->begin(), sketches->end(),
        [&](const StagedSketch& item) { return item.id == id; });
    if (target == sketches->end()) continue;
    std::vector<SketchFeature> sourceSketches;
    sourceSketches.reserve(sketches->size());
    for (const auto& item : *sketches) sourceSketches.push_back(item.feature);
    if (!ResolveSketchProjectionGroups(
            &target->feature, shapes, sourceSketches, datums,
            ProjectionResolverFor(main), "", true, true, nullptr, error))
      return false;
  }
  return true;
}

}  // namespace
#endif

void OcafLive::Reset() {
#if KREODA_WITH_OCCT
  delete ocaf_;
  ocaf_ = new Ocaf();
  ocaf_->app = new TDocStd_Application;
  BinXCAFDrivers::DefineFormat(ocaf_->app);
  ocaf_->app->NewDocument("BinXCAF", ocaf_->doc);
  // Undo is disabled by default in OCAF — one delta per command, cap 100.
  ocaf_->doc->SetUndoLimit(100);
  ocaf_->doc->ClearUndos();
  ocaf_->doc->ClearRedos();
  ocaf_->shapes = XCAFDoc_DocumentTool::ShapeTool(ocaf_->doc->Main());
  // XCAF owns Main's tags 1..10; NewChild's tag source can reuse tag 1.
  ocaf_->selectionsRoot = ocaf_->doc->Main().FindChild(1001);
  TDataStd_Name::Set(ocaf_->selectionsRoot, "Selections");
  ocaf_->sketchesRoot = ocaf_->doc->Main().FindChild(1002);
  TDataStd_Name::Set(ocaf_->sketchesRoot, "Sketches");
  ocaf_->datumsRoot = ocaf_->doc->Main().FindChild(1004);
  TDataStd_Name::Set(ocaf_->datumsRoot, "Datums");
  ocaf_->expressionsRoot = ocaf_->doc->Main().FindChild(1003);
  TDataStd_Name::Set(ocaf_->expressionsRoot, "Expressions");
  ocaf_->projectionBindingsRoot = ocaf_->doc->Main().FindChild(1005);
  TDataStd_Name::Set(ocaf_->projectionBindingsRoot, "ProjectionBindings");
#endif
  // A fresh document owns no transaction (crash-safe by construction:
  // Reset drops the OCAF doc, so no half-open command can survive it).
  joinTxn_ = false;
  txnTainted_ = false;
  txnOwner_.clear();
}

bool OcafLive::BeginCommand(std::string* error) {
#if KREODA_WITH_OCCT
  // §11.12: inside a session transaction every feature op joins the one
  // open OCAF command instead of opening its own (one Undo step for N ops).
  if (joinTxn_) {
    txnLastActivity_ = std::chrono::steady_clock::now();
    return true;
  }
  if (!ocaf_ || ocaf_->doc.IsNull()) Reset();
  if (ocaf_->doc->HasOpenCommand()) {
    if (error) *error = "nested OCAF command (single queue, §40)";
    return false;
  }
  // OCAF invalidates Redo only when a changed command commits. Opening or
  // aborting an attempted edit must preserve the user's existing Redo.
  ocaf_->doc->OpenCommand();
  return true;
#else
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::CommitCommand(bool* hadDelta, std::string* error) {
#if KREODA_WITH_OCCT
  // §11.12: joined ops defer the real commit to CommitTransaction.
  if (joinTxn_) {
    if (hadDelta) *hadDelta = false;
    return true;
  }
  if (!ocaf_ || !ocaf_->doc->HasOpenCommand()) {
    if (error) *error = "no open OCAF command";
    return false;
  }
  const bool added = ocaf_->doc->CommitCommand();
  if (hadDelta) *hadDelta = added;
  return true;
#else
  (void)hadDelta;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

void OcafLive::AbortCommand() {
#if KREODA_WITH_OCCT
  // §11.12: a failed step inside a transaction must NOT abort the whole
  // command (the client decides commit vs rollback); it only taints, so a
  // later commit auto-rolls-back instead of silently keeping partial work.
  // Store-level pre-images are still restored by the failing op itself.
  if (joinTxn_) {
    txnTainted_ = true;
    return;
  }
  if (ocaf_ && ocaf_->doc->HasOpenCommand()) ocaf_->doc->AbortCommand();
#endif
}

bool OcafLive::BeginTransaction(const std::string& transactionId,
                                std::string* error) {
#if KREODA_WITH_OCCT
  if (transactionId.empty()) {
    if (error) *error = "transactionId is required";
    return false;
  }
  if (joinTxn_) {
    if (error) {
      *error = "transaction already open (" + txnOwner_ +
               ") — commit or roll it back first";
    }
    return false;
  }
  if (!ocaf_ || ocaf_->doc.IsNull()) Reset();
  if (ocaf_->doc->HasOpenCommand()) {
    if (error) *error = "nested OCAF command (single queue, §40)";
    return false;
  }
  // Commit owns Redo invalidation; an aborted transaction preserves it.
  ocaf_->doc->OpenCommand();
  joinTxn_ = true;
  txnTainted_ = false;
  txnOwner_ = transactionId;
  txnLastActivity_ = std::chrono::steady_clock::now();
  return true;
#else
  (void)transactionId;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::CommitTransaction(const std::string& transactionId,
                                 bool* hadDelta, std::string* error) {
#if KREODA_WITH_OCCT
  if (!joinTxn_) {
    if (error) *error = "no open transaction";
    return false;
  }
  if (transactionId != txnOwner_) {
    if (error) *error = "not the transaction owner";
    return false;
  }
  joinTxn_ = false;
  const bool tainted = txnTainted_;
  txnTainted_ = false;
  txnOwner_.clear();
  if (tainted) {
    // A step failed mid-transaction: never commit partial work — roll the
    // whole command back and say so honestly.
    if (ocaf_ && ocaf_->doc->HasOpenCommand()) ocaf_->doc->AbortCommand();
    std::string rsErr;
    ResyncStore(&rsErr);
    if (error) *error = "transaction had a failed step — rolled back";
    if (hadDelta) *hadDelta = false;
    return false;
  }
  if (!ocaf_ || !ocaf_->doc->HasOpenCommand()) {
    if (error) *error = "no open OCAF command";
    return false;
  }
  const bool added = ocaf_->doc->CommitCommand();
  if (hadDelta) *hadDelta = added;
  return true;
#else
  (void)transactionId;
  (void)hadDelta;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::RollbackTransaction(const std::string& transactionId,
                                   std::string* error) {
#if KREODA_WITH_OCCT
  if (!joinTxn_) {
    if (error) *error = "no open transaction";
    return false;
  }
  if (transactionId != txnOwner_) {
    if (error) *error = "not the transaction owner";
    return false;
  }
  joinTxn_ = false;
  txnTainted_ = false;
  txnOwner_.clear();
  if (ocaf_ && ocaf_->doc->HasOpenCommand()) ocaf_->doc->AbortCommand();
  // Uncommitted store puts from joined ops must go too: rebuild the store
  // (and label maps) from the live doc like any other abort path (C7).
  if (!ResyncStore(error)) return false;
  return true;
#else
  (void)transactionId;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::ExpireStaleTransaction() {
  if (!joinTxn_) return false;
  if (std::chrono::steady_clock::now() - txnLastActivity_ <= txnTimeout_) {
    return false;
  }
  const std::string owner = txnOwner_;
  std::string err;
  return RollbackTransaction(owner, &err);
}

void OcafLive::ForceAbortOpenCommand() {
#if KREODA_WITH_OCCT
  if (joinTxn_) {
    txnTainted_ = true;
    return;
  }
  if (ocaf_ && !ocaf_->doc.IsNull() && ocaf_->doc->HasOpenCommand()) {
    ocaf_->doc->AbortCommand();
    std::string rsErr;
    ResyncStore(&rsErr);
  }
#endif
}

void OcafLive::ForgetFeatures(const std::vector<std::string>& featureIds) {
#if KREODA_WITH_OCCT
  if (!ocaf_) return;
  for (const auto& fid : featureIds) {
    ocaf_->featureLabels.erase(fid);
    ocaf_->expressionLabels.erase(fid);
    ocaf_->sketchLabels.erase(fid);
    ocaf_->datumLabels.erase(fid);
  }
#else
  (void)featureIds;
#endif
}

bool OcafLive::Undo(std::string* error) {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->doc.IsNull()) {
    if (error) *error = "no live document";
    return false;
  }
  if (ocaf_->doc->GetAvailableUndos() == 0) {
    if (error) *error = "nothing to undo";
    return false;
  }
  if (!ocaf_->doc->Undo()) {
    if (error) *error = "OCAF undo failed";
    return false;
  }
  return ResyncStore(error);
#else
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::Redo(std::string* error) {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->doc.IsNull()) {
    if (error) *error = "no live document";
    return false;
  }
  if (ocaf_->doc->GetAvailableRedos() == 0) {
    if (error) *error = "nothing to redo";
    return false;
  }
  if (!ocaf_->doc->Redo()) {
    if (error) *error = "OCAF redo failed";
    return false;
  }
  return ResyncStore(error);
#else
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

int OcafLive::AvailableUndos() const {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->doc.IsNull()) return 0;
  return ocaf_->doc->GetAvailableUndos();
#else
  return 0;
#endif
}

int OcafLive::AvailableRedos() const {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->doc.IsNull()) return 0;
  return ocaf_->doc->GetAvailableRedos();
#else
  return 0;
#endif
}

bool OcafLive::ResyncStore(std::string* error) {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->doc.IsNull()) {
    if (error) *error = "no live document";
    return false;
  }
  std::vector<StagedSketch> stagedSketches;
  if (!StageSketches(ocaf_->doc->Main(), &stagedSketches, error)) {
    return false;
  }
  std::vector<DatumRecord> stagedDatums;
  std::vector<ShapeRecord> stagedShapes;
  if (!StageDatums(ocaf_->doc->Main(), stagedSketches, &stagedShapes,
                   &stagedDatums, error)) return false;
  if (!StageProjectionGroups(ocaf_->doc->Main(), &stagedSketches,
                             stagedShapes, stagedDatums, error)) return false;
  if (!ocaf_->AdoptMetadataRoots(error)) return false;
  ocaf_->shapes = XCAFDoc_DocumentTool::ShapeTool(ocaf_->doc->Main());
  ocaf_->featureLabels.clear();
  ocaf_->sketchLabels.clear();
  ocaf_->datumLabels.clear();
  ShapeStore::instance().clear();
  std::map<std::string, std::string> registry;
  NCollection_Sequence<TDF_Label> free;
  ocaf_->shapes->GetFreeShapes(free);
  // First pass: collect all candidates so Instance targets can be validated
  // against the full set (C8: nested/self/missing targets never load).
  std::vector<std::pair<ShapeRecord, TDF_Label>> candidates;
  for (int i = 1; i <= free.Length(); ++i) {
    const ShapeRecord rec = RecordFromLabel(free.Value(i), ocaf_->shapes);
    if (rec.featureId.empty() || rec.shape.IsNull()) continue;
    if (!BRepCheck_Analyzer(rec.shape).IsValid(rec.shape)) continue;
    candidates.emplace_back(rec, free.Value(i));
  }
  std::map<std::string, std::string> typeById;
  for (const auto& [rec, lab] : candidates) typeById[rec.featureId] = rec.type;
  for (const auto& [rec, lab] : candidates) {
    if (rec.type == "Instance") {
      bool bad = false;
      std::string why;
      if (rec.dependsOn.size() != 1) {
        bad = true; why = "Instance needs exactly one target";
      } else if (rec.dependsOn[0] == rec.featureId) {
        bad = true; why = "Instance cannot target itself";
      } else {
        auto tit = typeById.find(rec.dependsOn[0]);
        if (tit == typeById.end()) {
          bad = true; why = "Instance target missing: " + rec.dependsOn[0];
        } else if (tit->second == "Instance") {
          bad = true; why = "nested instances are not supported";
        } else if (!InstanceGeometryMatchesPrototype(rec, tit->second)) {
          bad = true; why = "Instance topology differs from its prototype";
        }
      }
      if (bad) {
        LogCore("ocaf: dropping invalid Instance " + rec.featureId + ": " + why);
        continue;
      }
    }
    ocaf_->featureLabels[rec.featureId] = lab;
    ShapeStore::instance().put(rec);
    registry[rec.featureId] = rec.type;
  }
  // Adopt only after every persisted sketch has parsed successfully.
  SketchStore::instance().clear();
  for (auto& record : stagedSketches) {
    ocaf_->sketchLabels[record.id] = record.label;
    SketchStore::instance().put(std::move(record.feature));
    registry[record.id] = "Sketch";
  }
  DatumStore::instance().clear();
  for(auto& datum:stagedDatums) {
    registry[datum.featureId]=datum.kind==DatumKind::Plane?"DatumPlane":datum.kind==DatumKind::Axis?"DatumAxis":"DatumPoint";
    DatumStore::instance().put(std::move(datum));
  }
  if(!ocaf_->datumsRoot.IsNull()) for(TDF_ChildIterator it(ocaf_->datumsRoot,Standard_False);it.More();it.Next()) { Handle(TDataStd_Name) name; Handle(TDataStd_Comment) comment; if(it.Value().FindAttribute(TDataStd_Name::GetID(),name)&&it.Value().FindAttribute(TDataStd_Comment::GetID(),comment)) ocaf_->datumLabels[ExtToAscii(name->Get())]=it.Value(); }
  // Whole-registry replace: stale (undone/deleted) entries vanish (§12).
  DocumentStore::instance().replaceAll(registry);
  // Slice 2: bodies are derived from history order — Undo/Redo/Open resyncs
  // rebuild them deterministically (same rule as legacy-file migration).
  BodyStore::instance().rebuildFromRecords(
      ShapeStore::instance().listInOrder());
  // Display-only body suppression is document-scoped OCAF metadata, restored
  // on Undo/Redo/Open without deleting or detaching boolean dependencies.
  {
    std::string visibility,error;
    if (ReadBodyVisibility(&visibility,&error) && !visibility.empty()) {
      const auto state=parse_json_object(visibility);
      if (state.is_object()) for (auto it=state.begin();it!=state.end();++it)
        if (it.value().is_boolean())
          BodyStore::instance().setVisible(it.key(),it.value().get<bool>());
    }
  }
  // Rebuild the expression registry from expression labels (formulas undo
  // and reopen with geometry — same guarantee as sketches).
  // M8: orphan expressions for culled shapes are dropped, never adopted.
  ExpressionStore::instance().clear();
  ocaf_->expressionLabels.clear();
  if (!ocaf_->expressionsRoot.IsNull()) {
    for (TDF_ChildIterator it(ocaf_->expressionsRoot, Standard_False);
         it.More(); it.Next()) {
      Handle(TDataStd_Name) n;
      Handle(TDataStd_Comment) c;
      if (!it.Value().FindAttribute(TDataStd_Name::GetID(), n) ||
          !it.Value().FindAttribute(TDataStd_Comment::GetID(), c)) {
        continue;
      }
      const std::string fid = ExtToAscii(n->Get());
      if (fid.empty()) continue;
      if (registry.find(fid) == registry.end()) {
        LogCore("ocaf: dropping orphan expressions for culled shape: " + fid);
        continue;
      }
      ocaf_->expressionLabels[fid] = it.Value();
      std::map<std::string, std::string> entries;
      std::string perr;
      if (ParseExpressionMap(ExtToAscii(c->Get()), &entries, &perr) &&
          !entries.empty()) {
        ExpressionStore::instance().setFeatureMap(fid, entries);
      } else if (!perr.empty()) {
        LogCore("ocaf: expression label did not parse: " + fid);
      }
    }
  }
  return true;
#else
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::RemoveFeature(const std::string& featureId,
                            std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) {
      if (error) *error = "OCAF: no live document";
      return false;
    }
    if (!ocaf_->doc->HasOpenCommand()) {
      if (error) *error = "feature removal requires an open OCAF command";
      return false;
    }
    const auto shape = ocaf_->featureLabels.find(featureId);
    const auto sketch = ocaf_->sketchLabels.find(featureId);
    const auto datum = ocaf_->datumLabels.find(featureId);
    const int matches = int(shape != ocaf_->featureLabels.end()) +
                        int(sketch != ocaf_->sketchLabels.end()) +
                        int(datum != ocaf_->datumLabels.end());
    if (matches != 1) {
      if (error) *error = "OCAF feature label is missing or ambiguous";
      return false;
    }
    // Keep label maps intact until the caller commits. If any later operation
    // fails, AbortCommand restores these labels and the maps remain valid.
    const auto expressions = ocaf_->expressionLabels.find(featureId);
    if (expressions != ocaf_->expressionLabels.end()) {
      expressions->second.ForgetAllAttributes(Standard_True);
    }
    if (!ocaf_->selectionsRoot.IsNull()) {
      const std::string prefix = featureId + "|";
      for (TDF_ChildIterator it(ocaf_->selectionsRoot, Standard_False);
           it.More(); it.Next()) {
        Handle(TDataStd_Comment) comment;
        if (it.Value().FindAttribute(TDataStd_Comment::GetID(), comment) &&
            ExtToAscii(comment->Get()).rfind(prefix, 0) == 0) {
          it.Value().ForgetAllAttributes(Standard_True);
        }
      }
    }
    // Projection bindings use a dedicated root and JSON context instead of
    // the legacy Selections prefix. Remove only selectors owned by this
    // sketch, inside the caller's command, so Undo/Redo restores them with
    // the sketch label and other sketches keep their private bindings.
    if (sketch != ocaf_->sketchLabels.end() &&
        !ocaf_->projectionBindingsRoot.IsNull()) {
      std::vector<TDF_Label> ownedProjectionBindings;
      for (TDF_ChildIterator it(ocaf_->projectionBindingsRoot,
                                Standard_False);
           it.More(); it.Next()) {
        Handle(TDataStd_Comment) comment;
        if (!it.Value().FindAttribute(TDataStd_Comment::GetID(), comment))
          continue;
        const Json context = Json::parse(ExtToAscii(comment->Get()), nullptr,
                                         false);
        if (!context.is_object() || !context.contains("kind") ||
            !context["kind"].is_string() ||
            context["kind"] != "sketchProjection" ||
            !context.contains("sketchId") ||
            !context["sketchId"].is_string() ||
            context["sketchId"] != featureId)
          continue;
        ownedProjectionBindings.push_back(it.Value());
      }
      for (const auto& label : ownedProjectionBindings)
        label.ForgetAllAttributes(Standard_True);
    }
    if (shape != ocaf_->featureLabels.end()) {
      if (!ocaf_->shapes->RemoveShape(shape->second, Standard_True)) {
        if (error) *error = "XCAF could not remove the feature shape";
        return false;
      }
    } else if (sketch != ocaf_->sketchLabels.end()) {
      sketch->second.ForgetAllAttributes(Standard_True);
    } else {
      datum->second.ForgetAllAttributes(Standard_True);
    }
    return true;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("OCAF feature removal failed: ") + f.what();
    return false;
  }
#else
  (void)featureId;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::UpsertFeature(const ShapeRecord& rec, bool isNew,
                             std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) Reset();
    if (ocaf_->doc.IsNull()) {
      if (error) *error = "OCAF: no live document";
      return false;
    }
  if (isNew || ocaf_->featureLabels.count(rec.featureId) == 0) {
    // AddShape deduplicates identical TShapes, overwriting an earlier
    // feature's name/parameters when a boolean returns an input unchanged.
    // Feature identity owns its label even when geometry is shared.
    TDF_Label label = ocaf_->shapes->NewShape();
    ocaf_->shapes->SetShape(label, rec.shape);
    TDataStd_Name::Set(
        label, TCollection_ExtendedString(rec.featureId.c_str()));
    TDataStd_Comment::Set(
        label,
        TCollection_AsciiString(
            EncodeParams(rec.type, rec.paramsMm, rec.dependsOn, rec.refExtra).c_str()));
    ocaf_->featureLabels[rec.featureId] = label;
    // Initial evolution anchor: the solid as generated content of its label.
    TNaming_Builder builder(label);
    builder.Generated(rec.shape);
    return true;
  }
  // Rebuild, same UUID: replace the shape (§3.2).
  // Phase 10 fix: this path used to ALSO record per-face TNaming evolution
  // (Generated old→new per role-matched pair) on the feature label. That made
  // XCAF GetShape resolve the label to a COMPOUND of the current faces
  // instead of the solid: bbox/volume/areas looked identical, yet every
  // downstream boolean after any Undo/Redo/Open silently cut wrong geometry
  // (no test asserts via=="naming"; role fallback in §4 is the tested
  // contract, so nothing observable is lost). The label now keeps exactly
  // one whole-solid evolution: SetShape replaces the solid, nothing else.
  TDF_Label label = ocaf_->featureLabels[rec.featureId];
  ocaf_->shapes->SetShape(label, rec.shape);
  TDataStd_Comment::Set(
      label,
      TCollection_AsciiString(
          EncodeParams(rec.type, rec.paramsMm, rec.dependsOn, rec.refExtra).c_str()));
  return true;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("OCAF mirror failed: ") + f.what();
    return false;
  }
#else
  (void)rec;
  (void)isNew;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

DatumSelectionResolver OcafLive::DatumSourceResolver() const {
#if KREODA_WITH_OCCT
  if(ocaf_&&!ocaf_->doc.IsNull())return DatumResolverFor(ocaf_->doc->Main());
#endif
  return {};
}

bool OcafLive::BindDatumSources(const std::string& datumId,std::string* definitionJson,std::string* error,bool refreshSemantic,
                               const DatumSelectionResolver& verifiedRefresh) {
#if KREODA_WITH_OCCT
  try {
    if(!definitionJson||!ocaf_||ocaf_->doc.IsNull()||!ocaf_->doc->HasOpenCommand())
      throw std::runtime_error("datum source binding requires an open OCAF command");
    auto definition=Json::parse(*definitionJson);
    std::function<void(Json&,int)> bind=[&](Json& value,int depth) {
      if(depth>8)throw std::runtime_error("datum definition nesting is too deep");
      if(value.is_object()) {
        const auto type=json_string_field(value,"type","");
        if(type=="face"||type=="edge") {
          const auto owner=json_string_field(value,"featureId","");const bool edge=type=="edge";
          const auto key=edge?"persistentEdgeId":"persistentFaceId";
          auto role=json_string_field(value,key,"");if(role.find(':')==std::string::npos)role=owner+":"+role;
          ShapeRecord record;TopoDS_Shape picked;
          if(!ShapeStore::instance().get(owner,&record))throw std::runtime_error("missing datum source owner");
          TDF_Label label;bool verifiedPick=false;
          if(value.contains("selectionEntry")) {
            if(!refreshSemantic)return;
            TopoDS_Shape previous;std::string resolveError;
            const auto entry=json_string_field(value,"selectionEntry","");
            if(!DatumSourceResolver()(entry,datumId,owner,role,edge,&previous,&resolveError))throw std::runtime_error(resolveError);
            for(TopExp_Explorer ex(record.shape,edge?TopAbs_EDGE:TopAbs_FACE);ex.More();ex.Next())
              if(!previous.IsNull()&&ex.Current().IsSame(previous))return;
            if(verifiedRefresh) {
              if(!verifiedRefresh(entry,datumId,owner,role,edge,&picked,&resolveError))
                throw std::runtime_error(resolveError.empty()?"source generator identity changed; repair is required":resolveError);
              if(picked.IsNull()||picked.ShapeType()!=(edge?TopAbs_EDGE:TopAbs_FACE))
                throw std::runtime_error("verified source has the wrong topology kind");
              int matches=0;
              for(TopExp_Explorer ex(record.shape,edge?TopAbs_EDGE:TopAbs_FACE);ex.More();ex.Next())
                if(ex.Current().IsSame(picked))++matches;
              if((edge&&matches==0)||(!edge&&matches!=1))
                throw std::runtime_error("verified source does not belong to its owner");
              verifiedPick=true;
            }
            if(!verifiedPick&&HasIndexedTopologyRole(role))throw std::runtime_error("datum naming source needs repair; ordinal fallback is disabled");
            TDF_Tool::Label(ocaf_->doc->GetData(),TCollection_AsciiString(entry.c_str()),label,Standard_False);
          } else label=ocaf_->selectionsRoot.NewChild();
          if(!verifiedPick) {
            if(edge) {TopoDS_Edge candidate;if(!FindEdgeByRole(record.shape,owner,record.type,role,&candidate))throw std::runtime_error("datum edge pick is missing");picked=candidate;}
            else {TopoDS_Face candidate;if(!FindFaceByRole(record.shape,owner,record.type,role,&candidate))throw std::runtime_error("datum face pick is missing");picked=candidate;}
          }
          std::string boundEntry;
          if(!BindCheckedSelection(ocaf_->selectionsRoot,record.shape,picked,
                datumId+"|"+owner+"|"+type+"|"+role,&label,&boundEntry,error))
            throw std::runtime_error(error&& !error->empty()?*error:"TNaming could not bind datum source");
          value[key]=role;value["selectionEntry"]=boundEntry;
        }
        for(auto& item:value.items())bind(item.value(),depth+1);
      } else if(value.is_array())for(auto& item:value)bind(item,depth+1);
    };
    bind(definition,0);*definitionJson=definition.dump();return true;
  } catch(const Standard_Failure& failure) {if(error)*error=failure.what();return false;}
    catch(const std::exception& failure) {if(error)*error=failure.what();return false;}
#else
  (void)datumId;
  (void)definitionJson;
  (void)refreshSemantic;
  (void)verifiedRefresh;
  if(error)*error="native datum source binding requires OCCT";return false;
#endif
}

bool OcafLive::UpsertDatum(const std::string& datumId,const std::string& datumJson,std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if(!ocaf_||ocaf_->doc.IsNull()||ocaf_->datumsRoot.IsNull()||!ocaf_->doc->HasOpenCommand()) { if(error)*error="datum mirror requires an open OCAF command";return false; }
    const auto it=ocaf_->datumLabels.find(datumId);
    const auto label=it==ocaf_->datumLabels.end()?ocaf_->datumsRoot.NewChild():it->second;
    TDataStd_Name::Set(label,TCollection_ExtendedString(datumId.c_str()));
    TDataStd_Comment::Set(label,TCollection_AsciiString(datumJson.c_str())); ocaf_->datumLabels[datumId]=label;
    return true;
  } catch(const Standard_Failure& failure) { if(error)*error=std::string("OCAF datum mirror failed: ")+failure.what();return false; }
#else
  (void)datumId;(void)datumJson;if(error)*error="datum mirror requires OCCT";return false;
#endif
}

bool OcafLive::UpsertSketch(const std::string& sketchId,
                            const std::string& sketchJson,
                            std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) Reset();
    if (ocaf_->doc.IsNull() || ocaf_->sketchesRoot.IsNull()) {
      if (error) *error = "OCAF: no live document";
      return false;
    }
    const auto it = ocaf_->sketchLabels.find(sketchId);
    if (it == ocaf_->sketchLabels.end()) {
      TDF_Label label = ocaf_->sketchesRoot.NewChild();
      TDataStd_Name::Set(label,
                         TCollection_ExtendedString(sketchId.c_str()));
      TDataStd_Comment::Set(
          label, TCollection_AsciiString(sketchJson.c_str()));
      ocaf_->sketchLabels[sketchId] = label;
    } else {
      TDataStd_Comment::Set(
          it->second, TCollection_AsciiString(sketchJson.c_str()));
    }
    return true;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("OCAF sketch mirror failed: ") + f.what();
    return false;
  }
#else
  (void)sketchId;
  (void)sketchJson;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

#if KREODA_WITH_OCCT
bool OcafLive::BindSketchProjectionSources(
    const std::string& sketchId, const std::string& groupId,
    const std::vector<ProjectionSelection>& selections,
    std::string* bindingsJson, std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!bindingsJson || !ocaf_ || ocaf_->doc.IsNull() ||
        !ocaf_->doc->HasOpenCommand() || ocaf_->projectionBindingsRoot.IsNull())
      throw std::runtime_error("projection source binding requires an open OCAF command");
    Json entries = Json::array();
    std::set<std::string> sourceIds, labelEntries;
    for (const auto& selection : selections) {
      if (selection.edge.IsNull() || selection.sourceIdentity.empty() ||
          selection.featureId.empty() || selection.persistentEdgeId.empty() ||
          !sourceIds.insert(selection.sourceIdentity).second)
        throw std::runtime_error("projection source binding is incomplete or duplicated");
      ShapeRecord owner;
      if (!ShapeStore::instance().get(selection.featureId, &owner) || owner.shape.IsNull())
        throw std::runtime_error("missing projection source owner " + selection.featureId);
      bool belongs = false;
      for (TopExp_Explorer it(owner.shape, TopAbs_EDGE); it.More(); it.Next())
        if (it.Current().IsSame(selection.edge)) { belongs = true; break; }
      if (!belongs) throw std::runtime_error("projection edge does not belong to its source owner");
      TDF_Label label;
      std::string entry;
      const auto context = ProjectionSelectionContext(
          sketchId, groupId, selection.sourceIdentity, selection.featureId,
          selection.persistentEdgeId);
      if (!BindCheckedSelection(ocaf_->projectionBindingsRoot, owner.shape,
                                selection.edge, context, &label, &entry, error))
        throw std::runtime_error(error && !error->empty() ? *error
                                                          : "TNaming could not bind projection edge");
      if (!labelEntries.insert(entry).second)
        throw std::runtime_error("projection sources share a persistent selection label");
      entries.push_back({{"sourceIdentity", selection.sourceIdentity},
                         {"selectionEntry", entry}});
    }
    *bindingsJson = Json{{"version", 1}, {"entries", entries}}.dump();
    if (error) error->clear();
    return true;
  } catch (const Standard_Failure& failure) {
    if (error) *error = failure.what();
    return false;
  } catch (const std::exception& failure) {
    if (error) *error = failure.what();
    return false;
  }
#else
  (void)sketchId; (void)groupId; (void)selections; (void)bindingsJson;
  if (error) *error = "native projection binding requires OCCT";
  return false;
#endif
}

bool OcafLive::ReleaseSketchProjectionSources(const std::string& sketchId,
                                               const std::string& groupId,
                                               std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull() || !ocaf_->doc->HasOpenCommand() ||
        ocaf_->projectionBindingsRoot.IsNull())
      throw std::runtime_error("projection source release requires an open OCAF command");
    std::vector<TDF_Label> release;
    for (TDF_ChildIterator it(ocaf_->projectionBindingsRoot, Standard_False);
         it.More(); it.Next()) {
      Handle(TDataStd_Comment) comment;
      if (!it.Value().FindAttribute(TDataStd_Comment::GetID(), comment)) continue;
      const Json context = Json::parse(ExtToAscii(comment->Get()), nullptr, false);
      if (context.is_object() && context.value("kind", std::string()) == "sketchProjection" &&
          context.value("sketchId", std::string()) == sketchId &&
          context.value("groupId", std::string()) == groupId)
        release.push_back(it.Value());
    }
    for (const auto& label : release) label.ForgetAllAttributes(Standard_True);
    if (error) error->clear();
    return true;
  } catch (const Standard_Failure& failure) {
    if (error) *error = failure.what();
    return false;
  } catch (const std::exception& failure) {
    if (error) *error = failure.what();
    return false;
  }
#else
  (void)sketchId; (void)groupId;
  if (error) *error = "native projection binding requires OCCT";
  return false;
#endif
}

ProjectionSelectionResolver OcafLive::SketchProjectionSourceResolver() const {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->doc.IsNull()) return {};
  return ProjectionResolverFor(ocaf_->doc->Main());
#endif
  return {};
}
#endif

bool OcafLive::UpsertExpressions(const std::string& featureId,
                                 const std::string& exprJson,
                                 std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) Reset();
    if (ocaf_->doc.IsNull() || ocaf_->expressionsRoot.IsNull()) {
      if (error) *error = "OCAF: no live document";
      return false;
    }
    const auto it = ocaf_->expressionLabels.find(featureId);
    if (it == ocaf_->expressionLabels.end()) {
      TDF_Label label = ocaf_->expressionsRoot.NewChild();
      TDataStd_Name::Set(
          label, TCollection_ExtendedString(featureId.c_str()));
      TDataStd_Comment::Set(
          label, TCollection_AsciiString(exprJson.c_str()));
      ocaf_->expressionLabels[featureId] = label;
    } else {
      TDataStd_Comment::Set(
          it->second, TCollection_AsciiString(exprJson.c_str()));
    }
    return true;
  } catch (const Standard_Failure& f) {
    if (error) {
      *error = std::string("OCAF expression mirror failed: ") + f.what();
    }
    return false;
  }
#else
  (void)featureId;
  (void)exprJson;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::WriteConfigurations(const std::string& json, std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) { if (error) *error="no live OCAF document"; return false; }
    const TDF_Label label=ocaf_->doc->Main().FindChild(9001,Standard_True);
    TDataStd_Comment::Set(label,TCollection_AsciiString(json.c_str()));
    return true;
  } catch (const Standard_Failure& ex) {
    if (error) *error=ex.what(); return false;
  }
#else
  (void)json; if (error) *error="OCAF unavailable"; return false;
#endif
}

bool OcafLive::ReadConfigurations(std::string* json, std::string* error) const {
#if KREODA_WITH_OCCT
  if (!json) { if (error) *error="null configuration output"; return false; }
  *json="";
  if (!ocaf_ || ocaf_->doc.IsNull()) { if (error) *error="no live OCAF document"; return false; }
  const TDF_Label label=ocaf_->doc->Main().FindChild(9001,Standard_False);
  if (label.IsNull()) return true;
  Handle(TDataStd_Comment) attr;
  if (label.FindAttribute(TDataStd_Comment::GetID(),attr)) *json=ExtToAscii(attr->Get());
  return true;
#else
  (void)json; if (error) *error="OCAF unavailable"; return false;
#endif
}

bool OcafLive::WriteBodyVisibility(const std::string& json,std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) { if (error) *error="no live OCAF document"; return false; }
    TDataStd_Comment::Set(ocaf_->doc->Main().FindChild(9003,Standard_True),
                          TCollection_AsciiString(json.c_str()));
    return true;
  } catch (const Standard_Failure& ex) { if (error) *error=ex.what(); return false; }
#else
  (void)json; if (error) *error="OCAF unavailable"; return false;
#endif
}

bool OcafLive::ReadBodyVisibility(std::string* json,std::string* error) const {
#if KREODA_WITH_OCCT
  if (!json) { if (error) *error="null visibility output"; return false; }
  *json="";
  if (!ocaf_ || ocaf_->doc.IsNull()) { if (error) *error="no live OCAF document"; return false; }
  const TDF_Label label=ocaf_->doc->Main().FindChild(9003,Standard_False);
  if (label.IsNull()) return true;
  Handle(TDataStd_Comment) attr;
  if (label.FindAttribute(TDataStd_Comment::GetID(),attr)) *json=ExtToAscii(attr->Get());
  return true;
#else
  (void)json; if (error) *error="OCAF unavailable"; return false;
#endif
}

bool OcafLive::WriteAssemblyConstraints(const std::string& json,std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) { if (error) *error="no live OCAF document"; return false; }
    TDataStd_Comment::Set(ocaf_->doc->Main().FindChild(9002,Standard_True),
                          TCollection_AsciiString(json.c_str()));
    return true;
  } catch (const Standard_Failure& ex) { if (error) *error=ex.what(); return false; }
#else
  (void)json; if (error) *error="OCAF unavailable"; return false;
#endif
}

bool OcafLive::ReadAssemblyConstraints(std::string* json,std::string* error) const {
#if KREODA_WITH_OCCT
  if (!json) { if (error) *error="null assembly output"; return false; }
  *json="";
  if (!ocaf_ || ocaf_->doc.IsNull()) { if (error) *error="no live OCAF document"; return false; }
  const TDF_Label label=ocaf_->doc->Main().FindChild(9002,Standard_False);
  if (label.IsNull()) return true;
  Handle(TDataStd_Comment) attr;
  if (label.FindAttribute(TDataStd_Comment::GetID(),attr)) *json=ExtToAscii(attr->Get());
  return true;
#else
  (void)json; if (error) *error="OCAF unavailable"; return false;
#endif
}

bool OcafLive::SketchLabelEntries(
    std::vector<std::pair<std::string, std::string>>* out) {
#if KREODA_WITH_OCCT
  if (!ocaf_ || ocaf_->sketchesRoot.IsNull() || !out) return false;
  for (TDF_ChildIterator it(ocaf_->sketchesRoot, Standard_False); it.More();
       it.Next()) {
    Handle(TDataStd_Name) n;
    Handle(TDataStd_Comment) c;
    if (!it.Value().FindAttribute(TDataStd_Name::GetID(), n) ||
        !it.Value().FindAttribute(TDataStd_Comment::GetID(), c)) {
      continue;
    }
    out->emplace_back(ExtToAscii(n->Get()), ExtToAscii(c->Get()));
  }
  return true;
#else
  (void)out;
  return false;
#endif
}

bool OcafLive::SelectFace(const std::string& featureId, const std::string& role,
                          FaceSelection* out, std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->featureLabels.count(featureId) == 0) {
      if (error) *error = "unknown feature " + featureId;
      return false;
    }
  ShapeRecord rec;
  if (!ShapeStore::instance().get(featureId, &rec) || rec.shape.IsNull()) {
    if (error) *error = "feature has no shape";
    return false;
  }
  TopoDS_Face picked;
  if (!FindFaceByRole(rec.shape, featureId, rec.type, role, &picked)) {
    if (error) *error = "no face with role " + role;
    return false;
  }
  TDF_Label selLabel = ocaf_->selectionsRoot.NewChild();
  TNaming_Selector selector(selLabel);
  if (!selector.Select(picked, rec.shape)) {
    if (error) *error = "TNaming_Selector could not identify the face";
    return false;
  }
  TDataStd_Comment::Set(
      selLabel,
      TCollection_AsciiString((featureId + "|" + role).c_str()));
  TCollection_AsciiString entry;
  TDF_Tool::Entry(selLabel, entry);
  if (out) {
    out->entry = entry.ToCString();
    out->featureId = featureId;
    out->role = role;
  }
  return true;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("face selection failed: ") + f.what();
    return false;
  }
#else
  (void)featureId;
  (void)role;
  (void)out;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::SelectionsNeedRepair(const std::vector<std::string>& featureIds,
                                    bool checkAmbiguity) const {
#if KREODA_WITH_OCCT
  if (ocaf_ && !ocaf_->selectionsRoot.IsNull()) {
    for (TDF_ChildIterator it(ocaf_->selectionsRoot, Standard_False); it.More(); it.Next()) {
      Handle(TDataStd_Comment) c;
      if (!it.Value().FindAttribute(TDataStd_Comment::GetID(), c)) continue;
      const auto ref = ExtToAscii(c->Get());
      const auto cut = ref.find('|');
      for (const auto& id : featureIds) {
        if (cut == std::string::npos || ref.substr(0, cut) != id) continue;
        const auto role = ref.substr(cut + 1);
        if (HasIndexedTopologyRole(role)) return true;
        if (checkAmbiguity) {
          ShapeRecord rec;
          if (!ShapeStore::instance().get(id, &rec)) return true;
          size_t count = 0;
          for (const auto& candidate : ClassifyFaceRoles(rec.shape, rec.type, id)) {
            if (candidate == id + ":" + role) ++count;
          }
          if (count != 1) return true;
        }
      }
    }
  }
#else
  (void)featureIds;
  (void)checkAmbiguity;
#endif
  return false;
}

OcafLive::ResolveResult OcafLive::ResolveSelection(const FaceSelection& sel) {
  ResolveResult result;
#if KREODA_WITH_OCCT
  if (ocaf_ && !ocaf_->doc.IsNull()) {
    try {
      TDF_Label lab;
      TDF_Tool::Label(ocaf_->doc->GetData(),
                      TCollection_AsciiString(sel.entry.c_str()), lab);
      if (!lab.IsNull()) {
      Handle(TNaming_NamedShape) ns;
      if (lab.FindAttribute(TNaming_NamedShape::GetID(), ns) && !ns.IsNull()) {
        // Primary path (§3) counts ONLY with geometric proof: the tracked
        // shape must IsSame-match a face of the current feature solid.
        // (Without a post-rebuild re-solve, a bare CurrentShape may be the
        // stale pre-rebuild face — never claim tracking without proof.)
        const TopoDS_Shape current = TNaming_Tool::CurrentShape(ns);
        if (!current.IsNull()) {
          ShapeRecord rec;
          if (ShapeStore::instance().get(sel.featureId, &rec) &&
              !rec.shape.IsNull()) {
            const std::vector<std::string> roles =
                ClassifyFaceRoles(rec.shape, rec.type, sel.featureId);
            size_t fi = 0;
            for (TopExp_Explorer ex(rec.shape, TopAbs_FACE); ex.More();
                 ex.Next(), ++fi) {
              if (TopoDS::Face(ex.Current()).IsSame(current) &&
                  fi < roles.size()) {
                result.valid = true;
                result.via = "naming";
                result.role = roles[fi];
                return result;
              }
            }
          }
        }
      }
    }
    } catch (const Standard_Failure&) {
      // Malformed entry or corrupt naming data: fall through to the role
      // fallback below instead of crashing the kernel process (§49).
    }
  }
  // Semantic fallback (§4): re-derive the role from current geometry.
  ShapeRecord rec;
  if (ShapeStore::instance().get(sel.featureId, &rec) && !rec.shape.IsNull()) {
    TopoDS_Face face;
    if (FindFaceByRole(rec.shape, sel.featureId, rec.type, sel.role, &face)) {
      result.valid = true;
      result.via = "role";
      result.role = sel.role;
    }
  }
#else
  (void)sel;
#endif
  return result;
}

bool OcafLive::Save(const std::string& xbfPath, std::string* error) {
#if KREODA_WITH_OCCT
  try {
    if (!ocaf_ || ocaf_->doc.IsNull()) {
      if (error) *error = "OCAF: nothing to save";
      return false;
    }
    if (ocaf_->app->SaveAs(ocaf_->doc,
                           TCollection_ExtendedString(xbfPath.c_str())) !=
        PCDM_SS_OK) {
      if (error) *error = "OCAF: SaveAs failed";
      return false;
    }
    return true;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("OCAF save failed: ") + f.what();
    return false;
  }
#else
  (void)xbfPath;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::ValidateSketchesInFile(
    const std::string& xbfPath, std::vector<SketchFeature>* sketches,
    std::string* error, std::vector<DatumRecord>* datums) const {
#if KREODA_WITH_OCCT
  Handle(TDocStd_Application) app;
  const auto closeDocuments = [&]() {
    if (app.IsNull()) return;
    try {
      while (app->NbDocuments() > 0) app->Close(app->GetDocument(1));
    } catch (const Standard_Failure&) {
    }
  };
  try {
    app = new TDocStd_Application;
    BinXCAFDrivers::DefineFormat(app);
    Handle(TDocStd_Document) doc;
    app->NewDocument("BinXCAF", doc);
    app->Close(doc);
    if (app->Open(TCollection_ExtendedString(xbfPath.c_str()), doc) !=
            PCDM_RS_OK ||
        doc.IsNull()) {
      if (error) *error = "OCAF: cannot open " + xbfPath;
      closeDocuments();
      return false;
    }

    std::vector<StagedSketch> staged;
    if (!StageSketches(doc->Main(), &staged, error)) {
      closeDocuments();
      return false;
    }
    std::vector<DatumRecord> validatedDatums;
    std::vector<ShapeRecord> validatedShapes;
    if(!StageDatums(doc->Main(),staged,&validatedShapes,&validatedDatums,error)) { closeDocuments();return false; }
    if (!StageProjectionGroups(doc->Main(), &staged, validatedShapes,
                               validatedDatums, error)) {
      closeDocuments();
      return false;
    }
    std::vector<SketchFeature> validated;
    validated.reserve(staged.size());
    for (auto& record : staged) {
      validated.push_back(std::move(record.feature));
    }
    closeDocuments();
    if (sketches) *sketches = std::move(validated);
    if (datums) *datums = std::move(validatedDatums);
    return true;
  } catch (const Standard_Failure& f) {
    closeDocuments();
    if (error) *error = std::string("OCAF sketch validation failed: ") + f.what();
    return false;
  }
#else
  (void)xbfPath;
  (void)sketches;
  (void)datums;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::Load(const std::string& xbfPath,
                    std::vector<ShapeRecord>* records,
                    std::vector<std::string>* sketchJsons,
                    std::string* error, bool allowEmpty) {
#if KREODA_WITH_OCCT
  try {
    std::vector<SketchFeature> validatedSketches;
    if (!ValidateSketchesInFile(xbfPath, &validatedSketches, error)) {
      return false;
    }
    Reset();
    // Reset created a blank baseline; Open replaces it with the loaded doc.
    ocaf_->selectionsRoot.Nullify();
    ocaf_->sketchesRoot.Nullify();
    ocaf_->expressionsRoot.Nullify();
    ocaf_->app->Close(ocaf_->doc);
  if (ocaf_->app->Open(TCollection_ExtendedString(xbfPath.c_str()),
                       ocaf_->doc) != PCDM_RS_OK ||
      ocaf_->doc.IsNull()) {
    if (error) *error = "OCAF: cannot open " + xbfPath;
    return false;
  }
  // Open replaces Reset's document; its default Undo limit is zero.
  // Enable deltas on the loaded document so edits and failed commands
  // remain undoable/atomic after reopening, just as in a fresh document.
  ocaf_->doc->SetUndoLimit(100);
  ocaf_->doc->ClearUndos();
  ocaf_->doc->ClearRedos();
  ocaf_->shapes = XCAFDoc_DocumentTool::ShapeTool(ocaf_->doc->Main());
  // Rebuild feature map from persisted labels (name + params comment).
  // C8: two-pass so Instance→Instance / Instance→self / Instance→ghost from
  // a crafted file never loads (creation gate bypass closed).
  int recovered = 0;
  NCollection_Sequence<TDF_Label> free;
  ocaf_->shapes->GetFreeShapes(free);
  std::vector<std::pair<ShapeRecord, TDF_Label>> loadCandidates;
  std::set<std::string> seenShapeIds;
  for (int i = 1; i <= free.Length(); ++i) {
    const ShapeRecord rec = RecordFromLabel(free.Value(i), ocaf_->shapes);
    if (rec.featureId.empty() || rec.shape.IsNull()) continue;
    if (!seenShapeIds.insert(rec.featureId).second) {
      if (error) *error = "OCAF has duplicate feature label " + rec.featureId;
      return false;
    }
    if (!BRepCheck_Analyzer(rec.shape).IsValid(rec.shape)) continue;
    loadCandidates.emplace_back(rec, free.Value(i));
  }
  std::map<std::string, std::string> loadTypes;
  for (const auto& [rec, lab] : loadCandidates) loadTypes[rec.featureId] = rec.type;
  for (const auto& [rec, lab] : loadCandidates) {
    if (rec.type == "Instance") {
      bool bad = false;
      std::string why;
      if (rec.dependsOn.size() != 1) { bad = true; why = "Instance needs exactly one target"; }
      else if (rec.dependsOn[0] == rec.featureId) { bad = true; why = "Instance cannot target itself"; }
      else {
        auto tit = loadTypes.find(rec.dependsOn[0]);
        if (tit == loadTypes.end()) { bad = true; why = "Instance target missing: " + rec.dependsOn[0]; }
        else if (tit->second == "Instance") { bad = true; why = "nested instances are not supported"; }
        else if (!InstanceGeometryMatchesPrototype(rec, tit->second)) { bad = true; why = "Instance topology differs from its prototype"; }
      }
      if (bad) {
        LogCore("ocaf: dropping invalid Instance on load " + rec.featureId + ": " + why);
        continue;
      }
    }
    ocaf_->featureLabels[rec.featureId] = lab;
    if (records) records->push_back(rec);
    ++recovered;
  }
  if (!ocaf_->AdoptMetadataRoots(error)) return false;
  if(!ocaf_->datumsRoot.IsNull()) for(TDF_ChildIterator it(ocaf_->datumsRoot,Standard_False);it.More();it.Next()) { Handle(TDataStd_Name) name; Handle(TDataStd_Comment) comment; if(it.Value().FindAttribute(TDataStd_Name::GetID(),name)&&it.Value().FindAttribute(TDataStd_Comment::GetID(),comment)) ocaf_->datumLabels[ExtToAscii(name->Get())]=it.Value(); }
  // Collect sketch JSON labels (do not fail the open when absent).
  int recoveredSketches = 0;
  if (!ocaf_->sketchesRoot.IsNull()) {
    for (TDF_ChildIterator it(ocaf_->sketchesRoot, Standard_False); it.More();
         it.Next()) {
      Handle(TDataStd_Name) n;
      Handle(TDataStd_Comment) c;
      if (!it.Value().FindAttribute(TDataStd_Name::GetID(), n) ||
          !it.Value().FindAttribute(TDataStd_Comment::GetID(), c)) {
        continue;
      }
      const std::string sid = ExtToAscii(n->Get());
      if (sid.empty()) continue;
      ocaf_->sketchLabels[sid] = it.Value();
      if (sketchJsons) sketchJsons->push_back(ExtToAscii(c->Get()));
      ++recoveredSketches;
    }
  }
  // Collect expression labels (do not fail the open when absent).
  // M8: skip expressions for shapes culled above (invalid/dropped Instance).
  if (!ocaf_->expressionsRoot.IsNull()) {
    for (TDF_ChildIterator it(ocaf_->expressionsRoot, Standard_False);
         it.More(); it.Next()) {
      Handle(TDataStd_Name) n;
      Handle(TDataStd_Comment) c;
      if (!it.Value().FindAttribute(TDataStd_Name::GetID(), n) ||
          !it.Value().FindAttribute(TDataStd_Comment::GetID(), c)) {
        continue;
      }
      const std::string fid = ExtToAscii(n->Get());
      if (fid.empty()) continue;
      if (ocaf_->featureLabels.find(fid) == ocaf_->featureLabels.end()) {
        LogCore("ocaf: dropping orphan expressions on load: " + fid);
        continue;
      }
      ocaf_->expressionLabels[fid] = it.Value();
      std::map<std::string, std::string> entries;
      std::string perr;
      if (ParseExpressionMap(ExtToAscii(c->Get()), &entries, &perr) &&
          !entries.empty()) {
        ExpressionStore::instance().setFeatureMap(fid, entries);
      }
    }
  }
  // XCAF may retain free labels after deletion. The .icad manifest decides
  // whether an empty feature set is expected; other callers reject it.
  if (recovered == 0 && recoveredSketches == 0 && free.Length() > 0 &&
      !allowEmpty) {
    if (error) *error = "OCAF: no features recovered from " + xbfPath;
    return false;
  }
  return true;
  } catch (const Standard_Failure& f) {
    if (error) *error = std::string("OCAF open failed: ") + f.what();
    return false;
  }
#else
  (void)xbfPath;
  (void)records;
  (void)sketchJsons;
  (void)allowEmpty;
  if (error) *error = "OCAF requires OCCT (link via vcpkg)";
  return false;
#endif
}

bool OcafLive::Load(const std::string& xbfPath,
                    std::vector<ShapeRecord>* records,
                    std::string* error) {
  return Load(xbfPath, records, nullptr, error);
}

}  // namespace kreoda
