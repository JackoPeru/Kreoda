using System;
using System.IO;
using System.Linq;
using System.Xml.Linq;
using Kreoda.QuestRuntime;
using Meta.XR;
using UnityEditor;
using UnityEditor.Android;
using UnityEditor.Build;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEditor.XR.Management;
using UnityEditor.XR.Management.Metadata;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.XR.Management;
using UnityEngine.XR.OpenXR;
using UnityEngine.XR.OpenXR.Features.Interactions;
using UnityEditor.XR.OpenXR.Features;

namespace Kreoda.QuestEditor
{
    public static class QuestBuild
    {
        const string ScenePath = "Assets/Kreoda/Scenes/KreodaQuest.unity";

        public static void Prepare()
        {
            Directory.CreateDirectory("Assets/Kreoda/Scenes");
            Directory.CreateDirectory("Assets/Kreoda/Materials");
            Directory.CreateDirectory("Assets/Kreoda/Settings");
            AssetDatabase.Refresh();
            ConfigureXr();
            PlayerSettings.companyName = "Kreoda";
            PlayerSettings.productName = "Kreoda Quest";
            PlayerSettings.SetApplicationIdentifier(NamedBuildTarget.Android, "com.kreoda.quest");
            PlayerSettings.bundleVersion = "0.1.0";
            PlayerSettings.Android.bundleVersionCode = 1;
            PlayerSettings.Android.minSdkVersion = AndroidSdkVersions.AndroidApiLevel32;
            PlayerSettings.Android.targetSdkVersion = AndroidSdkVersions.AndroidApiLevelAuto;
            PlayerSettings.SetScriptingBackend(NamedBuildTarget.Android, ScriptingImplementation.IL2CPP);
            PlayerSettings.Android.targetArchitectures = AndroidArchitecture.ARM64;
            PlayerSettings.Android.applicationEntry = AndroidApplicationEntry.GameActivity;
            PlayerSettings.SetApiCompatibilityLevel(NamedBuildTarget.Android, ApiCompatibilityLevel.NET_Standard);
            PlayerSettings.SetManagedStrippingLevel(NamedBuildTarget.Android, ManagedStrippingLevel.Low);
            PlayerSettings.SetUseDefaultGraphicsAPIs(BuildTarget.Android, false);
            PlayerSettings.SetGraphicsAPIs(BuildTarget.Android, new[] { GraphicsDeviceType.Vulkan });
            PlayerSettings.colorSpace = ColorSpace.Linear;
            QualitySettings.antiAliasing = 4;
            var config = OVRProjectConfig.CachedProjectConfig;
            if (config == null) throw new InvalidOperationException("Meta project config not ready");
            config.handTrackingSupport = OVRProjectConfig.HandTrackingSupport.ControllersAndHands;
            config.requiresSystemKeyboard = true;
            config.focusAware = true;
            config.insightPassthroughSupport = OVRProjectConfig.FeatureSupport.Supported;
            // Room planes remain opt-in at runtime. Metadata permissions must
            // exist in the APK before the user can grant spatial-data access.
            config.anchorSupport = OVRProjectConfig.AnchorSupport.Enabled;
            config.sceneSupport = OVRProjectConfig.FeatureSupport.Supported;
            config.isPassthroughCameraAccessEnabled = false;
            config.systemLoadingScreenBackground = OVRProjectConfig.SystemLoadingScreenBackground.ContextualPassthrough;
            OVRProjectConfig.CommitProjectConfig(config);

            var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            var prefab = AssetDatabase.LoadAssetAtPath<GameObject>(
                "Packages/com.meta.xr.sdk.core/Prefabs/OVRCameraRig.prefab");
            if (prefab == null) throw new InvalidOperationException("Meta camera rig prefab missing");
            var rigObject = (GameObject)PrefabUtility.InstantiatePrefab(prefab);
            rigObject.name = "Quest tracking";
            var rig = rigObject.GetComponent<OVRCameraRig>();
            var manager = rigObject.GetComponent<OVRManager>();
            if (manager == null) manager = rigObject.AddComponent<OVRManager>();
            manager.trackingOriginType = OVRManager.TrackingOrigin.FloorLevel;
            manager.isInsightPassthroughEnabled = true;
            // SDK207 exposes this serialized field as internal; use the
            // official Editor serialization API rather than reflecting into
            // a different assembly.
            var managerSerialized = new SerializedObject(manager);
            var automaticScenePermission = managerSerialized.FindProperty("requestScenePermissionOnStartup");
            if (automaticScenePermission == null)
                throw new InvalidOperationException("Meta scene permission startup setting missing");
            automaticScenePermission.boolValue = false;
            managerSerialized.ApplyModifiedPropertiesWithoutUndo();
            rig.centerEyeAnchor.GetComponent<Camera>().tag = "MainCamera";
            foreach (var eyeCamera in rig.GetComponentsInChildren<Camera>(true))
            {
                eyeCamera.clearFlags = CameraClearFlags.SolidColor;
                eyeCamera.backgroundColor = Color.clear;
            }
            var left = rig.leftHandAnchor.GetComponent<OVRHand>();
            if (left == null) left = rig.leftHandAnchor.gameObject.AddComponent<OVRHand>();
            SetHand(left, OVRHand.Hand.HandLeft, rig.trackingSpace);
            var right = rig.rightHandAnchor.GetComponent<OVRHand>();
            if (right == null) right = rig.rightHandAnchor.gameObject.AddComponent<OVRHand>();
            SetHand(right, OVRHand.Hand.HandRight, rig.trackingSpace);
            var display = new GameObject("CAD display (metres, independent placement)").transform;
            display.position = new Vector3(0, 1.0f, 1.0f);
            var connection = new GameObject("CAD session").AddComponent<QuestConnection>();
            connection.DisplayRoot = display;
            connection.SurfaceMaterial = Material("Surface", "Kreoda/SectionSurface", new Color(.63f, .71f, .78f));
            connection.EdgeMaterial = Material("Edges", "Kreoda/SectionEdge", new Color(.06f, .1f, .15f));
            connection.SelectionMaterial = Material("Selection", "Kreoda/Selection", new Color(0, .8f, 1f, .45f));
            connection.PreviewMaterial = Material("Preview", "Kreoda/Selection", new Color(0, .7f, 1f, .22f));
            connection.SectionCapMaterial = Material("SectionCap", "Kreoda/SectionSurface", new Color(.34f, .38f, .42f, 1), cull: 0);
            connection.SectionContourMaterial = Material("SectionContour", "Kreoda/SectionEdge", new Color(.025f, .035f, .045f, 1));
            connection.Section = connection.gameObject.AddComponent<QuestSection>();
            connection.Section.Connection = connection;
            var controls = new GameObject("Compact Quest controls").AddComponent<QuestControls>();
            controls.Connection = connection;
            controls.Home = controls.gameObject.AddComponent<QuestHome>();
            controls.AssemblyMates = controls.gameObject.AddComponent<QuestAssemblyMates>();
            controls.AssemblyMates.Connection = connection;
            controls.Rig = rig;
            controls.LeftHand = left;
            controls.RightHand = right;
            controls.Font = Resources.GetBuiltinResource<Font>("LegacyRuntime.ttf");
            controls.PanelMaterial = Material("Panel", "Kreoda/QuestUi", new Color(.94f, .96f, .985f, .78f));
            controls.ButtonMaterial = Material("Buttons", "Kreoda/QuestUi", new Color(.99f, .99f, 1f, .88f));
            controls.RayMaterial = Material("Ray", "Unlit/Color", new Color(0, .8f, 1f));
            var placement = new GameObject("Independent physical placement").AddComponent<QuestDisplay>();
            placement.Connection = connection;
            placement.Rig = rig;
            placement.MarkerMaterial = controls.RayMaterial;
            var environment = new GameObject("MR with neutral VR fallback").AddComponent<QuestEnvironment>();
            environment.Rig = rig; environment.Manager = manager; environment.Connection = connection;
            environment.Layer = rigObject.AddComponent<OVRPassthroughLayer>();
            var reference = GameObject.CreatePrimitive(PrimitiveType.Cube);
            reference.name = "VR reference floor";
            reference.transform.position = new Vector3(0, -.005f, 1);
            reference.transform.localScale = new Vector3(3, .01f, 3);
            reference.GetComponent<Collider>().enabled = false;
            reference.GetComponent<MeshRenderer>().sharedMaterial = Material("VrFloor", "Unlit/Color", new Color(.07f, .09f, .12f));
            environment.VrReference = reference;
            controls.Display = placement; controls.Environment = environment;
            var dimensions = new GameObject("Semantic CAD dimensions").AddComponent<QuestDimensions>();
            dimensions.transform.SetParent(display, false);dimensions.Font = controls.Font;
            dimensions.HandleMaterial = controls.RayMaterial;dimensions.Viewer = rig.centerEyeAnchor.GetComponent<Camera>();
            var preview = new GameObject("Transient modeling preview").AddComponent<QuestPreviewView>();
            preview.transform.SetParent(display, false);preview.Material = connection.PreviewMaterial;
            var spatial = new GameObject("Semantic spatial edit worker").AddComponent<QuestSpatialEdit>();
            spatial.Connection = connection;spatial.Dimensions = dimensions;spatial.Preview = preview;
            controls.Spatial = spatial;
            var commands = new GameObject("Canonical Quest context commands").AddComponent<QuestCommands>();
            commands.Connection = connection;commands.Spatial = spatial;controls.Commands = commands;
            var references = controls.gameObject.AddComponent<QuestReferences>();
            references.Connection = connection;references.Commands = commands;controls.References = references;
            var sketchDimensions = new GameObject("Canonical sketch dimension preview").AddComponent<QuestSketchDimensions>();
            sketchDimensions.transform.SetParent(display, false);sketchDimensions.Connection = connection;sketchDimensions.Spatial = spatial;
            sketchDimensions.LineMaterial = controls.RayMaterial;controls.SketchDimensions = sketchDimensions;
            var voice = new GameObject("Hermes voice interaction").AddComponent<QuestVoice>();
            voice.Connection = connection;voice.Controls = controls;controls.Voice = voice;
            var voiceAudio = new GameObject("Hermes spoken replies").AddComponent<AudioSource>();
            voiceAudio.transform.SetParent(rig.centerEyeAnchor, false);
            voiceAudio.playOnAwake = false;voiceAudio.spatialBlend = 0;voice.Audio = voiceAudio;
            var light = new GameObject("CAD light").AddComponent<Light>();
            light.type = LightType.Directional;
            light.intensity = 1.2f;
            light.transform.rotation = Quaternion.Euler(50, -30, 0);
            RenderSettings.ambientLight = new Color(.4f, .4f, .4f);
            EditorSceneManager.SaveScene(scene, ScenePath);
            EditorBuildSettings.scenes = new[] { new EditorBuildSettingsScene(ScenePath, true) };
            AssetDatabase.SaveAssets();
            // Meta's processor preserves custom network/application attributes.
            OVRManifestPreprocessor.GenerateOrUpdateAndroidManifest(true);
            AlignProvisioningAlias();
        }

