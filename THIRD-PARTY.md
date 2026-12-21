# Third-Party-Komponenten & Lizenzen

Dieses Projekt (App-Code: **MIT**, siehe [LICENSE](LICENSE)) verwendet und
bündelt folgende Drittanbieter-Komponenten. Die Lizenztexte der einzelnen
Komponenten bleiben in den jeweiligen Quelldateien/Repositories erhalten;
diese Datei dokumentiert Version, Lizenz und die Art der Einbindung.

## Gebündelte Binaries (im Windows-Release enthalten)

### GraphHopper 11.1 — Apache License 2.0
- **Quelle:** <https://github.com/graphhopper/graphhopper>
  (Copyright 2012–2026 GraphHopper GmbH)
- **Datei:** `resources/osrm/graphhopper-web.jar` (im Repository getrackt)
- **Lizenz:** Apache-2.0 (vollständiger Lizenztext: `META-INF/LICENSE` im Jar;
  Apache-Pflichtangaben: `META-INF/NOTICE` im Jar)
- **Einbindung:** Eigenständiger Java-Prozess, der per HTTP-API angesteuert
  wird (`java -jar`). Kein Linking in den App-Code.
- **Hinweis:** GraphHopper wurde früher unter AGPL-3.0 veröffentlicht, seit
  Version 8.0 unter Apache-2.0. Das gebündelte Jar (11.1) ist Apache-2.0.

### JRE 21 (Eclipse Temurin) — GPL-2.0 mit Classpath Exception
- **Quelle:** <https://adoptium.net/> (Eclipse Temurin, Build von
  Eclipse OpenJDK)
- **Dateien:** `resources/jre/` (wird beim Windows-Build heruntergeladen,
  nicht im Repository getrackt; s. `resources/jre/README.md`)
- **Lizenz:** GPL-2.0 mit Classpath Exception (OpenJDK-Lizenz;
  `LICENSE`-Datei im JRE-Ordner)
- **Einbindung:** Nur zum Ausführen der GraphHopper-Jar (`java -jar`).
  Die Classpath Exception erlaubt die Bündelung mit Software unter
  beliebiger Lizenz, solange das JRE unverändert bleibt.

### osmium-tool 1.19.1 — GNU GPL-3.0
- **Quelle:** <https://osmcode.org/osmium-tool/> (osmcode,
  <https://github.com/osmcode/osmium-tool>)
- **Dateien:** `resources/osm/osmium(.exe)` + DLLs (wird beim Windows-Build
  aus conda-forge kopiert, nicht im Repository getrackt;
  s. `resources/osm/README.md`)
- **Lizenz:** GPL-3.0 (kommerzielle Dual-Lizenz-Option bei osmcode)
- **Einbindung:** Eigenständiger Prozess (CLI), der per `spawn` aufgerufen
  wird (PBF-Merge, Adress-Extraktion, Bounding-Box). Kein Linking in den
  App-Code → die GPL koppelt nicht an den MIT-lizenzierten App-Code.
- **Pflichtangabe (GPL §4):** Quellcode von osmium-tool ist unter
  <https://github.com/osmcode/osmium-tool> verfügbar; die Binary wurde
  unverändert aus dem offiziellen conda-forge-Paket übernommen.

## Laufzeit-Daten (werden NICHT mit der App verteilt)

