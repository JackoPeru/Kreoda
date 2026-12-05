using System;
using System.Linq;
using UnityEngine;

namespace Kreoda.QuestRuntime
{
    // Home owns the spatial launch groups. The world-locked status chip and
    // section label belong to the QuestControls shell so they survive page
    // changes; Home binds its live status text to that chip.
    public sealed class QuestHome : MonoBehaviour
    {
        public Transform Page { get; private set; }
        public TextMesh ConnectionStatus { get; private set; }
        public TextMesh ProjectStatus { get; private set; }
        public TextMesh OpenableStatus { get; private set; }
        public GameObject Background { get; private set; }
        public TextMesh ChipStatus { get; set; }
        public Material ChipDot { get; set; }
        QuestUi.StatusSeverity _connectionSeverity = QuestUi.StatusSeverity.Neutral;
        bool _connectionSeverityInitialized;

        public Transform Build(Transform parent, Font font, Material panelMaterial, Material buttonMaterial,
            Action<TextMesh, Vector2> register, Action<string> activate)
        {
            if (Page != null) return Page;
            Page = new GameObject("Quest Home / workspace launch").transform;
            Page.SetParent(parent, false);
            Page.localScale = Vector3.one * 1.08f;
            Background = null;
            var glass = QuestUi.GlassMaterial(panelMaterial);
            var tile = QuestUi.GlassMaterial(buttonMaterial);

            var projects = new GameObject("Recent projects group").transform;
            projects.SetParent(Page, false);
            projects.localPosition = new Vector3(-.190f, .026f, 0);
            var projectsGlass = QuestUi.GlassMaterial(glass);
            projectsGlass.color = new Color(QuestUi.Panel.r, QuestUi.Panel.g, QuestUi.Panel.b, .58f);
            if (projectsGlass.HasProperty("_Sheen")) projectsGlass.SetFloat("_Sheen", .04f);
            if (projectsGlass.HasProperty("_BorderColor"))
                projectsGlass.SetColor("_BorderColor", new Color(QuestUi.PanelEdge.r, QuestUi.PanelEdge.g, QuestUi.PanelEdge.b, .62f));
            QuestUi.Surface(projects, projectsGlass, "Recent projects glass", Vector3.zero,
                new Vector3(.180f, .140f, .002f));
            var projectsTitle = QuestUi.Label(projects, font, "PROGETTI RECENTI",
                new Vector3(-.076f, .054f, -.008f), .009f, new Vector2(.152f, .016f), register, QuestUi.Ink);
            projectsTitle.fontStyle = FontStyle.Bold;
            OpenableStatus = QuestUi.Badge(projects, font, tile, "home:project:select",
                "NESSUN PROGETTO CARICATO", new Vector3(0, .003f, -.008f), .160f, .036f,
                QuestUi.Warning, () => activate?.Invoke("home:project:select"), register);
            ProjectStatus = OpenableStatus;
            QuestUi.Pill(projects, font, tile, "home:project:open", "APRI",
                new Vector3(0, -.044f, -.008f), .112f, .028f, false,
                () => activate?.Invoke("home:project:open"), register);

            var brand = new GameObject("Workspace brand group").transform;
            brand.SetParent(Page, false);
            brand.localPosition = new Vector3(0, .032f, 0);
            var wordmark = QuestUi.Label(brand, font, "KREODA", new Vector3(0, .034f, -.008f),
                .023f, new Vector2(.192f, .032f), register, QuestUi.Ink);
            wordmark.anchor = TextAnchor.MiddleCenter;
            wordmark.fontStyle = FontStyle.Bold;
            var tagline = QuestUi.Label(brand, font, "Progetta · Visualizza · Realizza",
                new Vector3(0, -.002f, -.008f), .009f, new Vector2(.192f, .016f), register, QuestUi.Muted);
            tagline.anchor = TextAnchor.MiddleCenter;
            QuestUi.Pill(brand, font, tile, "home:design", "APRI WORKSPACE",
                new Vector3(0, -.043f, -.008f), .172f, .036f, true,
                () => activate?.Invoke("home:design"), register);

            var quickStart = new GameObject("Quick start group").transform;
            quickStart.SetParent(Page, false);
            quickStart.localPosition = new Vector3(.200f, .026f, 0);
            var quickStartTitle = QuestUi.Label(quickStart, font, "INIZIA DA QUI",
                new Vector3(-.077f, .054f, -.008f), .009f, new Vector2(.154f, .016f), register, QuestUi.Ink);
            quickStartTitle.fontStyle = FontStyle.Bold;
            QuestUi.Pill(quickStart, font, tile, "home:pc", "CONNETTI PC",
                new Vector3(0, .013f, -.008f), .154f, .030f, false,
                () => activate?.Invoke("home:pc"), register);
            QuestUi.Pill(quickStart, font, tile, "home:ai", "HERMES",
                new Vector3(0, -.031f, -.008f), .154f, .030f, false,
                () => activate?.Invoke("home:ai"), register);

            QuestUi.Belt(Page, font, tile, new Vector3(0, -.155f, -.006f), .320f, .040f,
                new[] { "home:model", "home:view", "home:measure" },
                new[] { "MODELLA", "VISTA", "MISURA" },
                new[] { true, false, false },
                id => activate?.Invoke(id), register);

            var handHint = QuestUi.Label(Page, font, "PUNTA · PIZZICA", new Vector3(0, -.238f, -.006f),
                .008f, new Vector2(.20f, .014f), register, QuestUi.Muted);
            handHint.anchor = TextAnchor.MiddleCenter;

            // Compatibility status text for existing callers; the visible
            // state lives in the world-locked shell chip.
            ConnectionStatus = QuestUi.Label(Page, font, "PC non connesso", new Vector3(0, .25f, -.012f),
                .010f, new Vector2(.20f, .020f), register, QuestUi.Muted);
            ConnectionStatus.gameObject.SetActive(false);
            SetConnectionStatus("PC non connesso", false);
            SetProjectStatus(null, false, false);
            return Page;
        }