        static void AlignProvisioningAlias()
        {
            XNamespace android = "http://schemas.android.com/apk/res/android";
            var path = Path.Combine(Application.dataPath, "Plugins/Android/AndroidManifest.xml");
            var manifest = XDocument.Load(path, LoadOptions.PreserveWhitespace);
            var application = manifest.Root?.Elements().SingleOrDefault(element => element.Name.LocalName == "application");
            var launcher = application?.Elements().SingleOrDefault(activity =>
                activity.Name.LocalName == "activity" && activity.Elements().Any(filter =>
                    filter.Name.LocalName == "intent-filter" &&
                    filter.Elements().Any(item => item.Name.LocalName == "action" && (string)item.Attribute(android + "name") == "android.intent.action.MAIN") &&
                    filter.Elements().Any(item => item.Name.LocalName == "category" && (string)item.Attribute(android + "name") == "android.intent.category.LAUNCHER")));
            var alias = application?.Elements().SingleOrDefault(element =>
                element.Name.LocalName == "activity-alias" && (string)element.Attribute(android + "name") == "com.kreoda.quest.AdbProvisioning");
            var launcherName = (string)launcher?.Attribute(android + "name");
            if (alias == null || string.IsNullOrEmpty(launcherName) || (string)alias.Attribute(android + "targetActivity") == launcherName) return;
            alias.SetAttributeValue(android + "targetActivity", launcherName);
            manifest.Save(path, SaveOptions.DisableFormatting);
        }