### OpenStreetMap-Kartendaten — Open Database License (ODbL)
- **Quelle:** Geofabrik (<https://download.geofabrik.de/>), Extrakte aus
  OpenStreetMap (<https://www.openstreetmap.org/>)
- **Lizenz:** ODbL 1.0 (<https://opendatacommons.org/licenses/odbl/1-0/>)
- **Einbindung:** Werden zur Laufzeit heruntergeladen (Erststart-Assistent /
  „Daten aktualisieren") und lokal in `data/osm/` gespeichert. Die App
  selbst enthält und verteilt keine OSM-Daten.
- **Pflichten:** Attribution („© OpenStreetMap-Mitwirkende") — erfolgt in
  der Kartenansicht (Tile-Attribution) und in der App-Hilfe. Share-alike
  (ODbL) gilt für veränderte OSM-Daten, nicht für den App-Code.

### Kartenkacheln (OSM.de) — OSM-Usage-Policy
- **Quelle:** <https://tile.openstreetmap.de/> (Default, in den
  Einstellungen änderbar)
- **Einbindung:** Nur zur Laufzeit; lokale Kachel-Caches in `data/tiles/`.
- **Pflichten:** Attribution (wird in der Karte angezeigt) und Einhaltung
  der OSM-Tile-Usage-Policy (<https://operations.osmfoundation.org/policies/tiles/>).

## npm-Produktions-Dependencies (im app.asar gepackt)

| Paket | Version | Lizenz |
|---|---|---|
| [archiver](https://github.com/archiverjs/archiver) | 7.0.1 | MIT (bewusst CJS — v8 ist ESM-only und lässt sich nicht per `require()` in Electron 33/Node 20 laden) |
| [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) | 12.11.1 | MIT |
| [yauzl](https://github.com/eltelin/node-yauzl) | 3.4.0 | MIT |

## Vendorierte Bibliotheken (im Repository, nicht via npm)

| Bibliothek | Version | Lizenz | Einbindung |
|---|---|---|---|
| [Leaflet](https://leafletjs.com/) | 1.9.4 | BSD-2-Clause | `src/renderer/leaflet/` (JS + CSS + Marker-Bilder, direkt im Renderer geladen — kein npm-Paket, damit die portable App ohne `node_modules`-Auflösung läuft) |

Transitive Produktions-Dependencies (ebenfalls im asar):

| Paket | Version | Lizenz |
|---|---|---|
| archiver-utils | 2.1.0 | MIT |
| async | 3.2.6 | MIT |
| balanced-match | 4.0.4 | MIT |
| base64-js | 1.5.1 | MIT |
| bl | 4.1.0 | MIT |
| brace-expansion | 5.1.0 | MIT |
| buffer | 5.7.1 | MIT |
| buffer-crc32 | 1.0.0 | MIT |
| compress-commons | 6.0.2 | MIT |
| crc-32 | 1.2.2 | Apache-2.0 |
| crc32-stream | 6.0.0 | MIT |
| end-of-stream | 1.4.5 | MIT |
| fd-slicer | 1.1.0 | MIT |
| fs-constants | 1.0.0 | MIT |
| fs.realpath | 1.0.0 | ISC |
| glob | 7.2.3 | ISC |
| graceful-fs | 4.2.12 | ISC |
| ieee754 | 1.2.1 | BSD-3-Clause |
| inflight | 1.0.6 | ISC |
| inherits | 2.0.4 | ISC |
| is-stream | 2.0.1 | MIT |
| lazystream | 1.0.1 | MIT |
| lodash.defaults / .difference / .flatten / .isplainobject / .union | 4.x | MIT |
| minimatch | 10.2.6 | BlueOak-1.0.0 |
| normalize-path | 3.0.0 | MIT |
| once | 1.4.0 | ISC |
| path-is-absolute | 1.0.1 | MIT |
| pend | 1.2.0 | MIT |
| readable-stream | 3.6.2 | MIT |
| readdir-glob | 1.1.3 | Apache-2.0 |
| safe-buffer | 5.2.1 | MIT |
| string_decoder | 1.3.0 | MIT |
| tar-stream | 2.2.0 | MIT |
| util-deprecate | 1.0.2 | MIT |
| wrappy | 1.0.2 | ISC |
| zip-stream | 6.0.1 | MIT |

## Entwicklungstools (devDependencies, nicht im Release enthalten)

| Paket | Version | Lizenz |
|---|---|---|
| [electron](https://www.electronjs.org/) | 33.4.11 | MIT (bündelt Chromium/Node — deren Lizenzen: <https://www.electronjs.org/docs/latest/tutorial/licensing>) |
| [electron-builder](https://www.electron.build/) | 25.1.8 | MIT |
| [playwright](https://playwright.dev/) | 1.65.1 | Apache-2.0 |
