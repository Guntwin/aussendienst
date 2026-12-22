# osmium-tool (portabel)

Wird vom Build-Skript / CI befüllt: `resources/osm/osmium(.exe)` + die benötigten
DLLs (boost, zlib, expat, lz4, bz2, VC-Runtime) – osmium.exe ist nicht statisch
gelinkt, Windows findet die DLLs im selben Ordner.

- Windows: kein offizieller Windows-Build → **conda-forge** (win-64-Paket)
  (`conda install -n osm -c conda-forge osmium-tool`), s. `scripts/build-win-resources.ps1`
- Linux: Conda-Env `osrm` (Dev) bzw. CI-Paketierung