        static Material Material(string name, string shaderName, Color color, int cull = 2)
        {
            var path = "Assets/Kreoda/Materials/" + name + ".mat";
            var material = AssetDatabase.LoadAssetAtPath<Material>(path);
            var shader = Shader.Find(shaderName);
            if (shader == null) throw new InvalidOperationException("Referenced shader missing: " + shaderName);
            if (material == null)
            {
                material = new Material(shader);
                AssetDatabase.CreateAsset(material, path);
            }
            else if (material.shader != shader) material.shader = shader;
            material.color = color;
            if (material.HasProperty("_Cull")) material.SetInt("_Cull", cull);
            EditorUtility.SetDirty(material);
            return material;
        }

        static void SetHand(OVRHand hand, OVRHand.Hand side, Transform trackingSpace)
        {
            // Core207 exposes hand side to the Inspector as an internal field.
            var serialized = new SerializedObject(hand);
            serialized.FindProperty("HandType").intValue = (int)side;
            serialized.FindProperty("_pointerPoseRoot").objectReferenceValue = trackingSpace;
            serialized.ApplyModifiedPropertiesWithoutUndo();
        }

        static void ConfigureXr()
        {
            if (!EditorBuildSettings.TryGetConfigObject<XRGeneralSettingsPerBuildTarget>(XRGeneralSettings.k_SettingsKey, out var targets))
            {
                targets = ScriptableObject.CreateInstance<XRGeneralSettingsPerBuildTarget>();
                AssetDatabase.CreateAsset(targets, "Assets/Kreoda/Settings/XRGeneralSettings.asset");
                EditorBuildSettings.AddConfigObject(XRGeneralSettings.k_SettingsKey, targets, true);
            }
            if (!targets.HasSettingsForBuildTarget(BuildTargetGroup.Android))
                targets.CreateDefaultSettingsForBuildTarget(BuildTargetGroup.Android);
            if (!targets.HasManagerSettingsForBuildTarget(BuildTargetGroup.Android))
                targets.CreateDefaultManagerSettingsForBuildTarget(BuildTargetGroup.Android);
            var android = targets.SettingsForBuildTarget(BuildTargetGroup.Android);
            android.InitManagerOnStart = true;
            if (!XRPackageMetadataStore.AssignLoader(android.Manager, "UnityEngine.XR.OpenXR.OpenXRLoader", BuildTargetGroup.Android))
                throw new InvalidOperationException("OpenXR loader assignment failed");
            var featureSet = OpenXRFeatureSetManager.GetFeatureSetWithId(BuildTargetGroup.Android, "com.meta.openxr.featureset.metaxr");
            if (featureSet == null) throw new InvalidOperationException("Meta OpenXR feature set missing");
            featureSet.isEnabled = true;
            OpenXRFeatureSetManager.SetFeaturesFromEnabledFeatureSets(BuildTargetGroup.Android);
            var settings = OpenXRSettings.GetSettingsForBuildTargetGroup(BuildTargetGroup.Android);
            settings.GetFeature<MetaXRFeature>().enabled = true;
            settings.GetFeature<OculusTouchControllerProfile>().enabled = true;
            settings.renderMode = OpenXRSettings.RenderMode.SinglePassInstanced;
            EditorUtility.SetDirty(settings);
            EditorUtility.SetDirty(targets);
            AssetDatabase.SaveAssets();
        }

