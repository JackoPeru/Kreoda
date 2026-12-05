using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Google.FlatBuffers;
using Kreoda.Protocol;
using Kreoda.QuestFoundation;
using Kreoda.Session;
using Kreoda.Session.Generated;
using NUnit.Framework;
using UnityEngine;
using UnityEngine.TestTools;
using Object = UnityEngine.Object;

namespace Kreoda.QuestRuntime.Tests
{
    public class QuestConnectionTests
    {
        [Test]
        public void AuthoritativeBodyVisibilityExcludesHiddenTipsButKeepsLegacyVisible()
        {
            Assert.That(QuestConnection.ShouldRenderBody(new BodyDescriptor { BodyId = "a", Tip = "tip-a", Visible = false }), Is.False);
            Assert.That(QuestConnection.ShouldRenderBody(new BodyDescriptor { BodyId = "b", Tip = "tip-b", Visible = true }), Is.True);
            Assert.That(QuestConnection.ShouldRenderBody(new BodyDescriptor { BodyId = "c", Tip = "tip-c", Visible = null }), Is.True);
        }

        [Test]
        public void SurfacePresentationUsesCanonicalKindsAndDirectInstanceSourceOnly()
        {
            var features = new[]
            {
                new FeatureDescriptor { FeatureId = "surface", Type = "SurfaceExtrude" },
                new FeatureDescriptor { FeatureId = "revolve-surface", Type = "SurfaceRevolve" },
                new FeatureDescriptor { FeatureId = "loft-surface", Type = "SurfaceLoft" },
                new FeatureDescriptor { FeatureId = "sewn-surface", Type = "SurfaceSew" },
                new FeatureDescriptor { FeatureId = "offset-surface", Type = "SurfaceOffset" },
                new FeatureDescriptor { FeatureId = "sweep-surface", Type = "SurfaceSweep" },
                new FeatureDescriptor { FeatureId = "trim-surface", Type = "SurfaceTrim" },
                new FeatureDescriptor { FeatureId = "extend-surface", Type = "SurfaceExtend" },
                new FeatureDescriptor { FeatureId = "sweep-instance", Type = "Instance", DependsOn = new[] { "sweep-surface" } },
                new FeatureDescriptor { FeatureId = "offset-instance", Type = "Instance", DependsOn = new[] { "offset-surface" } },
                new FeatureDescriptor { FeatureId = "trim-instance", Type = "Instance", DependsOn = new[] { "trim-surface" } },
                new FeatureDescriptor { FeatureId = "extend-instance", Type = "Instance", DependsOn = new[] { "extend-surface" } },
                new FeatureDescriptor { FeatureId = "instance", Type = "Instance", DependsOn = new[] { "surface" } },
                new FeatureDescriptor { FeatureId = "nested", Type = "Instance", DependsOn = new[] { "instance" } },
                new FeatureDescriptor { FeatureId = "sewn", Type = "SurfaceLoftSewnSolid" },
                new FeatureDescriptor { FeatureId = "sewn-solid", Type = "SurfaceSewnSolid" },
                new FeatureDescriptor { FeatureId = "thickened", Type = "SurfaceFaceThicken" },
                new FeatureDescriptor { FeatureId = "thickened-body", Type = "SurfaceThicken" },
                new FeatureDescriptor { FeatureId = "thickened-instance", Type = "Instance", DependsOn = new[] { "thickened-body" } },
                new FeatureDescriptor { FeatureId = "sewn-solid-instance", Type = "Instance", DependsOn = new[] { "sewn-solid" } },
                new FeatureDescriptor { FeatureId = "trim-lookalike", Type = "SurfaceTrimPreview" },
                new FeatureDescriptor { FeatureId = "extend-lookalike", Type = "SurfaceExtendSewnSolid" },
                new FeatureDescriptor { FeatureId = "empty-instance", Type = "Instance", DependsOn = Array.Empty<string>() },
                new FeatureDescriptor { FeatureId = "null-owner-instance", Type = "Instance", DependsOn = new string[] { null } },
                new FeatureDescriptor { FeatureId = "multiple-owner-instance", Type = "Instance", DependsOn = new[] { "trim-surface", "extend-surface" } },
                new FeatureDescriptor { FeatureId = "missing-owner-instance", Type = "Instance", DependsOn = new[] { "missing-owner" } },
                new FeatureDescriptor { FeatureId = "cycle", Type = "Instance", DependsOn = new[] { "cycle" } },
            };
            Assert.That(QuestConnection.IsSurfaceFeature(features, "surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "revolve-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "loft-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "sewn-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "offset-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "sweep-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "trim-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "extend-surface"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "sweep-instance"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "offset-instance"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "trim-instance"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "extend-instance"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "instance"), Is.True);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "nested"), Is.False,
                "nested instances remain unsupported by the CAD contract");
            Assert.That(QuestConnection.IsSurfaceFeature(features, "sewn"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "sewn-solid"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "thickened"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "thickened-body"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "thickened-instance"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "sewn-solid-instance"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "trim-lookalike"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "extend-lookalike"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "empty-instance"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "null-owner-instance"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "multiple-owner-instance"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "missing-owner-instance"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "cycle"), Is.False);
            Assert.That(QuestConnection.IsSurfaceFeature(features, "missing"), Is.False);
        }

        [Test]
        public void SurfaceFeatureLookupKeepsFirstOrdinalNonEmptyDescriptor()
        {
            var features = new FeatureDescriptor[]
            {
                null,
                new FeatureDescriptor { FeatureId = null, Type = "SurfaceExtrude" },
                new FeatureDescriptor { FeatureId = "", Type = "SurfaceExtrude" },
                new FeatureDescriptor { FeatureId = "duplicate-solid", Type = "Extrude" },
                new FeatureDescriptor { FeatureId = "duplicate-solid", Type = "SurfaceExtrude" },
                new FeatureDescriptor { FeatureId = "duplicate-surface", Type = "SurfaceSweep" },
                new FeatureDescriptor { FeatureId = "duplicate-surface", Type = "Extrude" },
                new FeatureDescriptor { FeatureId = "owner", Type = "Extrude" },
                new FeatureDescriptor { FeatureId = "owner", Type = "SurfaceLoft" },
                new FeatureDescriptor { FeatureId = "instance-from-owner", Type = "Instance", DependsOn = new[] { "owner" } },
                new FeatureDescriptor { FeatureId = "surface-owner", Type = "SurfaceRevolve" },
                new FeatureDescriptor { FeatureId = "surface-owner", Type = "Extrude" },
                new FeatureDescriptor { FeatureId = "instance-from-surface", Type = "Instance", DependsOn = new[] { "surface-owner" } },
                new FeatureDescriptor { FeatureId = "nested-instance", Type = "Instance", DependsOn = new[] { "instance-from-surface" } },
                new FeatureDescriptor { FeatureId = "case", Type = "Extrude" },
                new FeatureDescriptor { FeatureId = "CASE", Type = "SurfaceTrim" }
            };
            var lookup = QuestConnection.BuildSurfaceFeatureLookup(features);

            Assert.That(lookup.IsSurfaceFeature("duplicate-solid"), Is.False);
            Assert.That(lookup.IsSurfaceFeature("duplicate-surface"), Is.True);
            Assert.That(lookup.IsSurfaceFeature("instance-from-owner"), Is.False);
            Assert.That(lookup.IsSurfaceFeature("instance-from-surface"), Is.True);
            Assert.That(lookup.IsSurfaceFeature("nested-instance"), Is.False);
            Assert.That(lookup.IsSurfaceFeature("case"), Is.False);
            Assert.That(lookup.IsSurfaceFeature("CASE"), Is.True);
            Assert.That(lookup.IsSurfaceFeature(null), Is.False);
            Assert.That(lookup.IsSurfaceFeature(""), Is.False);
            Assert.That(lookup.IsSurfaceFeature("missing"), Is.False);
        }
        const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;

        [Test]
        public void SpatialAnchorScopeCannotUseSavedOrDiscoveredPcWithoutActiveAuthentication()
        {
            var root = new GameObject("Stable authenticated anchor PC scope");
            var connection = root.AddComponent<QuestConnection>();
            var savedType = typeof(QuestConnection).GetNestedType("SavedDevice", BindingFlags.NonPublic);
            Assert.That(savedType, Is.Not.Null);
            var saved = Activator.CreateInstance(savedType, true);
            savedType.GetField("PcId").SetValue(saved, Guid.NewGuid().ToString("D"));
            savedType.GetField("Endpoint").SetValue(saved, "ws://192.168.10.90:9421");
            typeof(QuestConnection).GetField("_saved", Private).SetValue(connection, saved);
            try
            {
                Assert.That(connection.ActiveAuthenticatedPcId, Is.Null,
                    "Saved credentials do not prove an active authenticated PC");
                typeof(QuestConnection).GetProperty("Connected").SetValue(connection, true);
                Assert.That(connection.ActiveAuthenticatedPcId, Is.Null,
                    "A UI flag without an authenticated active SessionClient must not bind room data");
                typeof(QuestConnection).GetProperty("Connected").SetValue(connection, false);
                savedType.GetField("PcId").SetValue(saved, "");
                Assert.That(connection.ActiveAuthenticatedPcId, Is.Null,
                    "Empty/rotated PC credentials must fail closed");
            }
            finally { DestroyRoot(root); }
        }
        static void DestroyRoot(GameObject root)
        {
            // EditMode fixtures call Reconnect without Awake. Explicitly stop
            // those workers before Unity removes the native component; otherwise
            // their reconnect loops can reach the next fixture's UDP listener.
            foreach (var connection in root.GetComponentsInChildren<QuestConnection>(true))
                typeof(QuestConnection).GetMethod("OnDestroy", Private).Invoke(connection, null);
            Object.DestroyImmediate(root);
        }

        [Test]
        public void ExplicitEditorShutdownIsIdempotent()
        {
            var root = new GameObject("Explicit shutdown fixture");
            var connection = root.AddComponent<QuestConnection>();
            typeof(QuestConnection).GetField("_run", Private).SetValue(connection, new CancellationTokenSource());
            var shutdown = typeof(QuestConnection).GetMethod("OnDestroy", Private);
            try
            {
                Assert.DoesNotThrow(() => shutdown.Invoke(connection, null));
                Assert.DoesNotThrow(() => shutdown.Invoke(connection, null));
            }
            finally { DestroyRoot(root); }
        }

        [Test]
        public void StartingNewDiscoveryClearsStalePeersButRetainsSelectedStablePcIdentity()
        {
            var root = new GameObject("Discovery generation fixture");
            try
            {
                var connection = root.AddComponent<QuestConnection>();
                var selected = new DiscoveredSessionPc(Guid.NewGuid().ToString("D"), "Duplicate studio",
                    new Uri("ws://127.0.0.1:44101"), new Uri("http://127.0.0.1:44102/pair"));
                var other = new DiscoveredSessionPc(Guid.NewGuid().ToString("D"), "Duplicate studio",
                    new Uri("ws://127.0.0.1:44103"), new Uri("http://127.0.0.1:44104/pair"));
                typeof(QuestConnection).GetProperty("AvailablePcs").SetValue(connection,
                    new[] { other, selected });
                connection.SelectPc(selected.PcId);
                Assert.That(connection.AvailablePcs, Is.Empty,
                    "A new scan must not display stale peers from the prior generation");
                Assert.That(typeof(QuestConnection).GetField("_chosenPcId", Private).GetValue(connection),
                    Is.EqualTo(selected.PcId), "same-name devices must retain exact selected identity");
            }
            finally { DestroyRoot(root); }
        }

        [Test]
        public void ForgetDoesNotClearActiveIdentityWhenCacheRemovalFailsAndDeviceFileIsMissing()
        {
            var directory = Path.Combine(Path.GetTempPath(), "kreoda-forget-failure-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            var file = Path.Combine(directory, "device.dat");
            var root = new GameObject("Forget storage failure fixture");
            try
            {
                var connection = root.AddComponent<QuestConnection>();
                typeof(QuestConnection).GetField("_credentialFile", Private).SetValue(connection, file);
                var savedType = typeof(QuestConnection).GetNestedType("SavedDevice", BindingFlags.NonPublic);
                var saved = Activator.CreateInstance(savedType, true);
                var pcId = Guid.NewGuid().ToString("D");
                savedType.GetField("PcId").SetValue(saved, pcId);
                typeof(QuestConnection).GetField("_saved", Private).SetValue(connection, saved);

                var assembly = typeof(QuestConnection).Assembly;
                var recordType = assembly.GetType("Kreoda.QuestRuntime.QuestPcCredentialRecord");
                var store = assembly.GetType("Kreoda.QuestRuntime.QuestPcCredentials");
                var record = Activator.CreateInstance(recordType, true);
                var fields = new[] { "PcId", "Name", "Endpoint", "DeviceId", "Credential", "LogicalId", "InstallationId" };
                var values = new[] { pcId, "Studio", "ws://127.0.0.1:9842/", "device-a", new string('a', 43),
                    "client-" + Guid.NewGuid().ToString("D"), Guid.NewGuid().ToString("D") };
                for (var i = 0; i < fields.Length; i++)
                    recordType.GetField(fields[i], BindingFlags.Instance | BindingFlags.NonPublic).SetValue(record, values[i]);
                var records = Array.CreateInstance(recordType, 1);records.SetValue(record, 0);
                var cache = file + ".pcs";
                store.GetMethod("Write", BindingFlags.Static | BindingFlags.NonPublic).Invoke(null, new object[] { cache, records });
                Directory.CreateDirectory(cache + ".tmp"); // File.Replace cannot write the replacement.
                Assert.That(File.Exists(file), Is.False, "exercise missing active device file");

                connection.Forget();

                Assert.That(typeof(QuestConnection).GetField("_saved", Private).GetValue(connection), Is.SameAs(saved));
                Assert.That(connection.Status, Does.Contain("non dimenticato"));
                Assert.That(((IDictionary)store.GetMethod("Read", BindingFlags.Static | BindingFlags.NonPublic)
                    .Invoke(null, new object[] { cache })).Contains(pcId), Is.True);
            }
            finally { DestroyRoot(root);Directory.Delete(directory, true); }
        }

        [Test]
        public void DeviceFileMigratesLegacyCredentialsAndAtomicallyRetainsAutomaticIdentity()
        {
            var directory = Path.Combine(Path.GetTempPath(), "kreoda-device-migration-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            var file = Path.Combine(directory, "device.dat");
            var root = new GameObject("Device migration fixture");
            try
            {
                var connection = root.AddComponent<QuestConnection>();
                typeof(QuestConnection).GetField("_credentialFile", Private).SetValue(connection, file);
                var logicalId = "client-" + Guid.NewGuid().ToString("D");
                using (var writer = new BinaryWriter(File.Create(file)))
                {
                    writer.Write(1);writer.Write("ws://192.168.1.8:9842");writer.Write("device-" + Guid.NewGuid().ToString("D"));
                    writer.Write(new string('a', 43));writer.Write(logicalId);
                }
                var read = typeof(QuestConnection).GetMethod("ReadDevice", Private);
                var write = typeof(QuestConnection).GetMethod("WriteDevice", Private);
                var legacy = read.Invoke(connection, null);
                Assert.That(legacy, Is.Not.Null);
                var type = legacy.GetType();
                var pcId = Guid.NewGuid().ToString("D");
                type.GetField("PcId").SetValue(legacy, pcId);type.GetField("Name").SetValue(legacy, "Studio");
                write.Invoke(connection, new[] { legacy });
                write.Invoke(connection, new[] { legacy }); // Actual atomic replacement path, not just initial creation.
                var current = read.Invoke(connection, null);
                Assert.That(type.GetField("PcId").GetValue(current), Is.EqualTo(pcId));
                Assert.That(type.GetField("Credential").GetValue(current), Is.EqualTo(new string('a', 43)));
                Assert.That(type.GetField("LogicalId").GetValue(current), Is.EqualTo(logicalId));
                Assert.That(Guid.TryParse((string)type.GetField("InstallationId").GetValue(current), out _), Is.True);
                Assert.That(File.Exists(file + ".tmp"), Is.False);
            }
            finally { DestroyRoot(root);Directory.Delete(directory, true); }
        }

        [Test]
        public void DatumObservationsTrackCurrentRevisionRemovalDocumentAndConnectionWithoutMeshes()
        {
            var root = new GameObject("Owned datum connection test");
            var display = new GameObject("Owned datum display root");display.transform.SetParent(root.transform, false);
            var connection = root.AddComponent<QuestConnection>();connection.DisplayRoot = display.transform;
            var run = new CancellationTokenSource();
            try
            {
                var plane = Datum("11111111-1111-4111-8111-111111111111", "DatumPlane", "ok",
                    "\"originMm\":[10,20,30],\"xAxis\":[1,0,0],\"yAxis\":[0,1,0],\"normal\":[0,0,1]");
                var initial = Model("session", "document-a", 4, plane);
                var client = NewClient(initial);
                var scene = (QuestSceneState)typeof(QuestConnection).GetField("_scene", Private).GetValue(connection);
                var generation = scene.BeginConnection();
                typeof(QuestConnection).GetField("_run", Private).SetValue(connection, run);
                typeof(QuestConnection).GetField("_client", Private).SetValue(connection, client);
                typeof(QuestConnection).GetProperty("Connected").SetValue(connection, true);

                Capture(connection, client, run, generation, initial);
                Update(connection);
                var oldView = System.Linq.Enumerable.Single(connection.DatumViews);
                var commands = root.AddComponent<QuestCommands>();commands.Connection = connection;
                commands.SelectDatum(oldView);
                var contextSelection = typeof(QuestCommands).GetMethod("CurrentSelection", Private);
                Assert.That(contextSelection.Invoke(commands, null), Is.True);
                var reconnect = scene.BeginConnection();
                Capture(connection, client, run, reconnect, initial);Update(connection);
                Assert.That(connection.IsCurrentDatum(oldView), Is.True);
                Assert.That(contextSelection.Invoke(commands, null), Is.False, "old command context must not survive a same-revision connection generation");
                generation = reconnect;
                Assert.That(oldView.FeatureId, Is.EqualTo("11111111-1111-4111-8111-111111111111"));
                Assert.That(oldView.Revision, Is.EqualTo(4));
                Assert.That(connection.IsCurrentDatum(oldView), Is.True);
                Assert.That(connection.Views, Is.Empty);
                Assert.That(connection.PendingMeshCount, Is.Zero);

                var stale = Model("session", "document-a", 5, plane);
                var current = Model("session", "document-a", 6,
                    Datum("22222222-2222-4222-8222-222222222222", "DatumPoint", "ok", "\"positionMm\":[100,200,300]"));
                SetModel(client, stale);Capture(connection, client, run, generation, stale);
                SetModel(client, current);Capture(connection, client, run, generation, current);
                Update(connection);
                Assert.That(connection.DatumViews.Count, Is.EqualTo(1));
                Assert.That(System.Linq.Enumerable.Single(connection.DatumViews).FeatureId, Is.EqualTo("22222222-2222-4222-8222-222222222222"));
                Assert.That(connection.IsCurrentDatum(oldView), Is.False);
                Assert.That(connection.Views, Is.Empty);
                Assert.That(connection.PendingMeshCount, Is.Zero);

                var removed = Model("session", "document-a", 7);
                SetModel(client, removed);Capture(connection, client, run, generation, removed);Update(connection);
                Assert.That(connection.DatumViews, Is.Empty);

                var replacement = Model("session", "document-b", 1,
                    Datum("22222222-2222-4222-8222-222222222222", "DatumPoint", "ok", "\"positionMm\":[1,2,3]"));
                SetModel(client, replacement);Capture(connection, client, run, generation, replacement);Update(connection);
                var replacementView = System.Linq.Enumerable.Single(connection.DatumViews);
                Assert.That(connection.IsCurrentDatum(replacementView), Is.True);
                Assert.That(connection.IsCurrentDatum(oldView), Is.False, "document replacement must revoke old view identity");

                var newGeneration = scene.BeginConnection();
                Assert.That(connection.IsCurrentDatum(replacementView), Is.False, "reconnect must await its own accepted observation even at the same revision");
                Capture(connection, client, run, generation, replacement);Update(connection);
                Assert.That(connection.IsCurrentDatum(replacementView), Is.False, "old generation capture cannot restore a target");
                Capture(connection, client, run, newGeneration, replacement);Update(connection);
                Assert.That(connection.IsCurrentDatum(replacementView), Is.True);

                connection.Forget();
                Assert.That(connection.DatumViews.Count, Is.EqualTo(1), "offline guide may stay visible");
                Assert.That(connection.IsCurrentDatum(replacementView), Is.False, "offline guide cannot publish or feed voice");
            }
            finally { DestroyRoot(root);run.Dispose(); }
        }

        [TestCase("INVALID_JSON")]
        [TestCase("UNKNOWN_NATIVE_CODE")]
        [TestCase("CANCELLED")]
        public void UnconfirmedReferenceErrorsRemainUncertain(string code)
        {
            var failure = typeof(QuestCommands).GetMethod("ReferenceFailure", BindingFlags.Static | BindingFlags.NonPublic);
            var result = (string)failure.Invoke(null, new object[] { true, false, new SessionException(code, "wire detail") });
            Assert.That(result, Does.Contain("Esito incerto").And.Contain(code));
            Assert.That(result, Does.Not.Contain("PC ha rifiutato"));
        }

        [Test]
        public void ReferenceFailureDistinguishesNativeRejectionFromAcceptedCommandRefreshFailure()
        {
            var failure = typeof(QuestCommands).GetMethod("ReferenceFailure", BindingFlags.Static | BindingFlags.NonPublic);
            var rejected = (string)failure.Invoke(null, new object[] { true, false, new SessionException("DATUM_FAILED", "bad frame") });
            var refresh = (string)failure.Invoke(null, new object[] { true, true, new SessionException("INVALID_JSON", "snapshot reply") });
            Assert.That(rejected, Does.Contain("PC ha rifiutato").And.Contain("DATUM_FAILED").And.Contain("bad frame"));
            Assert.That(refresh, Does.Contain("PC ha accettato").And.Contain("vista non aggiornata"));
        }

        static JsonElement Datum(string id, string kind, string status, string geometry)
        {
            using var json = JsonDocument.Parse("{\"featureId\":\"" + id + "\",\"kind\":\"" + kind + "\",\"status\":\"" + status + "\",\"resolved\":{" + geometry + "}}");
            return json.RootElement.Clone();
        }
        static JsonElement ParseJson(string json)
        {
            using var document = JsonDocument.Parse(json);
            return document.RootElement.Clone();
        }
        static SessionModelState Model(string session, string document, long revision, params JsonElement[] datums) =>
            new SessionModelState(session, document, revision, Array.Empty<JsonElement>(), Array.Empty<JsonElement>(), Array.Empty<JsonElement>()) { Datums = datums };
        static SessionClient NewClient(SessionModelState model)
        {
            var client = (SessionClient)typeof(SessionClient).GetConstructor(Private, null, Type.EmptyTypes, null).Invoke(null);
            SetModel(client, model);return client;
        }
        static void SetModel(SessionClient client, SessionModelState model) =>
            typeof(SessionClient).GetField("_model", Private).SetValue(client, model);
        static void Capture(QuestConnection connection, SessionClient client, CancellationTokenSource run,
            long generation, SessionModelState model) =>
            typeof(QuestConnection).GetMethod("Capture", Private).Invoke(connection, new object[] { run, client, generation, model, null });
        static void Update(QuestConnection connection) => typeof(QuestConnection).GetMethod("Update", Private).Invoke(connection, null);
        static IEnumerator WaitFor(Func<bool> condition, Action pump, Stopwatch wait, string failure)
        {
            wait.Restart();
            while (!condition() && wait.Elapsed.TotalSeconds < 10) { pump();yield return null; }
            Assert.That(condition(), Is.True, failure);
        }

        [UnityTest]
        public IEnumerator PairAndReconnectUploadAuthenticNativeMeshThroughActualUnityClient() => ExerciseWireClient(false);

        [UnityTest]
        public IEnumerator UsbBootstrapPairsAndReconnectsOverLoopbackWithActualMesh() => ExerciseWireClient(true);

        [UnityTest]
        public IEnumerator LegacyCredentialReconnectNeverSendsSecretsToAnUnrelatedDiscoveredPc() => ExerciseWireClient(false, false, false, "wrong");

        [UnityTest]
        public IEnumerator LegacyCredentialAutomaticallyUpgradesOnlyAfterPcProvesExistingTrust() => ExerciseWireClient(false, false, false, "known");

        [UnityTest]
        public IEnumerator Version2SavedEndpointReconnectsWhenOnlyAForeignPcAnswersDiscovery() => ExerciseWireClient(false, false, false, "v2-wrong");

        [UnityTest]
        public IEnumerator SelectingAnotherPcUsesItsOwnIdentityAndKeepsFirstPcIdentity() => ExercisePcSwitch();
        [UnityTest] public IEnumerator RejectedPcCannotReplaceActiveCredentials() => ExercisePcSwitch("reject");
        [UnityTest] public IEnumerator InvalidPcSnapshotCannotReplaceActiveCredentials() => ExercisePcSwitch("bad-snapshot");
        [UnityTest] public IEnumerator LateCancelledPcCannotReplaceNewSelection() => ExercisePcSwitch("late");
        [UnityTest] public IEnumerator LostBootstrapAcknowledgementReusesPendingIdentityAfterRestart() => ExercisePcSwitch("lost-ack");
        [UnityTest] public IEnumerator CorruptOptionalCachePreservesActivePcIdentity() => ExercisePcSwitch("corrupt");
        [UnityTest] public IEnumerator ActiveCredentialStorageFailurePreservesPriorPc() => ExercisePcSwitch("active-storage");
        [UnityTest] public IEnumerator UnreachableLegacySetupAutomaticallyEnrollsUniquePcWithFreshSecret() => ExercisePcSwitch("legacy-offline");

        [UnityTest] public IEnumerator InitialAutomaticBootstrapGetsFreshTimeoutBudget() => ExerciseAutomaticPairing("timeout");
        [UnityTest] public IEnumerator PendingAutomaticBootstrapSurvivesPauseResume() => ExerciseAutomaticPairing("resume");
        [UnityTest] public IEnumerator PendingAutomaticBootstrapPublishesConsentStatus() => ExerciseAutomaticPairing("prompt");
        [UnityTest] public IEnumerator PairingDenialDoesNotRetryOnResumeAndExplicitRetryConnects() => ExerciseAutomaticPairing("denied-retry");
        [UnityTest] public IEnumerator PairingDenialHasDistinctStatus() => ExerciseAutomaticPairing("denied-status");

        IEnumerator ExerciseAutomaticPairing(string mode)
        {
            var repository = Path.GetFullPath(Path.Combine(Application.dataPath, "../../.."));
            var id = Guid.NewGuid().ToString("N");
            var temporaryDirectory = Path.GetTempPath();
            var metadata = Path.Combine(temporaryDirectory, "kreoda-consent-" + id + ".json");
            var credentials = Path.Combine(temporaryDirectory, "kreoda-consent-" + id + ".dat");
            var mesh = Path.Combine(repository, "packages/protocol/fixtures/native-blind-hole.meshfb");
            var delay = mode == "timeout" || mode == "resume" || mode == "prompt" ? 18000 : 0;
            var denied = mode == "denied-retry" || mode == "denied-status";
            var desktopPackage = Environment.GetEnvironmentVariable("KREODA_DESKTOP_PACKAGE");
            File.WriteAllText(metadata, JsonSerializer.Serialize(new { file = mesh, multiPc = true, onlyPcA = true,
                pairResponseDelayMs = delay, pairDeniedFirst = denied,
                pairDenialResponseDelayMs = mode == "denied-retry" ? 500 : 0, desktopPackage }));
            var start = new ProcessStartInfo("node", "\"" + Path.Combine(Application.dataPath,
                "Kreoda/Tests/Editor/QuestWireFixture.mjs") + "\" \"" + metadata + "\"")
            { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            if (!string.IsNullOrEmpty(desktopPackage)) start.EnvironmentVariables["KREODA_DESKTOP_PACKAGE"] = desktopPackage;
            using var server = Process.Start(start);
            var root = new GameObject("Automatic pairing consent test");
            try
            {
                var ready = server.StandardOutput.ReadLineAsync();
                var wait = Stopwatch.StartNew();
                while (!ready.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                Assert.That(ready.IsCompletedSuccessfully, Is.True,
                    "automatic pairing fixture did not start: " + (server.HasExited ? server.StandardError.ReadToEnd() : "running"));

                var connection = root.AddComponent<QuestConnection>();
                typeof(QuestConnection).GetField("_credentialFile", Private).SetValue(connection, credentials);
                var update = typeof(QuestConnection).GetMethod("Update", Private);
                connection.Reconnect();
                wait.Restart();
                while (connection.AvailablePcs.Length < 1 && wait.Elapsed.TotalSeconds < 12)
                { update.Invoke(connection, null);yield return null; }
                Assert.That(connection.AvailablePcs.Length, Is.EqualTo(1), connection.Status);
                var pc = connection.AvailablePcs.Single(value => value.PcId == pcAIdForTest);
                var bootstrap = pc.Bootstrap;

                wait.Restart();
                while (wait.Elapsed.TotalSeconds < 12)
                {
                    update.Invoke(connection, null);
                    var audit = ReadFixtureAuditAsync(bootstrap);
                    while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 12) { update.Invoke(connection, null);yield return null; }
                    Assert.That(audit.IsCompletedSuccessfully, Is.True, "automatic pairing audit failed");
                    using (var snapshot = audit.GetAwaiter().GetResult())
                    {
                        var requests = snapshot.RootElement.GetProperty("pairRequests").GetInt32();
                        var denials = snapshot.RootElement.GetProperty("pairDenials").GetInt32();
                        if (requests > 0)
                        {
                            if (mode == "prompt")
                            {
                                update.Invoke(connection, null);
                                Assert.That(connection.Status, Is.EqualTo("Conferma sul PC"));
                                yield break;
                            }
                            if (mode == "resume")
                            {
                                typeof(QuestConnection).GetMethod("OnApplicationPause", Private).Invoke(connection, new object[] { true });
                                typeof(QuestConnection).GetMethod("OnApplicationPause", Private).Invoke(connection, new object[] { false });
                                wait.Restart();
                                while (wait.Elapsed.TotalSeconds < 2)
                                { update.Invoke(connection, null);yield return null; }
                                var resumed = ReadFixtureAuditAsync(bootstrap);
                                while (!resumed.IsCompleted) { update.Invoke(connection, null);yield return null; }
                                using var afterResume = resumed.GetAwaiter().GetResult();
                                Assert.That(afterResume.RootElement.GetProperty("pairRequests").GetInt32(), Is.EqualTo(1),
                                    "pause/resume restarted pending automatic bootstrap");
                                yield break;
                            }
                            if (mode == "timeout")
                            {
                                wait.Restart();
                                while (!connection.Connected && wait.Elapsed.TotalSeconds < 24)
                                { update.Invoke(connection, null);yield return null; }
                                var completedAudit = ReadFixtureAuditAsync(bootstrap);
                                while (!completedAudit.IsCompleted) { update.Invoke(connection, null);yield return null; }
                                using var completed = completedAudit.GetAwaiter().GetResult();
                                var pairRequests = completed.RootElement.GetProperty("pairRequests").GetInt32();
                                var metrics = "pairRequests=" + pairRequests + "; connected=" + connection.Connected +
                                    "; status=" + connection.Status;
                                UnityEngine.Debug.Log("KREODA_CONSENT_TIMEOUT " + metrics);
                                Assert.That(pairRequests == 1 && connection.Connected, Is.True, metrics);
                                yield break;
                            }
                            if (mode == "denied-status" && denials > 0)
                            {
                                wait.Restart();
                                while (connection.Status == "Conferma sul PC" && wait.Elapsed.TotalSeconds < 5)
                                { update.Invoke(connection, null);yield return null; }
                                Assert.That(connection.Status, Is.EqualTo("Abbinamento rifiutato"));
                                yield break;
                            }
                            if (mode == "denied-retry" && denials > 0)
                            {
                                typeof(QuestConnection).GetMethod("OnApplicationPause", Private).Invoke(connection, new object[] { true });
                                typeof(QuestConnection).GetMethod("OnApplicationPause", Private).Invoke(connection, new object[] { false });
                                wait.Restart();
                                while (wait.Elapsed.TotalSeconds < 2)
                                { update.Invoke(connection, null);yield return null; }
                                var afterResumeTask = ReadFixtureAuditAsync(bootstrap);
                                while (!afterResumeTask.IsCompleted) { update.Invoke(connection, null);yield return null; }
                                using var afterResume = afterResumeTask.GetAwaiter().GetResult();
                                var requestCountAfterResume = afterResume.RootElement.GetProperty("pairRequests").GetInt32();

                                connection.Reconnect();
                                wait.Restart();
                                while (!connection.Connected && wait.Elapsed.TotalSeconds < 12)
                                { update.Invoke(connection, null);yield return null; }
                                var retryTask = ReadFixtureAuditAsync(bootstrap);
                                while (!retryTask.IsCompleted) { update.Invoke(connection, null);yield return null; }
                                using var afterRetry = retryTask.GetAwaiter().GetResult();
                                var totalRequests = afterRetry.RootElement.GetProperty("pairRequests").GetInt32();
                                var metrics = "afterResume=" + requestCountAfterResume + "; total=" + totalRequests +
                                    "; connected=" + connection.Connected + "; status=" + connection.Status;
                                UnityEngine.Debug.Log("KREODA_CONSENT_DENIAL_RETRY " + metrics);
                                Assert.That(requestCountAfterResume == 1 && connection.Connected && totalRequests == 2,
                                    Is.True, metrics);
                                yield break;
                            }
                            if (connection.Connected) { Assert.Fail("denial fixture connected before assertion");yield break; }
                        }
                    }
                    yield return null;
                }
                Assert.Fail("automatic pairing request did not reach loopback fixture");
            }
            finally
            {
                DestroyRoot(root);
                if (!server.HasExited) server.Kill();
                server.WaitForExit(5000);
                foreach (var path in new[] { metadata, credentials, credentials + ".pcs", credentials + ".tmp", credentials + ".pcs.tmp" })
                {
                    if (File.Exists(path)) File.Delete(path);
                    if (Directory.Exists(path)) Directory.Delete(path);
                }
            }
        }

        IEnumerator ExercisePcSwitch(string mode = null)
        {
            var repository = Path.GetFullPath(Path.Combine(Application.dataPath, "../../.."));
            var id = Guid.NewGuid().ToString("N");
            var metadata = Path.Combine(Path.GetTempPath(), "kreoda-two-pc-" + id + ".json");
            var credentials = Path.Combine(Path.GetTempPath(), "kreoda-two-pc-" + id + ".dat");
            var mesh = Path.Combine(repository, "packages/protocol/fixtures/native-blind-hole.meshfb");
            File.WriteAllText(metadata, JsonSerializer.Serialize(new { file = mesh, multiPc = true, switchMode = mode }));
            var start = new ProcessStartInfo("node", "\"" + Path.Combine(Application.dataPath,
                "Kreoda/Tests/Editor/QuestWireFixture.mjs") + "\" \"" + metadata + "\"")
            { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            using var server = Process.Start(start);
            var root = new GameObject("Two PC identity test");
            try
            {
                var ready = server.StandardOutput.ReadLineAsync();
                var wait = Stopwatch.StartNew();
                while (!ready.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                Assert.That(ready.IsCompleted, Is.True, "two-PC fixture did not start");
                var connection = root.AddComponent<QuestConnection>();
                typeof(QuestConnection).GetField("_credentialFile", Private).SetValue(connection, credentials);
                if (mode == "legacy-offline")
                {
                    var unused = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
                    unused.Start();var port = ((IPEndPoint)unused.LocalEndpoint).Port;unused.Stop();
                    using (var writer = new BinaryWriter(File.Create(credentials)))
                    {
                        writer.Write(1);writer.Write("ws://127.0.0.1:" + port);writer.Write("device-old");
                        writer.Write(new string('L', 43));writer.Write("client-" + Guid.NewGuid().ToString("D"));
                    }
                    typeof(QuestConnection).GetField("_saved", Private).SetValue(connection,
                        typeof(QuestConnection).GetMethod("ReadDevice", Private).Invoke(connection, null));
                }
                var update = typeof(QuestConnection).GetMethod("Update", Private);
                connection.Reconnect();
                wait.Restart();
                if (mode == "legacy-offline")
                {
                    while (!connection.Connected && wait.Elapsed.TotalSeconds < 15)
                    { update.Invoke(connection, null);yield return null; }
                    Assert.That(connection.Connected, Is.True, connection.Status);
                    Assert.That(connection.AvailablePcs.Single().PcId, Is.EqualTo(pcAIdForTest));
                    var saved = typeof(QuestConnection).GetMethod("ReadDevice", Private).Invoke(connection, null);
                    Assert.That(saved.GetType().GetField("Credential").GetValue(saved), Is.Not.EqualTo(new string('L', 43)));
                    Assert.That(saved.GetType().GetField("PcId").GetValue(saved), Is.EqualTo(pcAIdForTest));
                    var legacyAuditTask = ReadFixtureAuditAsync(connection.AvailablePcs.Single().Bootstrap);
                    wait.Restart();
                    while (!legacyAuditTask.IsCompleted && wait.Elapsed.TotalSeconds < 5) yield return null;
                    Assert.That(legacyAuditTask.IsCompletedSuccessfully, Is.True);
                    using var audit = legacyAuditTask.GetAwaiter().GetResult();
                    var bootstraps = audit.RootElement.GetProperty("bootstraps").EnumerateArray().ToArray();
                    Assert.That(bootstraps.Length, Is.GreaterThanOrEqualTo(1));
                    Assert.That(bootstraps.Select(item => item.GetProperty("credential").GetString()).Distinct().Count(), Is.EqualTo(1),
                        "Bootstrap installations: " + string.Join(",", bootstraps.Select(item => item.GetProperty("installationId").GetString())) +
                        "; saved installation: " + saved.GetType().GetField("InstallationId").GetValue(saved) +
                        "; live connections: " + string.Join(",", Object.FindObjectsByType<QuestConnection>(FindObjectsSortMode.None).Select(item => item.name)));
                    Assert.That(bootstraps.Select(item => item.GetProperty("installationId").GetString()).Distinct().Count(), Is.EqualTo(1));
                    Assert.That(bootstraps[0].GetProperty("credential").GetString(),
                        Is.EqualTo(saved.GetType().GetField("Credential").GetValue(saved)).And.Not.EqualTo(new string('L', 43)));
                    yield break;
                }
                while (connection.AvailablePcs.Length < 2 && wait.Elapsed.TotalSeconds < 12)
                { update.Invoke(connection, null);yield return null; }
                Assert.That(connection.AvailablePcs.Select(pc => pc.PcId), Does.Contain("11111111-1111-4111-8111-111111111111"));
                Assert.That(connection.AvailablePcs.Select(pc => pc.PcId), Does.Contain("22222222-2222-4222-8222-222222222222"));

                connection.SelectPc("11111111-1111-4111-8111-111111111111");
                wait.Restart();
                while (!connection.Connected && wait.Elapsed.TotalSeconds < 12)
                { update.Invoke(connection, null);yield return null; }
                if (!connection.Connected)
                {
                    var diagnosticTask = ReadFixtureAuditAsync(connection.AvailablePcs.Single(pc => pc.PcId == "11111111-1111-4111-8111-111111111111").Bootstrap);
                    wait.Restart();
                    while (!diagnosticTask.IsCompleted && wait.Elapsed.TotalSeconds < 5) yield return null;
                    var diagnostic = diagnosticTask.IsCompletedSuccessfully ? diagnosticTask.Result.RootElement : default;
                    var counts = diagnostic.ValueKind == JsonValueKind.Object
                        ? " · bootstrap=" + diagnostic.GetProperty("bootstraps").GetArrayLength() +
                          " auth=" + diagnostic.GetProperty("authentications").GetArrayLength() +
                          " hello=" + diagnostic.GetProperty("hellos").GetInt32() +
                          " snapshot=" + diagnostic.GetProperty("snapshots").GetInt32()
                        : " · no fixture audit";
                    Assert.That(connection.Connected, Is.True, connection.Status + counts);
                }
                var read = typeof(QuestConnection).GetMethod("ReadDevice", Private);
                var first = read.Invoke(connection, null);
                var firstType = first.GetType();
                var firstCredential = (string)firstType.GetField("Credential").GetValue(first);
                var firstInstallation = (string)firstType.GetField("InstallationId").GetValue(first);
                var firstBytes = File.ReadAllBytes(credentials);
                var pcB = connection.AvailablePcs.Single(pc => pc.PcId == "22222222-2222-4222-8222-222222222222");

                if (mode == "corrupt") File.WriteAllBytes(credentials + ".pcs", new byte[] { 1, 2, 3 });
                if (mode == "active-storage") Directory.CreateDirectory(credentials + ".tmp");

                connection.SelectPc(pcB.PcId);
                if (mode == "reject" || mode == "bad-snapshot" || mode == "late" || mode == "lost-ack" || mode == "active-storage")
                {
                    bool reached = false;wait.Restart();
                    while (!reached && wait.Elapsed.TotalSeconds < 12)
                    {
                        update.Invoke(connection, null);
                        var probe = ReadFixtureAuditAsync(pcB.Bootstrap);
                        while (!probe.IsCompleted && wait.Elapsed.TotalSeconds < 12) { update.Invoke(connection, null);yield return null; }
                        Assert.That(probe.IsCompletedSuccessfully, Is.True);
                        using var audit = probe.Result;
                        reached = mode == "lost-ack" ? audit.RootElement.GetProperty("bootstraps").GetArrayLength() > 0 :
                            mode == "reject" ? connection.Status.Contains("revocato") :
                            mode == "active-storage" ? connection.Status.StartsWith("Offline") && audit.RootElement.GetProperty("snapshots").GetInt32() > 0 :
                            audit.RootElement.GetProperty("snapshots").GetInt32() > 0;
                        if (!reached) yield return null;
                    }
                    Assert.That(reached, Is.True, connection.Status);
                    Assert.That(File.ReadAllBytes(credentials), Is.EqualTo(firstBytes), "unaccepted PC must not replace the active credential file");
                    Assert.That(connection.Connected, Is.False);
                    if (mode == "lost-ack")
                    {
                        typeof(QuestConnection).GetMethod("OnDestroy", Private).Invoke(connection, null);
                        Object.DestroyImmediate(connection);
                        connection = root.AddComponent<QuestConnection>();
                        typeof(QuestConnection).GetField("_credentialFile", Private).SetValue(connection, credentials);
                        var restored = read.Invoke(connection, null);
                        Assert.That(restored, Is.Not.Null, "restart must load PC A's unchanged active file");
                        typeof(QuestConnection).GetField("_saved", Private).SetValue(connection, restored);
                        connection.Reconnect();wait.Restart();
                        while (connection.AvailablePcs.Length < 2 && wait.Elapsed.TotalSeconds < 12) { update.Invoke(connection, null);yield return null; }
                        Assert.That(connection.AvailablePcs.Select(pc => pc.PcId), Does.Contain(pcB.PcId),
                            "restart discovery: " + connection.Status);
                        connection.SelectPc(pcB.PcId);
                    }
                    else
                    {
                        if (mode == "active-storage") Directory.Delete(credentials + ".tmp");
                        connection.SelectPc("11111111-1111-4111-8111-111111111111");wait.Restart();
                        while (!connection.Connected && wait.Elapsed.TotalSeconds < 12) { update.Invoke(connection, null);yield return null; }
                        Assert.That(connection.Connected, Is.True, connection.Status);
                        var settle = Stopwatch.StartNew();
                        while (mode == "late" && settle.Elapsed.TotalSeconds < 3) { update.Invoke(connection, null);yield return null; }
                        var kept = read.Invoke(connection, null);
                        Assert.That(kept.GetType().GetField("Credential").GetValue(kept), Is.EqualTo(firstCredential));
                        Assert.That(kept.GetType().GetField("InstallationId").GetValue(kept), Is.EqualTo(firstInstallation));
                        yield break;
                    }
                }
                wait.Restart();
                while (!connection.Connected && wait.Elapsed.TotalSeconds < 12)
                { update.Invoke(connection, null);yield return null; }
                Assert.That(connection.Connected, Is.True, connection.Status);
                var auditTask = ReadFixtureAuditAsync(pcB.Bootstrap);
                wait.Restart();
                while (!auditTask.IsCompleted && wait.Elapsed.TotalSeconds < 5) yield return null;
                Assert.That(auditTask.IsCompletedSuccessfully, Is.True);
                using (var audit = auditTask.GetAwaiter().GetResult())
                {
                    var attempts = audit.RootElement.GetProperty("bootstraps").EnumerateArray().ToArray();
                    var bootstrap = attempts.First();
                    Assert.That(bootstrap.GetProperty("credential").GetString(), Is.Not.EqualTo(firstCredential),
                        "PC B must not receive PC A's reusable credential");
                    Assert.That(bootstrap.GetProperty("installationId").GetString(), Is.Not.EqualTo(firstInstallation),
                        "PC B must not receive PC A's installation identity");
                    Assert.That(attempts.Select(item => item.GetProperty("credential").GetString()).Distinct().Count(), Is.EqualTo(1));
                    Assert.That(attempts.Select(item => item.GetProperty("installationId").GetString()).Distinct().Count(), Is.EqualTo(1));
                    if (mode == "lost-ack") Assert.That(attempts.Length, Is.GreaterThanOrEqualTo(2));
                }

                var active = read.Invoke(connection, null);
                Assert.That(active.GetType().GetField("PcId").GetValue(active), Is.EqualTo(pcB.PcId));
                connection.SelectPc("11111111-1111-4111-8111-111111111111");
                wait.Restart();
                while (!connection.Connected && wait.Elapsed.TotalSeconds < 12)
                { update.Invoke(connection, null);yield return null; }
                Assert.That(connection.Connected, Is.True, connection.Status);
                var returned = read.Invoke(connection, null);
                Assert.That(returned.GetType().GetField("Credential").GetValue(returned), Is.EqualTo(firstCredential));
                Assert.That(returned.GetType().GetField("InstallationId").GetValue(returned), Is.EqualTo(firstInstallation));
            }
            finally
            {
                DestroyRoot(root);
                if (!server.HasExited) server.Kill();
                server.WaitForExit(5000);
                if (File.Exists(metadata)) File.Delete(metadata);
                foreach (var path in new[] { credentials, credentials + ".pcs", credentials + ".tmp", credentials + ".pcs.tmp" })
                {
                    if (File.Exists(path)) File.Delete(path);
                    if (Directory.Exists(path)) Directory.Delete(path);
                }
            }
        }

        const string pcAIdForTest = "11111111-1111-4111-8111-111111111111";

        static async System.Threading.Tasks.Task<JsonDocument> ReadFixtureAuditAsync(Uri bootstrap)
        {
            using var client = new HttpClient();
            using var response = await client.GetAsync(new Uri(bootstrap, "/audit"));
            response.EnsureSuccessStatusCode();
            return JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        }

        [UnityTest]
        public IEnumerator DatumWirePublishesNativeIdentityAndUsesPcBoundSketchSupport() => ExerciseWireClient(true, true);

        [UnityTest]
        public IEnumerator LateReferenceReplyCannotRetargetSameUuidAfterDocumentReconnect() => ExerciseWireClient(false, true, true);

        [UnityTest]
        public IEnumerator HealthyPauseFocusCallbacksPreserveLiveWireClient() => ExerciseWireClient(true, false, false, null, true);

        [UnityTest]
        public IEnumerator QueuedAutomaticMeshUsesCurrentAggregateBudgetAtSlotAcquisition() =>
            ExerciseWireClient(false, true, false, null, false, true);

        [UnityTest]
        public IEnumerator MeshPayloadsHoldSlotsUntilMainThreadRetiresThem() =>
            ExerciseWireClient(false, meshBackpressureMode: true);

        IEnumerator ExerciseWireClient(bool usbBootstrap, bool datumMode = false, bool lateLineageMode = false,
            string legacyDiscoveryMode = null, bool lifecycleResumeMode = false, bool queueBudgetMode = false,
            bool meshBackpressureMode = false)
        {
            var repository = Path.GetFullPath(Path.Combine(Application.dataPath, "../../.."));
            var file = Path.Combine(repository, "packages/protocol/fixtures/native-blind-hole.meshfb");
            var raw = MeshUpdate.GetRootAsMeshUpdate(new ByteBuffer(File.ReadAllBytes(file)));
            var id = Guid.NewGuid().ToString("N");
            var desktopPackage = Environment.GetEnvironmentVariable("KREODA_DESKTOP_PACKAGE");
            if (string.IsNullOrWhiteSpace(desktopPackage) || !File.Exists(desktopPackage))
            {
                var workspace = new DirectoryInfo(repository);
                while (workspace != null && !File.Exists(Path.Combine(workspace.FullName, ".codex/paths.json")))
                    workspace = workspace.Parent;
                if (workspace != null)
                {
                    using var paths = JsonDocument.Parse(File.ReadAllText(Path.Combine(workspace.FullName, ".codex/paths.json")));
                    desktopPackage = Path.Combine(paths.RootElement.GetProperty("activeImplementationWorktree").GetString(),
                        "apps/desktop/package.json");
                }
                else if (meshBackpressureMode)
                    Assert.Fail("Kreoda workspace paths are required for the existing Node ws dependency");
            }
            var temporaryDirectory = Path.GetTempPath();
            var profile = lifecycleResumeMode ? Path.Combine(temporaryDirectory, "quest-resume-profile-" + id) : null;
            if (lifecycleResumeMode) Directory.CreateDirectory(profile);
            var metadata = Path.Combine(temporaryDirectory, "kreoda-unity-wire-" + id + ".json");
            var credentials = Path.Combine(temporaryDirectory, "kreoda-unity-device-" + id + ".dat");
            File.WriteAllText(metadata, JsonSerializer.Serialize(new { file, nativeId = raw.RequestId,
                featureId = raw.FeatureId, revision = raw.Revision, quality = raw.Lod, datumMode, meshBackpressureMode, desktopPackage,
                rejectCommandId = datumMode && !lateLineageMode ? "CreateDatumPoint" : null,
                delayCommandId = lateLineageMode ? "CreateDatumPlane" : null,
                delayCommandMs = lateLineageMode ? 2500 : 0, legacyDiscoveryMode }));
            var start = new ProcessStartInfo("node", (queueBudgetMode ? "--unhandled-rejections=warn " : "") +
                "\"" + Path.Combine(Application.dataPath, "Kreoda/Tests/Editor/QuestWireFixture.mjs") + "\" \"" + metadata + "\"")
            { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            if (!string.IsNullOrEmpty(desktopPackage)) start.EnvironmentVariables["KREODA_DESKTOP_PACKAGE"] = desktopPackage;
            using var server = Process.Start(start);
            var root = new GameObject("Owned wire test");
            var display = new GameObject("Owned CAD display");
            QuestCommands datumCommands = null;
            QuestReferences referenceForm = null;
            FieldInfo discoveryTargetField = null;
            object priorDiscoveryTarget = null;
            UdpClient discoveryProbe = null;
            Task<UdpReceiveResult> noDiscoveryRequest = null;
            var priorEditorDataDirectory = Environment.GetEnvironmentVariable("KREODA_EDITOR_DATA_DIR");
            display.transform.SetParent(root.transform);
            try
            {
                var ready = server.StandardOutput.ReadLineAsync();
                var wait = Stopwatch.StartNew();
                while (!ready.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                Assert.That(ready.IsCompleted, Is.True, "fixture server did not start");
                var readyLine = ready.Result;
                var startupError = server.HasExited ? server.StandardError.ReadToEnd() : "fixture stdout closed while process remained active";
                Assert.That(readyLine, Is.Not.Null, "fixture process exited before ready: " + startupError);
                using var address = JsonDocument.Parse(readyLine);
                var port = address.RootElement.GetProperty("port").GetInt32();
                var ip = meshBackpressureMode ? IPAddress.Loopback : Dns.GetHostAddresses(Dns.GetHostName()).FirstOrDefault(candidate =>
                    QuestConnectionInput.TryEndpoint("ws://" + candidate + ":" + port, out _));
                Assert.That(ip, Is.Not.Null, "test PC has no assigned private IPv4");
                if (lifecycleResumeMode) Environment.SetEnvironmentVariable("KREODA_EDITOR_DATA_DIR", profile);
                var connection = root.AddComponent<QuestConnection>();
                if (lifecycleResumeMode)
                {
                    Environment.SetEnvironmentVariable("KREODA_EDITOR_DATA_DIR", priorEditorDataDirectory);
                    discoveryTargetField = typeof(QuestConnection).GetField("_editorDiscoveryTestTarget", C2PrivateStatic);
                    Assert.That(discoveryTargetField, Is.Not.Null, "Editor-only local discovery target must exist");
                    priorDiscoveryTarget = discoveryTargetField.GetValue(null);
                    discoveryProbe = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
                    discoveryTargetField.SetValue(null, discoveryProbe.Client.LocalEndPoint);
                }
                connection.DisplayRoot = display.transform;
                typeof(QuestConnection).GetField("_credentialFile", BindingFlags.Instance | BindingFlags.NonPublic)
                    .SetValue(connection, credentials);
                if (usbBootstrap)
                {
                    var bootstrap = typeof(QuestConnection).GetMethod("ApplyStartupConfiguration", BindingFlags.Instance | BindingFlags.NonPublic);
                    Assert.That(bootstrap, Is.Not.Null, "ADB startup provisioning must configure the actual connection without UI input");
                    Assert.That(bootstrap.Invoke(connection, new object[] { "com.unity3d.player.UnityPlayerActivity", "ws://127.0.0.1:" + port + "/", "0123 4567" }), Is.EqualTo(false));
                    Assert.That(connection.Status, Is.EqualTo("Non connesso"));
                    Assert.That(bootstrap.Invoke(connection, new object[] { "com.kreoda.quest.AdbProvisioning", "ws://127.0.0.1:" + port + "/", "0123 4567" }), Is.EqualTo(true));
                }
                else connection.Pair("ws://" + ip + ":" + port, "0123 4567");
                var update = typeof(QuestConnection).GetMethod("Update", BindingFlags.Instance | BindingFlags.NonPublic);
                if (meshBackpressureMode)
                {
                    wait.Restart();
                    while ((!connection.Connected || connection.Client?.Model == null) && wait.Elapsed.TotalSeconds < 15)
                    { update.Invoke(connection, null);yield return null; }
                    Assert.That(connection.Connected, Is.True, connection.Status);
                    Assert.That(connection.Views, Is.Empty, "fixture must start without mesh requests");
                    connection.enabled = false;
                    var client = connection.Client;
                    var run = (CancellationTokenSource)typeof(QuestConnection).GetField("_run", Private).GetValue(connection);
                    var bodyIds = new[] { "body-backpressure-a", "body-backpressure-b", "body-backpressure-c" };
                    var bodies = bodyIds.Select(bodyId => ParseJson(JsonSerializer.Serialize(new
                    {
                        bodyId, tip = raw.FeatureId, history = new[] { raw.FeatureId },
                    }))).ToArray();
                    var features = new[] { ParseJson(JsonSerializer.Serialize(new
                    {
                        featureId = raw.FeatureId, type = "Box", dependsOn = Array.Empty<string>(), paramsMm = new[] { 100, 50, 10 },
                    })) };
                    var model = new SessionModelState(client.Model.SessionId, client.Model.DocumentId, raw.Revision,
                        features, Array.Empty<JsonElement>(), bodies);
                    SetModel(client, model);
                    var generation = connection.ConnectionGeneration;
                    Capture(connection, client, run, generation, model);
                    Update(connection);
                    Assert.That(connection.PendingMeshCount, Is.EqualTo(3), "three current body tickets must be pending");

                    var main = (ConcurrentQueue<Action>)typeof(QuestConnection).GetField("_main", Private).GetValue(connection);
                    var slots = (SemaphoreSlim)typeof(QuestConnection).GetField("_meshSlots", Private).GetValue(connection);
                    JsonElement[] meshRequests = Array.Empty<JsonElement>();
                    wait.Restart();
                    while ((main.Count < 2 || meshRequests.Length < 2) && wait.Elapsed.TotalSeconds < 10)
                    {
                        var audit = client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                        while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                        Assert.That(audit.IsCompletedSuccessfully, Is.True, "mesh fixture audit failed");
                        meshRequests = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests")
                            .EnumerateArray().Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                        if (main.Count < 2 || meshRequests.Length < 2) yield return null;
                    }
                    Assert.That(main.Count, Is.GreaterThanOrEqualTo(2), "two decoded mesh callbacks must queue while Update is paused");
                    Assert.That(meshRequests.Length, Is.GreaterThanOrEqualTo(2), "two mesh requests must reach the live SessionClient transport");

                    wait.Restart();
                    while (meshRequests.Length < 3 && slots.CurrentCount > 0 && wait.Elapsed.TotalSeconds < 10)
                    {
                        var audit = client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                        while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                        Assert.That(audit.IsCompletedSuccessfully, Is.True, "mesh fixture audit failed while third request was pending");
                        meshRequests = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests")
                            .EnumerateArray().Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                        if (meshRequests.Length < 3 && slots.CurrentCount > 0) yield return null;
                    }
                    Assert.That(meshRequests.Length, Is.EqualTo(2), "third request reached the wire before Update retired either accepted payload");
                    Assert.That(main.Count, Is.EqualTo(2), "both accepted replies must remain queued");
                    Assert.That(slots.CurrentCount, Is.Zero, "queued payloads must retain both download permits");

                    Update(connection);
                    Assert.That(connection.Views.Count, Is.EqualTo(2), "one Update must apply at most two queued mesh callbacks");
                    wait.Restart();
                    while (meshRequests.Length < 3 && wait.Elapsed.TotalSeconds < 10)
                    {
                        var audit = client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                        while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                        Assert.That(audit.IsCompletedSuccessfully, Is.True, "mesh fixture audit failed after Update retired payloads");
                        meshRequests = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests")
                            .EnumerateArray().Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                        if (meshRequests.Length < 3) yield return null;
                    }
                    Assert.That(meshRequests.Length, Is.EqualTo(3), "third current body request must proceed after a payload is applied");
                    wait.Restart();
                    while (connection.Views.Count < 3 && wait.Elapsed.TotalSeconds < 10)
                    { Update(connection);yield return null; }
                    Assert.That(connection.Views.Select(view => view.BodyId), Is.EquivalentTo(bodyIds),
                        "all valid current body payloads must apply");
                    Assert.That(connection.PendingMeshCount, Is.Zero);

                    var appliedViews = connection.Views.ToArray();
                    Assert.That(connection.RequestQuality(appliedViews[0], MeshLod.Interactive), Is.True);
                    Assert.That(connection.RequestQuality(appliedViews[1], MeshLod.Interactive), Is.True);
                    wait.Restart();
                    while ((main.Count < 2 || meshRequests.Length < 5) && wait.Elapsed.TotalSeconds < 10)
                    {
                        var audit = client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                        while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                        Assert.That(audit.IsCompletedSuccessfully, Is.True, "fixture audit failed while preparing destruction cleanup");
                        meshRequests = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests")
                            .EnumerateArray().Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                        if (main.Count < 2 || meshRequests.Length < 5) yield return null;
                    }
                    Assert.That(main.Count, Is.EqualTo(2));
                    Assert.That(slots.CurrentCount, Is.Zero);
                    typeof(QuestConnection).GetMethod("OnDestroy", Private).Invoke(connection, null);
                    Assert.That(main.IsEmpty, Is.True, "OnDestroy must drain queued callbacks");
                    Assert.That(slots.CurrentCount, Is.EqualTo(2), "destroyed queued payloads must release each permit once");
                    yield break;
                }
                wait.Restart();
                while (connection.Views.Count == 0 && wait.Elapsed.TotalSeconds < 15)
                { update.Invoke(connection, null); yield return null; }
                Assert.That(connection.Views.Count, Is.EqualTo(1), connection.Status);
                Assert.That(connection.Connected, Is.True);
                Assert.That(File.Exists(credentials), Is.True);
                var view = connection.Views.Single();
                var firstMesh = view.GetComponent<MeshFilter>().sharedMesh;
                Assert.That(firstMesh.triangles.Length / 3, Is.EqualTo(264));
                Assert.That(view.ResolveFace(203).ReferenceAmbiguous, Is.True);
                if (queueBudgetMode)
                {
                    var slots = (SemaphoreSlim)typeof(QuestConnection).GetField("_meshSlots", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(connection);
                    var heldSlots = 0;
                    try
                    {
                        connection.TriangleBudget = view.TriangleCount + 1;
                        Assert.That(connection.TriangleCount, Is.LessThan(connection.TriangleBudget), "fixture starts below aggregate budget");
                        Assert.That(slots.Wait(0), Is.True);heldSlots++;
                        Assert.That(slots.Wait(0), Is.True);heldSlots++;

                        var run = (CancellationTokenSource)typeof(QuestConnection).GetField("_run", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(connection);
                        Capture(connection, connection.Client, run, connection.ConnectionGeneration, connection.Client.Model);
                        Update(connection);
                        Assert.That(connection.PendingMeshCount, Is.EqualTo(1), "automatic snapshot request must wait behind both occupied slots");

                        var extraObject = Object.Instantiate(view.gameObject, display.transform);
                        var extraView = extraObject.GetComponent<QuestMeshView>();
                        typeof(QuestMeshView).GetField("_semantic", BindingFlags.Instance | BindingFlags.NonPublic)
                            .SetValue(extraView, typeof(QuestMeshView).GetField("_semantic", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(view));
                        typeof(QuestMeshView).GetProperty("BodyId").GetSetMethod(true).Invoke(extraView, new object[] { "body-budget-crossing" });
                        typeof(QuestMeshView).GetProperty("FeatureId").GetSetMethod(true).Invoke(extraView, new object[] { view.FeatureId });
                        typeof(QuestMeshView).GetProperty("InstanceId").GetSetMethod(true).Invoke(extraView, new object[] { null });
                        var views = (System.Collections.Generic.Dictionary<SceneObjectKey, QuestMeshView>)
                            typeof(QuestConnection).GetField("_views", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(connection);
                        views.Add(new SceneObjectKey(extraView.BodyId, null), extraView);
                        typeof(QuestConnection).GetMethod("NotifySceneChanged", BindingFlags.Instance | BindingFlags.NonPublic).Invoke(connection, null);
                        Assert.That(connection.TriangleCount, Is.GreaterThan(connection.TriangleBudget), "applied geometry crosses budget while automatic request is waiting");

                        slots.Release();heldSlots--;
                        JsonElement[] meshRequests = Array.Empty<JsonElement>();
                        wait.Restart();
                        while (meshRequests.Length < 2 && wait.Elapsed.TotalSeconds < 10)
                        {
                            var audit = connection.Client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                            while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                            Assert.That(audit.IsCompletedSuccessfully, Is.True, "wire fixture audit failed");
                            meshRequests = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests")
                                .EnumerateArray().Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                            if (meshRequests.Length < 2) yield return null;
                        }
                        Assert.That(meshRequests.Length, Is.GreaterThanOrEqualTo(2), "queued mesh request never reached wire fixture");
                        Assert.That(meshRequests[1].GetProperty("params").GetProperty("quality").GetInt32(), Is.EqualTo((int)MeshLod.Preview),
                            "later automatic request must choose Preview after budget crossing");

                        var discardedBeforeDetail = connection.DiscardedMeshes;
                        Assert.That(connection.RequestQuality(view, MeshLod.Inspection), Is.True, "explicit inspection request must remain available over budget");
                        slots.Release();heldSlots--;
                        meshRequests = Array.Empty<JsonElement>();
                        wait.Restart();
                        while (meshRequests.Length < 3 && wait.Elapsed.TotalSeconds < 10)
                        {
                            var audit = connection.Client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                            while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                            Assert.That(audit.IsCompletedSuccessfully, Is.True, "explicit-detail fixture audit failed");
                            meshRequests = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests")
                                .EnumerateArray().Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                            if (meshRequests.Length < 3) yield return null;
                        }
                        Assert.That(meshRequests.Length, Is.GreaterThanOrEqualTo(3), "explicit inspection request never reached wire fixture");
                        Assert.That(meshRequests[2].GetProperty("params").GetProperty("quality").GetInt32(), Is.EqualTo((int)MeshLod.Inspection),
                            "aggregate-budget fallback must not override explicit inspection quality");
                        wait.Restart();
                        while (connection.DiscardedMeshes == discardedBeforeDetail && wait.Elapsed.TotalSeconds < 5) yield return null;
                        Assert.That(connection.DiscardedMeshes, Is.GreaterThan(discardedBeforeDetail),
                            "replaced queued request must stay fenced from applying a late result");
                    }
                    finally { while (heldSlots > 0) { heldSlots--;slots.Release(); } }
                    yield break;
                }
                if (lifecycleResumeMode)
                {
                    var runField = typeof(QuestConnection).GetField("_run", Private);
                    var run = runField.GetValue(connection);
                    var client = connection.Client;
                    var generation = connection.ConnectionGeneration;
                    Assert.That(client, Is.Not.Null);
                    Assert.That(client.IsConnected, Is.True, "fixture must hold a real live SessionClient transport");
                    noDiscoveryRequest = discoveryProbe.ReceiveAsync();
                    var pause = typeof(QuestConnection).GetMethod("OnApplicationPause", Private);
                    var focus = typeof(QuestConnection).GetMethod("OnApplicationFocus", Private);
                    pause.Invoke(connection, new object[] { true });
                    focus.Invoke(connection, new object[] { false });
                    focus.Invoke(connection, new object[] { true });
                    pause.Invoke(connection, new object[] { false });
                    focus.Invoke(connection, new object[] { true });
                    Assert.That(runField.GetValue(connection), Is.SameAs(run), "healthy resume must retain the active run");
                    Assert.That(connection.Client, Is.SameAs(client), "healthy resume must keep the real client");
                    Assert.That(connection.ConnectionGeneration, Is.EqualTo(generation));
                    Assert.That(connection.Connected, Is.True);
                    wait.Restart();
                    while (!noDiscoveryRequest.IsCompleted && wait.Elapsed.TotalMilliseconds < 500) yield return null;
                    Assert.That(noDiscoveryRequest.IsCompleted, Is.False,
                        "healthy resume must not start discovery or interrupt the live transport");
                    ObserveUdpReceive(noDiscoveryRequest);
                    yield break;
                }
                var editIntents = connection.EditIntentsAsync(view);
                wait.Restart();
                while (!editIntents.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                Assert.That(editIntents.IsCompletedSuccessfully, Is.True, "actual adapter manipulator query failed");
                var queried = editIntents.GetAwaiter().GetResult();
                Assert.That(queried.Length, Is.EqualTo(1));Assert.That(queried[0].InitialValues["widthMm"], Is.EqualTo(100));
                Assert.That(queried[0].BodyId, Is.EqualTo(view.BodyId));Assert.That(queried[0].TargetTipId, Is.EqualTo(view.FeatureId));
                if (lateLineageMode)
                {
                    var clientA = connection.Client;var modelA = clientA.Model;var datumA = connection.DatumViews.Single();
                    var commands = root.AddComponent<QuestCommands>();commands.Connection = connection;datumCommands = commands;
                    typeof(QuestCommands).GetMethod("Start", Private).Invoke(commands, null);
                    var commandUpdate = typeof(QuestCommands).GetMethod("Update", Private);
                    typeof(QuestCommands).GetField("_datum", Private).SetValue(commands, datumA);
                    typeof(QuestCommands).GetField("_datumRevision", Private).SetValue(commands, modelA.Revision);
                    var references = root.AddComponent<QuestReferences>();references.Connection = connection;references.Commands = commands;referenceForm = references;
                    Assert.That(references.BeginCreate(QuestReferenceKind.Plane), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not load for late-reply coverage");
                    Assert.That(commands.SubmitReference(references), Is.True, references.Status);

                    JsonElement audit = default;
                    var requestCaptured = false;wait.Restart();
                    while (!requestCaptured && wait.Elapsed.TotalSeconds < 10)
                    {
                        var pendingAudit = clientA.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                        while (!pendingAudit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                        Assert.That(pendingAudit.IsCompletedSuccessfully, Is.True, "fixture did not expose the in-flight command");
                        audit = pendingAudit.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests").Clone();
                        requestCaptured = audit.EnumerateArray().Any(item => item.GetProperty("method").GetString() == "command" &&
                            item.GetProperty("params").GetProperty("commandId").GetString() == "CreateDatumPlane");
                        if (!requestCaptured) yield return null;
                    }
                    Assert.That(requestCaptured, Is.True, "reference command must reach the PC before lineage changes");

                    var datumRecord = Datum(datumA.FeatureId, "DatumPlane", "ok",
                        "\"originMm\":[0,0,24],\"xAxis\":[1,0,0],\"yAxis\":[0,1,0],\"normal\":[0,0,1]");
                    var modelB = Model(modelA.SessionId, "replacement-document", 1, datumRecord);var clientB = NewClient(modelB);
                    var scene = (QuestSceneState)typeof(QuestConnection).GetField("_scene", Private).GetValue(connection);
                    var generationB = scene.BeginConnection();
                    typeof(QuestConnection).GetField("_client", Private).SetValue(connection, clientB);
                    typeof(QuestConnection).GetProperty("Connected").SetValue(connection, true);
                    var datumObject = new GameObject("Replacement document datum " + datumA.FeatureId);datumObject.transform.SetParent(display.transform, false);
                    var datumB = datumObject.AddComponent<QuestDatumView>();
                    Assert.That(datumB.Apply(datumRecord, modelB.SessionId, modelB.DocumentId, modelB.Revision), Is.True);
                    ((System.Collections.Generic.Dictionary<string, QuestDatumView>)typeof(QuestConnection).GetField("_datumViews", Private)
                        .GetValue(connection))[datumB.FeatureId] = datumB;
                    typeof(QuestConnection).GetField("_datumGeneration", Private).SetValue(connection, generationB);
                    typeof(QuestConnection).GetField("_datumModel", Private).SetValue(connection, modelB);
                    typeof(QuestConnection).GetField("_datumSessionId", Private).SetValue(connection, modelB.SessionId);
                    typeof(QuestConnection).GetField("_datumDocumentId", Private).SetValue(connection, modelB.DocumentId);
                    Assert.That(connection.IsCurrentDatum(datumB), Is.True);
                    Assert.That(datumB.FeatureId, Is.EqualTo(datumA.FeatureId));Assert.That(datumB, Is.Not.SameAs(datumA));

                    yield return WaitFor(() => !commands.Busy, () => commandUpdate.Invoke(commands, null), wait,
                        "in-flight reference command did not finish after document replacement");
                    Assert.That(references.Status, Does.Contain("Esito incerto"), "old-document reply must not claim success on the replacement document");
                    Assert.That(typeof(QuestCommands).GetField("_datum", Private).GetValue(commands), Is.SameAs(datumA),
                        "late completion must not retarget the same UUID into a replacement document");
                    Assert.That(typeof(QuestCommands).GetField("_context", Private).GetValue(commands), Is.Null,
                        "late completion must not load actions for the replacement document");
                    Assert.That(audit.EnumerateArray().Count(item => item.GetProperty("method").GetString() == "command" &&
                        item.GetProperty("params").GetProperty("commandId").GetString() == "CreateDatumPlane"), Is.EqualTo(1),
                        "lineage change must not retry the in-flight native command");
                    yield break;
                }
                if (datumMode)
                {
                    var datum = connection.DatumViews.Single();
                    Assert.That(connection.IsCurrentDatum(datum), Is.True);
                    var commands = root.AddComponent<QuestCommands>();commands.Connection = connection;
                    datumCommands = commands;
                    typeof(QuestCommands).GetMethod("Start", Private).Invoke(commands, null);
                    var commandUpdate = typeof(QuestCommands).GetMethod("Update", Private);

                    var references = root.AddComponent<QuestReferences>();references.Connection = connection;references.Commands = commands;
                    referenceForm = references;
                    Assert.That(references.BeginCreate(QuestReferenceKind.Plane), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not load for plane creation");
                    Assert.That(references.Operation, Is.EqualTo("principal"));
                    references.CycleOperation();
                    Assert.That(references.Operation, Is.EqualTo("offset"));
                    Assert.That(references.ChooseSource(0), Is.True, "offset plane must bind the canonical principal XY source");
                    var keyboardForm = references.FormTicket;var staleKeyboard = references.InputTicket;
                    references.NextField();
                    Assert.That(references.SetNumericInput("99", keyboardForm, staleKeyboard), Is.False,
                        "field traversal must invalidate a keyboard opened for the previous field");
                    Assert.That(references.SetNumericInput("24", references.FormTicket, references.InputTicket), Is.True,
                        "comma and period decimal parsing must accept the offset field value");
                    Assert.That(commands.SubmitReference(references), Is.True, references.Status);
                    yield return WaitFor(() => !commands.Busy, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "CreateDatumPlane did not finish through the canonical command path");
                    Assert.That(references.Status, Does.Contain("Riferimento creato sul PC"), "accepted command must reach the reference page");

                    connection.PublishTarget(datum);
                    commands.SelectDatum(datum);
                    wait.Restart();
                    while (commands.CommandLabel != "Sketch sul piano" || commands.FieldValue != "{}")
                    {
                        commandUpdate.Invoke(commands, null);
                        Assert.That(wait.Elapsed.TotalSeconds, Is.LessThan(10), commands.Status);
                        yield return null;
                    }
                    commands.Confirm();
                    Assert.That(commands.Status, Does.Contain("Conferma di nuovo"));
                    commands.Confirm();
                    yield return WaitFor(() => !commands.Busy, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "CreateSketch did not finish through the PC-bound support path");

                    references.SelectCurrentDatum(datum.FeatureId);
                    Assert.That(references.BeginEditSelected(), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "UpdateDatum schema did not load for editing");
                    Assert.That(references.IsEditing, Is.True);
                    Assert.That(references.Operation, Is.EqualTo("offset"), "edit must start from the native definition");
                    references.NextField();
                    Assert.That(references.SetNumericInput("30", references.FormTicket, references.InputTicket), Is.True);
                    Assert.That(commands.SubmitReference(references), Is.True, references.Status);
                    yield return WaitFor(() => !commands.Busy, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "UpdateDatum did not finish through the canonical command path");
                    Assert.That(references.Status, Does.Contain("Riferimento modificato sul PC"), "accepted update must reach the reference page");
                    commands.History(false);
                    yield return WaitFor(() => !commands.Busy, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "ordinary Undo did not finish after editing the datum");

                    var modelField = typeof(SessionClient).GetField("_model", Private);
                    var client = connection.Client;var currentModel = client.Model;
                    Assert.That(references.BeginCreate(QuestReferenceKind.Point), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not reload for stale-revision coverage");
                    modelField.SetValue(client, currentModel with { Revision = currentModel.Revision + 1 });
                    Assert.That(commands.SubmitReference(references), Is.False, "stale revision must not submit a reference command");
                    modelField.SetValue(client, currentModel);
                    references.Cancel();

                    Assert.That(references.BeginCreate(QuestReferenceKind.Point), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not reload for stale-document coverage");
                    modelField.SetValue(client, currentModel with { DocumentId = "stale-document" });
                    Assert.That(commands.SubmitReference(references), Is.False, "stale document must not submit a reference command");
                    modelField.SetValue(client, currentModel);
                    references.Cancel();

                    Assert.That(references.BeginCreate(QuestReferenceKind.Point), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not reload for stale-client coverage");
                    typeof(QuestConnection).GetField("_client", Private).SetValue(connection, NewClient(currentModel));
                    Assert.That(commands.SubmitReference(references), Is.False, "replaced client must not submit a reference command");
                    typeof(QuestConnection).GetField("_client", Private).SetValue(connection, client);
                    references.Cancel();

                    Assert.That(references.BeginCreate(QuestReferenceKind.Plane), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not reload for broken-source coverage");
                    references.CycleOperation();
                    references.NextSourcePage(1);
                    Assert.That(references.ChooseSource(1), Is.True, "a current healthy datum plane should be available as a source");
                    references.NextField();
                    Assert.That(references.SetNumericInput("1", references.FormTicket, references.InputTicket), Is.True);
                    using (var brokenRecord = JsonDocument.Parse("{\"featureId\":\"datum-plane-wire\",\"kind\":\"DatumPlane\",\"status\":\"broken\",\"dependsOn\":[],\"definition\":{\"type\":\"offset\",\"base\":{\"type\":\"principal\",\"planeKind\":\"XY\"},\"offsetMm\":24},\"resolved\":{\"originMm\":[0,0,24],\"xAxis\":[1,0,0],\"yAxis\":[0,1,0],\"normal\":[0,0,1]}}"))
                    {
                        var brokenModel = currentModel with { Datums = new[] { brokenRecord.RootElement.Clone() } };
                        modelField.SetValue(client, brokenModel);
                        typeof(QuestConnection).GetMethod("Capture", Private).Invoke(connection,
                            new object[] { typeof(QuestConnection).GetField("_run", Private).GetValue(connection), client, connection.ConnectionGeneration, brokenModel, null });
                        update.Invoke(connection, null);
                        Assert.That(connection.DatumViews.Single().NativeStatus, Is.EqualTo("broken"));
                        Assert.That(commands.SubmitReference(references), Is.False, "a datum that became broken cannot remain a valid source");
                        modelField.SetValue(client, currentModel);
                        typeof(QuestConnection).GetMethod("Capture", Private).Invoke(connection,
                            new object[] { typeof(QuestConnection).GetField("_run", Private).GetValue(connection), client, connection.ConnectionGeneration, currentModel, null });
                        update.Invoke(connection, null);
                    }
                    commands.SelectDatum(connection.DatumViews.Single());
                    references.Cancel();

                    Assert.That(references.BeginCreate(QuestReferenceKind.Point), Is.True, references.Status);
                    yield return WaitFor(() => references.SchemaReady, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "PC reference schema did not reload for stale-generation coverage");
                    Assert.That(commands.SubmitReference(references), Is.True, references.Status);
                    yield return WaitFor(() => !commands.Busy, () => { commandUpdate.Invoke(commands, null);update.Invoke(connection, null); }, wait,
                        "fixture rejection did not complete through the canonical command path");
                    Assert.That(references.Status, Does.Contain("PC ha rifiutato").And.Contain("DATUM_FAILED").And.Contain("Fixture rejected datum"),
                        "native rejection must reach the reference page with a readable reason");

                    var auditReply = connection.Client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                    wait.Restart();
                    while (!auditReply.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                    Assert.That(auditReply.IsCompletedSuccessfully, Is.True, "fixture audit did not return on the existing transport");
                    var sent = auditReply.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests").EnumerateArray().ToArray();
                    var selection = sent.Single(item => item.GetProperty("method").GetString() == "setSelection").GetProperty("params");
                    Assert.That(selection.GetProperty("ids")[0].GetString(), Is.EqualTo(datum.FeatureId));
                    Assert.That(selection.GetProperty("baseRevision").GetInt64(), Is.EqualTo(raw.Revision));
                    Assert.That(selection.GetProperty("documentId").GetString(), Is.EqualTo("fixture-doc"));
                    var commandsSent = sent.Where(item => item.GetProperty("method").GetString() == "command").Select(item => item.GetProperty("params")).ToArray();
                    var created = commandsSent.Single(item => item.GetProperty("commandId").GetString() == "CreateDatumPlane");
                    Assert.That(created.GetProperty("parameters").GetProperty("definition").GetProperty("offsetMm").GetDouble(), Is.EqualTo(24));
                    Assert.That(created.GetProperty("parameters").GetProperty("definition").GetProperty("base").GetProperty("type").GetString(), Is.EqualTo("principal"));
                    var updated = commandsSent.Single(item => item.GetProperty("commandId").GetString() == "UpdateDatum");
                    Assert.That(updated.GetProperty("parameters").GetProperty("featureId").GetString(), Is.EqualTo(datum.FeatureId), "edit must preserve the original feature UUID");
                    Assert.That(updated.GetProperty("parameters").GetProperty("definition").GetProperty("offsetMm").GetDouble(), Is.EqualTo(30));
                    Assert.That(commandsSent.Count(item => item.GetProperty("commandId").GetString() == "Undo"), Is.EqualTo(1));
                    var sketch = commandsSent.Single(item => item.GetProperty("commandId").GetString() == "CreateSketch");
                    Assert.That(sketch.GetProperty("parameters").GetProperty("supportRef").GetString(), Is.EqualTo(datum.FeatureId));
                    Assert.That(sketch.GetProperty("baseRevision").GetInt64(), Is.EqualTo(raw.Revision));
                    Assert.That(sent.Count(item => item.GetProperty("method").GetString() == "command"), Is.EqualTo(5),
                        "stale client, document, revision, keyboard, and broken-source attempts emit none; rejection sends once");
                    Assert.That(commandsSent.Count(item => item.GetProperty("commandId").GetString() == "CreateDatumPoint"), Is.EqualTo(1),
                        "a rejected reference command must not be retried");
                    Assert.That(commandsSent.Length, Is.EqualTo(5), "one rejection follows the four successful commands");
                    var meshRequests = sent.Where(item => item.GetProperty("method").GetString() == "requestMeshLOD").ToArray();
                    Assert.That(meshRequests.All(item =>
                    {
                        var parameters = item.GetProperty("params");
                        return parameters.GetProperty("bodyId").GetString() == view.BodyId &&
                            (!parameters.TryGetProperty("instanceId", out var instanceId) || instanceId.ValueKind == JsonValueKind.Null);
                    }), Is.True,
                        "datum controls must never request datum geometry as a mesh");
                }
                var originalEndpoint = connection.SavedEndpoint;
                if (legacyDiscoveryMode == "v2-wrong")
                {
                    var existing = typeof(QuestConnection).GetMethod("ReadDevice", Private).Invoke(connection, null);
                    existing.GetType().GetField("PcId").SetValue(existing, "77777777-7777-4777-8777-777777777777");
                    typeof(QuestConnection).GetMethod("WriteDevice", Private).Invoke(connection, new[] { existing });
                    typeof(QuestConnection).GetField("_saved", Private).SetValue(connection,
                        typeof(QuestConnection).GetMethod("ReadDevice", Private).Invoke(connection, null));
                }
                connection.Reconnect();
                var uploadVersionBeforeReconnect = view.UploadVersion;
                if (referenceForm != null)
                {
                    Assert.That(datumCommands.SubmitReference(referenceForm), Is.False, "connection-generation change must reject an open reference form");
                    typeof(QuestReferences).GetMethod("Update", Private).Invoke(referenceForm, null);
                }
                if (referenceForm != null)
                    Assert.That(referenceForm.IsFormOpen, Is.False, "connection generation change must abandon an open reference form");
                if (datumCommands != null)
                {
                    Assert.That(typeof(QuestCommands).GetMethod("CurrentSelection", Private).Invoke(datumCommands, null), Is.False);
                    datumCommands.Confirm();
                    Assert.That(datumCommands.Busy, Is.False, "retired context cannot start a command while reconnecting");
                }
                wait.Restart();
                while (view.UploadVersion < uploadVersionBeforeReconnect + 1 && wait.Elapsed.TotalSeconds < 15)
                { update.Invoke(connection, null); yield return null; }
                Assert.That(view.UploadVersion, Is.EqualTo(uploadVersionBeforeReconnect + 1), connection.Status +
                    (server.HasExited ? " · fixture exit " + server.ExitCode + " · " + server.StandardError.ReadToEnd() : " · fixture alive"));
                Assert.That(connection.Views.Single(), Is.SameAs(view));
                Assert.That(firstMesh == null, Is.True, "reconnect leaked the superseded Unity mesh");
                if (legacyDiscoveryMode != null)
                {
                    var audit = connection.Client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                    wait.Restart();
                    while (!audit.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                    Assert.That(audit.IsCompletedSuccessfully, Is.True);
                    var proof = audit.GetAwaiter().GetResult().GetProperty("result").GetProperty("discoveryAudit");
                    if (legacyDiscoveryMode != "v2-wrong")
                        Assert.That(proof.GetProperty("identifyRequests").GetInt32(), Is.GreaterThan(0));
                    Assert.That(proof.GetProperty("wrongSocketMessages").GetInt32(), Is.EqualTo(0), "never send authenticate/hello to the unverified PC");
                    Assert.That(proof.GetProperty("credentialInIdentityProbe").GetBoolean(), Is.False, "proof request must never carry the secret");
                    var saved = typeof(QuestConnection).GetMethod("ReadDevice", Private).Invoke(connection, null);
                    var pcId = (string)saved.GetType().GetField("PcId").GetValue(saved);
                    if (legacyDiscoveryMode == "wrong" || legacyDiscoveryMode == "v2-wrong")
                    {
                        Assert.That(connection.SavedEndpoint, Is.EqualTo(originalEndpoint), "unrelated PC must not replace the saved endpoint");
                        if (legacyDiscoveryMode == "wrong") Assert.That(pcId, Is.Empty);
                        else Assert.That(pcId, Is.EqualTo("77777777-7777-4777-8777-777777777777"));
                    }
                    else
                    {
                        Assert.That(new Uri(connection.SavedEndpoint).Host, Is.EqualTo("127.0.0.1"));
                        Assert.That(Guid.TryParse(pcId, out _), Is.True, "successful trust proof must migrate the stable PC identity");
                    }
                }
                if (datumCommands != null)
                {
                    var commandUpdate = typeof(QuestCommands).GetMethod("Update", Private);
                    wait.Restart();
                    var values = (System.Collections.Generic.Dictionary<string, object>)typeof(QuestCommands).GetField("_values", Private).GetValue(datumCommands);
                    while (!values.TryGetValue("planeKind", out var rebound) || rebound.ToString() != "XZ")
                    { commandUpdate.Invoke(datumCommands, null);Assert.That(wait.Elapsed.TotalSeconds, Is.LessThan(10), "new connection must reload PC bindings");yield return null; }
                    datumCommands.Confirm();
                    Assert.That(datumCommands.Status, Does.Contain("Conferma di nuovo"));
                    datumCommands.Confirm();
                    wait.Restart();
                    while (datumCommands.Busy && wait.Elapsed.TotalSeconds < 10)
                    { commandUpdate.Invoke(datumCommands, null);update.Invoke(connection, null);yield return null; }
                    var auditReply = connection.Client.CallAsync("getCapabilities", new System.Collections.Generic.Dictionary<string, object>());
                    wait.Restart();
                    while (!auditReply.IsCompleted && wait.Elapsed.TotalSeconds < 10) yield return null;
                    Assert.That(auditReply.IsCompletedSuccessfully, Is.True);
                    var sent = auditReply.GetAwaiter().GetResult().GetProperty("result").GetProperty("fixtureRequests").EnumerateArray().ToArray();
                    var second = sent.Where(item => item.GetProperty("connection").GetInt32() == 2).ToArray();
                    Assert.That(System.Array.FindIndex(second, item => item.GetProperty("method").GetString() == "listCommands"),
                        Is.LessThan(System.Array.FindIndex(second, item => item.GetProperty("method").GetString() == "command")));
                    var secondCommands = second.Where(item => item.GetProperty("method").GetString() == "command").ToArray();
                    Assert.That(secondCommands.Length, Is.EqualTo(1), JsonSerializer.Serialize(secondCommands));
                    var command = secondCommands.Single();
                    Assert.That(command.GetProperty("params").GetProperty("parameters").GetProperty("planeKind").GetString(), Is.EqualTo("XZ"));
                }
                connection.Forget();
                Assert.That(File.Exists(credentials), Is.False);
                Assert.That(connection.Connected, Is.False);
                Assert.That(connection.Views.Single(), Is.SameAs(view), "offline display must retain geometry");
            }
            finally
            {
                DestroyRoot(root);
                if (discoveryTargetField != null) discoveryTargetField.SetValue(null, priorDiscoveryTarget);
                if (discoveryProbe != null)
                {
                    if (noDiscoveryRequest != null) ObserveUdpReceive(noDiscoveryRequest);
                    discoveryProbe.Dispose();
                }
                if (!server.HasExited) server.Kill();
                server.WaitForExit(5000);
                if (File.Exists(metadata)) File.Delete(metadata);
                if (File.Exists(credentials)) File.Delete(credentials);
                foreach (var path in new[] { credentials + ".pcs", credentials + ".pcs.tmp", credentials + ".tmp" })
                    if (File.Exists(path)) File.Delete(path);
                if (profile != null)
                {
                    var saved = Path.Combine(profile, "kreoda-device.dat");
                    if (File.Exists(saved)) File.Delete(saved);
                    if (File.Exists(saved + ".tmp")) File.Delete(saved + ".tmp");
                    if (Directory.Exists(profile) && !Directory.EnumerateFileSystemEntries(profile).Any()) Directory.Delete(profile);
                }
                Environment.SetEnvironmentVariable("KREODA_EDITOR_DATA_DIR", priorEditorDataDirectory);
            }
        }

        const BindingFlags C2PrivateStatic = BindingFlags.Static | BindingFlags.NonPublic;
        const BindingFlags C2AllInstance = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        static object SavedDevice(string pcId, string endpoint)
        {
            var type = typeof(QuestConnection).GetNestedType("SavedDevice", BindingFlags.NonPublic);
            var value = Activator.CreateInstance(type, true);
            type.GetField("PcId", C2AllInstance).SetValue(value, pcId);
            type.GetField("Endpoint", C2AllInstance).SetValue(value, endpoint);
            return value;
        }

        static object PcCredentialRecord(string pcId, string endpoint)
        {
            var type = typeof(QuestConnection).Assembly.GetType("Kreoda.QuestRuntime.QuestPcCredentialRecord");
            var value = Activator.CreateInstance(type, true);
            type.GetField("PcId", C2AllInstance).SetValue(value, pcId);
            type.GetField("Endpoint", C2AllInstance).SetValue(value, endpoint);
            return value;
        }

        static System.Collections.IDictionary PcCredentialRecords(params object[] records)
        {
            var recordType = typeof(QuestConnection).Assembly.GetType("Kreoda.QuestRuntime.QuestPcCredentialRecord");
            var dictionaryType = typeof(System.Collections.Generic.Dictionary<,>).MakeGenericType(typeof(string), recordType);
            var values = (System.Collections.IDictionary)Activator.CreateInstance(dictionaryType);
            foreach (var record in records)
                values.Add(recordType.GetField("PcId", C2AllInstance).GetValue(record), record);
            return values;
        }

        static System.Net.IPAddress KnownHostHint(string requestedPcId, object saved, System.Collections.IDictionary records)
        {
            var method = typeof(QuestConnection).GetMethod("KnownHostHint", C2PrivateStatic);
            return (System.Net.IPAddress)method.Invoke(null, new[] { requestedPcId, saved, records });
        }

        static void ObserveUdpReceive(Task task) => task.ContinueWith(completed =>
            completed.Exception?.Handle(_ => true), TaskContinuationOptions.OnlyOnFaulted);

        [TestCase(true)]
        [TestCase(false)]
        public void PauseFocusCallbackOrdersCoalesceAndRetainRequestedPc(bool focusReturnsFirst)
        {
            var root = new GameObject("Resume callback fixture");
            using var discovery = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
            var discoveryTarget = typeof(QuestConnection).GetField("_editorDiscoveryTestTarget", C2PrivateStatic);
            var priorDiscoveryTarget = discoveryTarget.GetValue(null);
            using var previousRun = new CancellationTokenSource();
            var previousToken = previousRun.Token;
            var retryBackoff = Task.Delay(TimeSpan.FromSeconds(30), previousToken);
            try
            {
                discoveryTarget.SetValue(null, discovery.Client.LocalEndPoint);
                var connection = root.AddComponent<QuestConnection>();
                const string requestedPc = "22222222-2222-4222-8222-222222222222";
                typeof(QuestConnection).GetField("_chosenPcId", Private).SetValue(connection, requestedPc);
                typeof(QuestConnection).GetField("_credentialFile", Private).SetValue(connection,
                    Path.Combine(Path.GetTempPath(), "kreoda-resume-" + Guid.NewGuid().ToString("N") + ".dat"));
                var runField = typeof(QuestConnection).GetField("_run", Private);
                runField.SetValue(connection, previousRun);
                var generation = connection.ConnectionGeneration;
                var pause = typeof(QuestConnection).GetMethod("OnApplicationPause", Private);
                var focus = typeof(QuestConnection).GetMethod("OnApplicationFocus", Private);

                pause.Invoke(connection, new object[] { true });
                focus.Invoke(connection, new object[] { false });
                Assert.That(previousToken.IsCancellationRequested, Is.False, "pause alone keeps the pending attempt");
                (focusReturnsFirst ? focus : pause).Invoke(connection, new object[] { focusReturnsFirst });
                var resumedRun = (CancellationTokenSource)runField.GetValue(connection);
                Assert.That(previousToken.IsCancellationRequested, Is.True, "real return callback must cancel old retry backoff");
                Assert.That(retryBackoff.IsCanceled, Is.True);
                Assert.That(resumedRun, Is.Not.Null.And.Not.SameAs(previousRun));
                Assert.That(connection.ConnectionGeneration, Is.GreaterThan(generation), "invalidate the old scene generation");
                Assert.That(typeof(QuestConnection).GetField("_chosenPcId", Private).GetValue(connection), Is.EqualTo(requestedPc));

                focus.Invoke(connection, new object[] { true });
                pause.Invoke(connection, new object[] { false });
                focus.Invoke(connection, new object[] { true });
                Assert.That(runField.GetValue(connection), Is.SameAs(resumedRun), "callback duplicates must retain the one fresh run");
                Assert.That(resumedRun.IsCancellationRequested, Is.False);
            }
            finally
            {
                DestroyRoot(root);
                discoveryTarget.SetValue(null, priorDiscoveryTarget);
                try { previousRun.Cancel(); } catch (ObjectDisposedException) { }
            }
        }

        [Test]
        public void InitialAndFocusOnlyCallbacksDoNotStartAnAttempt()
        {
            var root = new GameObject("Initial focus fixture");
            try
            {
                var connection = root.AddComponent<QuestConnection>();
                var pause = typeof(QuestConnection).GetMethod("OnApplicationPause", Private);
                var focus = typeof(QuestConnection).GetMethod("OnApplicationFocus", Private);
                pause.Invoke(connection, new object[] { false });
                focus.Invoke(connection, new object[] { false });
                focus.Invoke(connection, new object[] { true });
                Assert.That(typeof(QuestConnection).GetField("_run", Private).GetValue(connection), Is.Null);
            }
            finally { Object.DestroyImmediate(root); }
        }

        [Test]
        public void DiscoveryHintFollowsRequestedPcAndNeverFallsBackToAnotherPcHost()
        {
            const string pcA = "11111111-1111-4111-8111-111111111111";
            const string pcB = "22222222-2222-4222-8222-222222222222";
            var savedA = SavedDevice(pcA, "ws://127.0.0.1:9842/");
            var records = PcCredentialRecords(PcCredentialRecord(pcA, "ws://127.0.0.1:9842/"),
                PcCredentialRecord(pcB, "ws://127.0.0.2:9922/"));
            Assert.That(KnownHostHint(pcB, savedA, records).ToString(), Is.EqualTo("127.0.0.2"));
            Assert.That(KnownHostHint(pcB, savedA, PcCredentialRecords(PcCredentialRecord(pcA, "ws://127.0.0.1:9842/"))), Is.Null,
                "a requested PC without its own cached endpoint must not inherit the active PC host");
        }

        [Test]
        public void DiscoveryHintSupportsSavedPcAndLegacyEndpointButFiltersPublicHosts()
        {
            const string pcId = "22222222-2222-4222-8222-222222222222";
            var saved = SavedDevice(pcId, "ws://127.0.0.1:9842/");
            Assert.That(KnownHostHint(null, saved, PcCredentialRecords()).ToString(), Is.EqualTo("127.0.0.1"));
            Assert.That(KnownHostHint(null, SavedDevice("", "ws://127.0.0.2:9842/"), PcCredentialRecords()).ToString(), Is.EqualTo("127.0.0.2"));
            Assert.That(KnownHostHint(null, SavedDevice(pcId, "ws://8.8.8.8:9842/"), PcCredentialRecords()), Is.Null);
        }
    }
}
