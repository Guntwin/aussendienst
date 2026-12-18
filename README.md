# Außendienst Routenplaner

Offline Routenplanung für Außendienstler auf Windows 11 (portable, keine Adminrechte).

> Hinweis: Dieses Tool wurde mit KI-Unterstützung erstellt.

## Features
- Zwei Adress-Sets: **A** (Außendienstler) und **B** (Kunden)
  - Schema: `ID (Freitext); Straße mit Hausnummer; PLZ; Ort`
  - CSV-Import + manuelles Anlegen/Editieren
  - Uneindeutige Adressen → Auswahl-Dialog mit Bestätigung
- **Offline-Geocoding** aus den lokal geladenen OSM-Daten (kein Online-Geocoder)
- **Offline-Routing** (Pkw) via GraphHopper (self-hosted, lokaler Service)
- Alle A×B-Strecken: km + Fahrzeit, Distanzmatrix, CSV-Export
- Karte (Leaflet, OSM-Kacheln, lokal gecacht, Kartenquelle konfigurierbar)
  - Zoom, Marker für alle A-/B-Adressen
  - Filter auf eine Adresse → Routen + km/Fahrzeit-Textfelder an den Zielen
- OSM-Daten: Bundesländer wählbar, **Bundesland-Erkennung** für nicht geocodete
  Adressen (offline per PLZ-Vorsilbe) mit Nachladen des fehlenden Bundeslandes
  (Geofabrik), regelmäßige Aktualisierung (manuell + Intervall)

## Architektur
```
src/
├── main/        Electron-Hauptprozess (Shell, IPC, GraphHopper-Service, Pipeline)
├── core/        Reines Node.js OHNE Electron → headless testbar
│   ├── osm/       PBF-Download, Merge
│   ├── plz.js     Offline PLZ-Vorsilben → Bundesland-Zuordnung
│   ├── geocoder/  Offline-Geocoding-Index (SQLite) + Suchlogik
│   ├── routing/   GraphHopper-Wrapper (server, import, matrix)
│   ├── matrix/    A×B-Matrix, Cache, CSV-Export
│   └── db/        SQLite (Adressen, Geocoding-Index, Kachel-Index)
└── renderer/    UI: Leaflet, Marker, Routen, Textfelder
resources/osrm/  graphhopper-web.jar (portable, plattformunabhängig)
```

## Entwicklung

Voraussetzungen: Node.js 22, Java 21 (JDK), osmium-tool.

```bash
npm install              # Electron + better-sqlite3
npm start                # App starten (benötigt Display)
npm test                 # Unit-Tests (headless, core/)
npm run test:ui          # UI-Tests (headless Chromium, Playwright)
npm run test:integration # End-to-End-Pipeline (OSM→Geocoding→GraphHopper→Matrix)
```

Die UI-Tests laden die Renderer-Quelle per HTTP mit einem `window.api`-Stub
(`test/ui/apiStub.js`) – ohne Electron und ohne Display. Zusätzlich testet
`npm run build:linux` + `node --test test/ui/packaged.test.js` den
Packaging-Pfad (asar + file://, wie die echte portable App).

GraphHopper manuell testen:
```bash
JAR=resources/osrm/graphhopper-web.jar
java -jar $JAR import --osmFile test/fixtures/test-network.osm --graphLocation data/graph --profiles car
java -jar $JAR server --graphLocation data/graph --port 8989
curl "http://127.0.0.1:8989/route?profile=car&point=52.52,13.40&point=52.53,13.41&instructions=false"
```

## Windows-Build
```powershell
# 1) JRE 21 (Temurin) + osmium.exe in resources/jre und resources/osm legen:
powershell -ExecutionPolicy Bypass -File scripts\build-win-resources.ps1
# 2) Build (portabler Ordner, keine Adminrechte):
npm run build:win      # electron-builder --win dir → release\*-win64\
```
Der Build erzeugt einen **Ordner** (`dir`-Target), kein Single-Exe: ein Portable-Exe
würde zur Laufzeit nach `%TEMP%` entpacken und die Daten-Ortlichkeit „neben der .exe"
brechen. Große Binärdateien (GraphHopper-Jar, JRE, osmium) landen per `extraResources`
als echte Dateien unter `resources/` neben `app.asar` – `java -jar` kann asar-Dateien
nicht lesen.

Die CI (`.github/workflows/ci.yml`) verifiziert den Code: Unit-, UI- und
Integrationstests + Linux-Dir-Build auf `ubuntu-latest`. Der Windows-Portable-Build
wird separat ausgeliefert (Release-Assets in den Repo-Releases).

## Daten
- OSM-Extrakte: Geofabrik (URL in den Einstellungen konfigurierbar)
- Kartenkacheln: OSM (URL in den Einstellungen konfigurierbar)
- Alle Daten liegen im lokalen `data/`-Verzeichnis neben der App (portable)

## Lizenzen & Datenquellen

**App-Code: MIT** (siehe [LICENSE](LICENSE)).

Gebündelte / genutzte Komponenten (Details in [THIRD-PARTY.md](THIRD-PARTY.md)):

| Komponente | Lizenz | Anmerkung |
|---|---|---|
| [GraphHopper 11.1](https://github.com/graphhopper/graphhopper) (`resources/osrm/graphhopper-web.jar`) | Apache-2.0 | Offline-Routing; als eigenständiger Java-Prozess (HTTP-API) |
| JRE 21 (Eclipse Temurin) | GPL-2.0 + Classpath Exception | wird beim Windows-Build heruntergeladen, in der App gebündelt |
| [osmium-tool 1.19.1](https://osmcode.org/osmium-tool/) | GPL-3.0 | wird beim Windows-Build heruntergeladen, in der App gebündelt; läuft als separater Prozess (kein Linking) |
| OpenStreetMap-Daten | [ODbL](https://opendatacommons.org/licenses/odbl/1-0/) | werden zur Laufzeit von Geofabrik geladen, NICHT mit der App verteilt |
| Kartenkacheln (OSM.de) | OSM-Usage-Policy | Attribution wird in der Karte angezeigt |

Hinweis: Die App verteilt keine OSM-Kartendaten — diese werden beim ersten
Start (bzw. per „Daten aktualisieren") von Geofabrik heruntergeladen. Die
ODbL-Pflichten (Attribution, Share-alike für veränderte Daten) gelten für die
zur Laufzeit geladenen Daten, nicht für den App-Code.