        public static void Build()
        {
            if (!File.Exists(ScenePath)) Prepare();
            ValidatePrepared();
            var sdk = Environment.GetEnvironmentVariable("KREODA_ANDROID_SDK");
            if (string.IsNullOrEmpty(sdk) || !Directory.Exists(sdk)) throw new InvalidOperationException("Android SDK path missing");
            AndroidExternalToolsSettings.sdkRootPath = sdk;
            var androidTools = Path.Combine(EditorApplication.applicationContentsPath, "PlaybackEngines", "AndroidPlayer");
            AndroidExternalToolsSettings.jdkRootPath = Path.Combine(androidTools, "OpenJDK");
            AndroidExternalToolsSettings.ndkRootPath = Path.Combine(androidTools, "NDK");
            var apk = Environment.GetEnvironmentVariable("KREODA_APK_PATH");
            if (string.IsNullOrEmpty(apk) || !Path.IsPathRooted(apk)) throw new InvalidOperationException("APK destination missing");
            var logStackTrace = PlayerSettings.GetStackTraceLogType(LogType.Log);
            BuildReport report;
            try
            {
                // Keep routine player logs while omitting their stack frames.
                PlayerSettings.SetStackTraceLogType(LogType.Log, StackTraceLogType.None);
                report = BuildPipeline.BuildPlayer(new BuildPlayerOptions { scenes = new[] { ScenePath },
                    locationPathName = apk, target = BuildTarget.Android, options = BuildOptions.None });
            }
            finally
            {
                PlayerSettings.SetStackTraceLogType(LogType.Log, logStackTrace);
            }
            var evidence = new BuildEvidence { result = report.summary.result.ToString(),
                totalBytes = report.summary.totalSize, seconds = report.summary.totalTime.TotalSeconds,
                errors = report.summary.totalErrors, warnings = report.summary.totalWarnings,
                output = report.summary.outputPath };
            File.WriteAllText(Environment.GetEnvironmentVariable("KREODA_BUILD_REPORT"), JsonUtility.ToJson(evidence, true));
            if (report.summary.result != BuildResult.Succeeded) throw new InvalidOperationException("Quest build failed");
        }

