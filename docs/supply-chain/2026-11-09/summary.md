# 供应链扫描门禁简表

- 判定：**PASS**（UTC 2026-11-09；豁免命中 4 条）

## 各目标统计

| 目标 | 包证据 | CRITICAL | HIGH | MEDIUM | LOW | UNKNOWN |
|---|---|---|---|---|---|---|
| control-plane | 271 | 1 | 37 | 100 | 85 | 0 |
| sandbox | 31 | 0 | 0 | 1 | 0 | 0 |
| vendor | 1 | 0 | 0 | 0 | 0 | 0 |

## HIGH/CRITICAL 明细

| 目标 | ID | 包 | 安装版本 | 修复版本 | 严重度 | 豁免 |
|---|---|---|---|---|---|---|
| control-plane | CVE-2023-45853 | zlib1g | 1:1.2.13.dfsg-1 | （无） | CRITICAL | 是 |
| control-plane | CVE-2025-69720 | libtinfo6 | 6.4-4 | （无） | HIGH | 否 |
| control-plane | CVE-2025-69720 | ncurses-base | 6.4-4 | （无） | HIGH | 否 |
| control-plane | CVE-2025-69720 | ncurses-bin | 6.4-4 | （无） | HIGH | 否 |
| control-plane | CVE-2026-16742 | libsystemd0 | 252.39-1~deb12u2 | （无） | HIGH | 否 |
| control-plane | CVE-2026-16742 | libudev1 | 252.39-1~deb12u2 | （无） | HIGH | 否 |
| control-plane | CVE-2026-41992 | gzip | 1.12-1 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | bsdutils | 1:2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libblkid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libmount1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libsmartcols1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | libuuid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | mount | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | util-linux | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53613 | util-linux-extra | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | bsdutils | 1:2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libblkid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libmount1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libsmartcols1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | libuuid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | mount | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | util-linux | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-53615 | util-linux-extra | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-54369 | libacl1 | 2.3.1-3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-56851 | golang.org/x/text | v0.40.0 | 0.41.0 | HIGH | 是 |
| control-plane | CVE-2026-76844 | zlib1g | 1:1.2.13.dfsg-1 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | bsdutils | 1:2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libblkid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libmount1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libsmartcols1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | libuuid1 | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | mount | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | util-linux | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78410 | util-linux-extra | 2.38.1-5+deb12u3 | （无） | HIGH | 否 |
| control-plane | CVE-2026-78661 | golang.org/x/net | v0.57.0 | 0.62.0 | HIGH | 是 |
| control-plane | CVE-2026-78669 | golang.org/x/net | v0.57.0 | 0.60.0 | HIGH | 是 |
| control-plane | CVE-2026-85091 | zlib1g | 1:1.2.13.dfsg-1 | （无） | HIGH | 否 |
| control-plane | CVE-2026-9538 | perl-base | 5.36.0-7+deb12u4 | （无） | HIGH | 否 |
