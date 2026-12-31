# Third-Party Font Notices

This project bundles third-party open-source fonts for self-hosted web delivery (Kin) and offline mobile rendering (Kin Phone Bridge). These font files are **not** re-licensed under the project's own source code license; each font remains licensed solely under the **SIL Open Font License, Version 1.1** (OFL-1.1), as reproduced verbatim alongside the distributed assets.

---

## 1. LXGW WenKai Lite (霞鹜文楷 Lite)

- **Official Font Name**: `LXGW WenKai Lite` (`LXGWWenKaiLite-Regular`)
- **Version**: `v1.530` (`Version 1.530; October 18, 2026`)
- **Upstream Repository**: <https://github.com/lxgw/LxgwWenKai-Lite> (tag `v1.530`, commit `b712c83d98acf977bacfb7fb010207802808bda9`)
- **Original Download Source**:
  - Binary: <https://github.com/lxgw/LxgwWenKai-Lite/releases/download/v1.530/LXGWWenKaiLite-Regular.ttf>
  - License: <https://raw.githubusercontent.com/lxgw/LxgwWenKai-Lite/v1.530/OFL.txt>
- **Authors & Copyright**:
  - `Copyright 2021-2026 LXGW (https://github.com/lxgw/LxgwWenKai-Lite), with Reserved Font Name '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩' and 'LXGW'.`
  - `Copyright 2020 The Klee Project Authors (https://github.com/fontworks-fonts/Klee)`
- **License**: SIL Open Font License, Version 1.1 (with Additional Permission for web font format conversion)
  - Full verbatim license text bundled at:
    - Kin (Web): `kin/assets/fonts/licenses/LXGW-WenKai-Lite-OFL.txt`
    - Bridge (Android): `android/app/src/main/assets/licenses/LXGW-WenKai-Lite-OFL.txt`
- **Distributed Filenames**:
  - Kin (Web): `kin/assets/fonts/wenkai-lite-r1.woff2` (5,305,632 bytes; SHA-256 `c636268e5e64c5df4599f895edfdc2de626bbfa90b38387467c7d55cfc2a1f1c`)
  - Bridge (Android): `android/app/src/main/res/font/wenkai_lite_regular.ttf` (13,949,472 bytes; SHA-256 `f799a538a3355877e597a0ae04050e897932c9ae7689eb9227c2953c5dd549ea`)
- **Conversion, Subsetting & Renaming Notes**:
  - **Android (`wenkai_lite_regular.ttf`)**: Unmodified byte-for-byte Original Version binary (`LXGWWenKaiLite-Regular.ttf`). Renamed at the file path level only to comply with Android `res/font/` lowercase/underscore resource naming requirements; internal `name` table, glyphs (26,115 glyphs; 25,694 cmap entries), OpenType tables, and copyright metadata are completely untouched.
  - **Web (`wenkai-lite-r1.woff2`)**: Lossless WOFF2 container compression of `LXGWWenKaiLite-Regular.ttf` via `fontTools` (`4.69.1`) + `brotli` (`1.2.1`) (`fontTools.ttLib.woff2.compress`) solely for self-hosted web font delivery. No subsetting, no glyph or OpenType table edits, and all `name` table copyright/license entries are preserved verbatim (verified identical 26,115 glyphs and 25,694 cmap entries before and after conversion).
  - **Reserved Font Name Compliance**: Distributed under LXGW WenKai Lite's `[ADDITIONAL PERMISSION]` in `OFL.txt`, which explicitly permits retaining the Reserved Font Names (`'霞鹜'`, `'霞鶩'`, `'落霞孤鹜'`, `'落霞孤鶩'`, `'LXGW'`) in WOFF/WOFF2 conversions made solely for web font delivery and not distributed as installable desktop fonts.

---

## 2. ZCOOL KuaiLe (站酷快乐体 — Google Fonts OFL Edition)

- **Official Font Name**: `ZCOOL KuaiLe Regular` (`ZCOOLKuaiLe-Regular`)
- **Version**: `Version 2.001` (Google Fonts `ofl/zcoolkuaile` release)
- **Designers**: Liu Bingke, Yang Kang, Wu Shaojie
- **Upstream Repository & Download Source**:
  - Google Fonts Distribution Directory: <https://github.com/google/fonts/tree/main/ofl/zcoolkuaile> (commit `6d49995f5d8f1c7d476760a580ffb89ce1e52c5d`)
  - Upstream Source Repository: <https://github.com/googlefonts/zcool-kuaile>
  - Binary: <https://raw.githubusercontent.com/google/fonts/main/ofl/zcoolkuaile/ZCOOLKuaiLe-Regular.ttf>
  - License: <https://raw.githubusercontent.com/google/fonts/main/ofl/zcoolkuaile/OFL.txt>
- **Copyright**:
  - `Copyright 2018 The ZCOOL KuaiLe Project Authors (https://github.com/googlefonts/zcool-kuaile)`
- **License**: SIL Open Font License, Version 1.1 (no Reserved Font Names declared)
  - Full verbatim license text bundled at:
    - Kin (Web): `kin/assets/fonts/licenses/ZCOOL-KuaiLe-OFL.txt`
    - Bridge (Android): `android/app/src/main/assets/licenses/ZCOOL-KuaiLe-OFL.txt`
- **Distributed Filenames**:
  - Kin (Web): `kin/assets/fonts/zcool-kuaile-r1.woff2` (871,928 bytes; SHA-256 `c6fc388b486afb363e00420540b56079561e4b46eba4c0d09a65b999bd0235e0`)
  - Bridge (Android): `android/app/src/main/res/font/zcool_kuaile_regular.ttf` (1,514,968 bytes; SHA-256 `812a6fc1fe54b6d73a419245c32dfeba8aa33104d5be90d1cf6af082007cb71d`)
- **Conversion, Subsetting & Renaming Notes**:
  - **Android (`zcool_kuaile_regular.ttf`)**: Unmodified byte-for-byte Original Version binary (`ZCOOLKuaiLe-Regular.ttf`). Renamed at the file path level only to comply with Android `res/font/` lowercase/underscore resource naming requirements; internal `name` table, glyphs (7,055 glyphs; 7,053 cmap entries), OpenType tables, and copyright metadata are completely untouched.
  - **Web (`zcool-kuaile-r1.woff2`)**: Lossless WOFF2 container compression of `ZCOOLKuaiLe-Regular.ttf` via `fontTools` (`4.69.1`) + `brotli` (`1.2.1`) (`fontTools.ttLib.woff2.compress`) solely for self-hosted web font delivery. No subsetting, no glyph or OpenType table edits, and all `name` table copyright/license entries are preserved verbatim (verified identical 7,055 glyphs and 7,053 cmap entries before and after conversion).

---

## License Reference

- SIL Open Font License, Version 1.1: <https://openfontlicense.org/open-font-license-official-text/>
- Neither font software component may be sold by itself, and any derivative work must remain distributed solely under SIL OFL 1.1 with its original copyright notices and license text intact.