        public static void WireHome()
        {
            if (!File.Exists(ScenePath)) throw new InvalidOperationException("Saved Quest scene is missing; prepare it first");
            var scene = EditorSceneManager.OpenScene(ScenePath, OpenSceneMode.Single);
            var controls = UnityEngine.Object.FindFirstObjectByType<QuestControls>();
            if (controls == null) throw new InvalidOperationException("Saved Quest scene has no QuestControls");
            controls.Home = controls.GetComponent<QuestHome>() ?? controls.gameObject.AddComponent<QuestHome>();
            EditorUtility.SetDirty(controls);
            EditorSceneManager.MarkSceneDirty(scene);
            if (!EditorSceneManager.SaveScene(scene, ScenePath)) throw new IOException("Could not save Quest Home wiring");
            AssetDatabase.SaveAssets();
        }

        public static void WireAssemblyMates()
        {
            if (!File.Exists(ScenePath)) throw new InvalidOperationException("Saved Quest scene is missing; prepare it first");
            var scene = EditorSceneManager.OpenScene(ScenePath, OpenSceneMode.Single);
            var controls = UnityEngine.Object.FindFirstObjectByType<QuestControls>();
            if (controls == null || controls.Connection == null) throw new InvalidOperationException("Saved Quest scene has no connected QuestControls");
            var mates = controls.GetComponent<QuestAssemblyMates>() ?? controls.gameObject.AddComponent<QuestAssemblyMates>();
            controls.AssemblyMates = mates;
            mates.Connection = controls.Connection;
            EditorUtility.SetDirty(controls);
            EditorUtility.SetDirty(mates);
            EditorSceneManager.MarkSceneDirty(scene);
            if (!EditorSceneManager.SaveScene(scene, ScenePath)) throw new IOException("Could not save Quest assembly mate wiring");
            AssetDatabase.SaveAssets();
        }