        // Prefer the authenticated session's actual state over inferring
        // success from a localized status message. A nullable argument keeps
        // existing Editor callers/source fixtures compatible.
        public void SetConnectionStatus(string status, bool? authenticated = null)
        {
            if (string.IsNullOrWhiteSpace(status)) status = "PC non connesso";
            SetTextIfChanged(ConnectionStatus, Clip(status, 24));
            var connected = authenticated ?? (status.IndexOf("connesso", StringComparison.OrdinalIgnoreCase) >= 0 &&
                status.IndexOf("non connesso", StringComparison.OrdinalIgnoreCase) < 0 &&
                status.IndexOf("disconnesso", StringComparison.OrdinalIgnoreCase) < 0);
            var explicitlyOffline = status.IndexOf("non connesso", StringComparison.OrdinalIgnoreCase) >= 0 ||
                status.IndexOf("disconnesso", StringComparison.OrdinalIgnoreCase) >= 0;
            var pending = !connected && !explicitlyOffline &&
                (status.IndexOf("connession", StringComparison.OrdinalIgnoreCase) >= 0 ||
                 status.IndexOf("pair", StringComparison.OrdinalIgnoreCase) >= 0);
            var nextSeverity = connected ? QuestUi.StatusSeverity.Active :
                pending ? QuestUi.StatusSeverity.Warning : QuestUi.StatusSeverity.Neutral;
            var tint = QuestUi.SeverityColor(nextSeverity);
            var chipText = status.StartsWith("PC", StringComparison.OrdinalIgnoreCase) ? status : "PC " + status;
            SetTextIfChanged(ChipStatus, Clip(chipText, 32).ToUpperInvariant());
            if (ChipStatus != null) ChipStatus.color = connected ? tint : QuestUi.Muted;
            if (ChipDot != null) ChipDot.color = new Color(tint.r, tint.g, tint.b, connected ? .95f : .8f);
            if (ConnectionStatus != null) ConnectionStatus.color = connected ? tint : QuestUi.Ink;
            if (_connectionSeverityInitialized && _connectionSeverity == nextSeverity) return;
            _connectionSeverityInitialized = true;
            _connectionSeverity = nextSeverity;
        }

        public void SetProjectStatus(string status, bool hasProjects, bool serverSnapshot)
        {
            if (OpenableStatus == null) return;
            var line = hasProjects && !string.IsNullOrWhiteSpace(status)
                ? status.Replace("\r", "").Split('\n').FirstOrDefault(value => !string.IsNullOrWhiteSpace(value))
                : null;
            SetTextIfChanged(OpenableStatus, string.IsNullOrWhiteSpace(line)
                ? serverSnapshot ? "NESSUNA VARIANTE CARICATA" : "NESSUN PROGETTO CARICATO"
                : Clip(line, 26).ToUpperInvariant());
            OpenableStatus.color = QuestUi.Ink;
        }

        static void SetTextIfChanged(TextMesh target, string value)
        {
            if (target != null && target.text != value) target.text = value;
        }
        internal static string ClipLines(string value, int maxLines, int maxCharactersPerLine)
        {
            if (string.IsNullOrEmpty(value)) return string.Empty;
            var lines = value.Replace("\r", "").Split('\n');
            var count = Math.Min(lines.Length, maxLines);
            var result = new string[count];
            for (var i = 0; i < count; i++) result[i] = Clip(lines[i], maxCharactersPerLine);
            return string.Join("\n", result);
        }
        static string Clip(string value, int max) => value.Length <= max ? value : value.Substring(0, max - 3) + "...";
        internal static bool IsWiredHomeAction(string id) => id is
            "home:pc" or "home:view" or "home:ai" or "home:project:select" or "home:project:open" or
            "home:project:new" or "home:project:import" or "home:project:template" or "home:design" or
            "home:model" or "home:measure" or "home:render";
    }
}

