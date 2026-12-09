# MSVC x64 CRT (app-local)

Place Microsoft Visual C++ x64 runtime DLLs here so booth PCs do **not** need a separate “VC++ Redistributable” install for MAID.

## Required files

- `vcruntime140.dll`
- `vcruntime140_1.dll`
- `msvcp140.dll`

Optional (copied when present): `msvcp140_1.dll`, `msvcp140_2.dll`, `concrt140.dll`, `vccorlib140.dll`

## How to populate (Windows + VS Build Tools)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\harvest-msvc-runtime-x64.ps1
```

Then **commit the harvested `*.dll` + `RUNTIME_MANIFEST.txt`** so OTA packs ship an all-in-one CRT beside `native/maid-core`.

`native/maid-core/build.ps1` also copies these DLLs into `bin/` next to `PbMaidCore.dll` after each build (and will auto-harvest from VS if this folder is empty).

## License

Redistribute only as part of this application, per Microsoft Visual C++ Redistributable terms. Do not modify the DLLs.