        static void ValidatePrepared()
        {
            EditorSceneManager.OpenScene(ScenePath, OpenSceneMode.Single);
            var connection = UnityEngine.Object.FindFirstObjectByType<QuestConnection>();
            var controls = UnityEngine.Object.FindFirstObjectByType<QuestControls>();
            var xr = XRGeneralSettingsPerBuildTarget.XRGeneralSettingsForBuildTarget(BuildTargetGroup.Android);
            var projectConfig = OVRProjectConfig.CachedProjectConfig;
            var centralCamera = controls != null && controls.Rig != null && controls.Rig.centerEyeAnchor != null
                ? controls.Rig.centerEyeAnchor.GetComponent<Camera>() : null;
            if (connection == null || controls == null || controls.Connection != connection || controls.Home == null ||
                controls.AssemblyMates == null || controls.AssemblyMates != controls.GetComponent<QuestAssemblyMates>() ||
                controls.AssemblyMates.Connection != connection ||
                controls.Home != controls.GetComponent<QuestHome>() || controls.PanelMaterial == null || controls.ButtonMaterial == null ||
                controls.PanelMaterial.shader == null || controls.PanelMaterial.shader.name != "Kreoda/QuestUi" ||
                controls.ButtonMaterial.shader == null || controls.ButtonMaterial.shader.name != "Kreoda/QuestUi" || controls.Rig == null ||
                connection.DisplayRoot == null || connection.Section == null || connection.Section.Connection != connection ||
                connection.SurfaceMaterial == null || connection.EdgeMaterial == null ||
                connection.SelectionMaterial == null || connection.PreviewMaterial == null ||
                connection.SectionCapMaterial == null || connection.SectionContourMaterial == null ||
                connection.SurfaceMaterial.shader.name != "Kreoda/SectionSurface" ||
                connection.EdgeMaterial.shader.name != "Kreoda/SectionEdge" ||
                connection.SectionCapMaterial.shader.name != "Kreoda/SectionSurface" ||
                connection.SectionContourMaterial.shader.name != "Kreoda/SectionEdge" ||
                connection.PreviewMaterial == connection.SelectionMaterial || controls.Font == null || controls.LeftHand == null || controls.RightHand == null ||
                connection.TriangleBudget <= 0 || controls.Display == null || controls.Environment == null ||
                controls.Spatial == null || controls.Spatial.Connection != connection || controls.Spatial.Preview == null ||
                controls.Spatial.Dimensions == null || controls.Spatial.Preview.transform.parent != connection.DisplayRoot ||
                controls.Spatial.Dimensions.transform.parent != connection.DisplayRoot ||
                controls.Commands == null || controls.Commands.Connection != connection || controls.Commands.Spatial != controls.Spatial ||
                controls.References == null || controls.References.Connection != connection || controls.References.Commands != controls.Commands ||
                controls.SketchDimensions == null || controls.SketchDimensions.Connection != connection ||
                controls.SketchDimensions.transform.parent != connection.DisplayRoot ||
                controls.Voice == null || controls.Voice.Connection != connection || controls.Voice.Controls != controls ||
                controls.Voice.Audio == null || controls.Voice.Audio.playOnAwake ||
                controls.Environment.Layer == null || controls.Environment.VrReference == null ||
                xr == null || !xr.InitManagerOnStart || !xr.Manager.activeLoaders.Any(loader => loader is OpenXRLoader) ||
                PlayerSettings.GetScriptingBackend(NamedBuildTarget.Android) != ScriptingImplementation.IL2CPP ||
                PlayerSettings.Android.targetArchitectures != AndroidArchitecture.ARM64 ||
                PlayerSettings.Android.minSdkVersion < AndroidSdkVersions.AndroidApiLevel32 ||
                PlayerSettings.Android.applicationEntry != AndroidApplicationEntry.GameActivity ||
                centralCamera == null || centralCamera.clearFlags != CameraClearFlags.SolidColor || centralCamera.backgroundColor.a >= 1f ||
                projectConfig == null || projectConfig.systemLoadingScreenBackground !=
                    OVRProjectConfig.SystemLoadingScreenBackground.ContextualPassthrough)
                throw new InvalidOperationException("Populated ARM64 Quest scene/settings are incomplete; run QuestBuild.Prepare");
        }

        [Serializable]
        sealed class BuildEvidence
        {
            public string result, output;
            public ulong totalBytes;
            public double seconds;
            public int errors, warnings;
        }
    }
}
